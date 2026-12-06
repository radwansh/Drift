import type { AnnualPeriodInput } from "./types";
import {
  computeEmploymentFlows,
  type EmploymentPeriodInput,
  type EmploymentRow,
  type JoinerBasis,
  type LeaverBasis,
} from "../employee/employment";

/**
 * The annual engine's headcount flows — an **adapter** over the one shared
 * definition in `employee/employment.ts`, not a second implementation.
 *
 * This file used to decide who joined and left from whether an id appeared in
 * the next upload (the old lines 70–77). Every row already stores `hire_date`
 * and `termination_date`, and the Employee File list already read them, so the
 * annual page and the Employee File disagreed about the same company by
 * construction: on `samples/au-construction-fy2027` the page reported 8.3%
 * turnover over 4 leavers against a register holding 5 and 10.5%, every
 * departure landing one period late and the last one never landing at all.
 *
 * Everything below is now shape-mapping. The definitions — employed, paid,
 * joiner, leaver, rehire, turnover — live in one place and are called from the
 * annual engine, the comparison and both Employee File procedures.
 */

export interface HeadcountFlowPeriod {
  /**
   * The slot's own label — dated on a weekly or bi-weekly cadence (review PR
   * 10 item 2). It was `periodEnd`, a raw ISO date, so the headcount chart's
   * accessible data table and its tooltip read "2026-08-22" while every other
   * panel on the page named the same period in words. Falls back to the end
   * date where the caller passed no slot labels, which is a pure test.
   */
  label: string;
  /** The short form for a chart axis: `BW17`, `W5`, `Jan`. */
  code: string;
  periodEnd: string;
  /**
   * **Employed at the period end**, not rows in the period. The figure the KPI
   * card leads with, and the same one the Employee File list counts.
   */
  headcount: number;
  /** Distinct ids with non-zero gross. Printed as "N paid" underneath. */
  paid: number;
  /**
   * null rather than 0 when the flow is unknowable: the first period of a year
   * with neither hire dates nor a prior-year roster to diff against.
   */
  joiners: number | null;
  /**
   * null rather than 0 when somebody was last paid here with no termination
   * date and there are not yet two later uploads to confirm it.
   */
  leavers: number | null;
  /** Of `joiners`, those returning from a spell that ended with a termination. */
  rehires: number;
  /** Of `joiners`, those starting a spell under a different name — a reused id. */
  idReuses: number;
  /** Ids last paid here whose departure cannot yet be told from the data. */
  leaversUnknown: number;
  /** On the register at the period end with no row in it. Never a leaver. */
  notPaidPossiblyUnpaidLeave: number;
  /** For the chart's footnote: "by termination date" or "inferred from absence". */
  leaverBasis: LeaverBasis;
  joinerBasis: JoinerBasis;
  /** True when the preceding slot is missing, so this flow spans a gap. */
  spansGap: boolean;
}

export interface HeadcountFlows {
  perPeriod: HeadcountFlowPeriod[];
  joinerTotal: number;
  leaverTotal: number;
  rehireTotal: number;
  idReuseTotal: number;
  leaversUnknownTotal: number;
  /** The mean of the period-end **employed** figures. */
  avgHeadcount: number;
  /** The last period-end employed figure, for the forecast to hold. */
  heldHeadcount: number | null;
  /** Leavers over average headcount, as a percentage. Null without data. */
  turnoverRate: number | null;
  /** Turnover scaled to a full year from the periods **elapsed**. */
  annualisedTurnoverRate: number | null;
  /**
   * True when the year is complete, so the two rates are one figure and the UI
   * shows one. "8.3% · 8.3% annualised" is not two facts.
   */
  complete: boolean;
  terminationDatesMapped: boolean;
  hireDatesMapped: boolean;
}

export interface HeadcountOptions {
  periods: readonly AnnualPeriodInput[];
  previousYearLastEmployeeIds?: readonly string[];
  /** Slot index per period, so a gap between consecutive uploads is detectable. */
  slotIndexes?: readonly number[];
  /** Slots in a full year for this cadence, for the annualised rate. */
  periodsPerYear?: number;
  /** Slots elapsed to the last upload, counting the ones nobody uploaded. */
  periodsElapsed?: number;
  /**
   * How a slot index becomes a label, from the caller that holds `expected`.
   *
   * Injected rather than derived: this module knows a slot *index* and nothing
   * about the calendar that produced it, and building a second calendar here to
   * get a label would be a second answer to "which slot is this".
   */
  labelOf?: (slotIndex: number) => { label: string; code: string } | null;
}

/**
 * Build the row set the shared helper needs.
 *
 * A period carrying `employmentRows` — which is every period the router loads —
 * supplies real dates. A period carrying only `employeeIds` is a caller that
 * never asked for them (an older test, a fixture), and gets rows with null
 * dates: the helper's own fallbacks then apply, which is the honest reading of
 * "this company mapped no date columns".
 */
/** Whether a period carries anything per-employee at all. */
function hasRows(period: AnnualPeriodInput | undefined): boolean {
  if (period === undefined) return false;
  if (period.employmentRows !== undefined && period.employmentRows.length > 0) return true;
  return (period.employeeIds ?? []).length > 0;
}

function periodInputs(periods: readonly AnnualPeriodInput[]): EmploymentPeriodInput[] {
  return periods.map((period) => {
    const rows: EmploymentRow[] =
      period.employmentRows !== undefined
        ? [...period.employmentRows]
        : (period.employeeIds ?? []).map((id) => ({
            employeeExternalId: id,
            employeeName: null,
            hireDate: null,
            terminationDate: null,
            // Unknown per employee; the period's own gross says somebody was
            // paid, and a per-id figure is not available on this path.
            gross: 1,
          }));

    return { periodStart: period.periodStart, periodEnd: period.periodEnd, rows };
  });
}

export function computeHeadcountFlows(opts: HeadcountOptions): HeadcountFlows {
  const { periods, previousYearLastEmployeeIds, slotIndexes, periodsPerYear, periodsElapsed } =
    opts;

  const flows = computeEmploymentFlows({
    periods: periodInputs(periods),
    slotIndexes,
    periodsPerYear,
    periodsElapsed,
    priorRosterIds: previousYearLastEmployeeIds,
  });

  const perPeriod: HeadcountFlowPeriod[] = flows.perPeriod.map((flow, i) => {
    const period = periods[i];
    const slotIndex = slotIndexes?.[i];
    const named = slotIndex === undefined ? null : (opts.labelOf?.(slotIndex) ?? null);
    // A caller that supplied neither rows nor ids has given a **scalar** count
    // and nothing to count: the dates cannot answer, so the scalar is the best
    // available answer and stands for both figures. Dropping to 0 here is what
    // emptied the forecast's held headcount.
    const countsOnly = !hasRows(period);

    return {
      label: named?.label ?? flow.periodEnd,
      code: named?.code ?? flow.periodEnd,
      periodEnd: flow.periodEnd,
      headcount: countsOnly ? period?.headcount ?? 0 : flow.employed,
      paid: countsOnly ? period?.headcount ?? 0 : flow.paid,
      joiners: flow.joiners,
      leavers: flow.leavers,
      rehires: flow.rehires,
      idReuses: flow.idReuses,
      leaversUnknown: flow.leaversUnknown,
      notPaidPossiblyUnpaidLeave: flow.notPaidPossiblyUnpaidLeave,
      leaverBasis: flow.leaverBasis,
      joinerBasis: flow.joinerBasis,
      spansGap: flow.spansGap,
    };
  });

  // Averaged over the figures above rather than taken from the helper, so a
  // scalar-count period contributes its scalar to the mean the turnover rate
  // divides by. Taking the helper's own average would divide the leavers by a
  // denominator that counted those periods as empty.
  const avgHeadcount =
    perPeriod.length > 0
      ? perPeriod.reduce((total, p) => total + p.headcount, 0) / perPeriod.length
      : 0;
  const last = perPeriod[perPeriod.length - 1];

  return {
    perPeriod,
    joinerTotal: flows.joinerTotal,
    leaverTotal: flows.leaverTotal,
    rehireTotal: flows.rehireTotal,
    idReuseTotal: flows.idReuseTotal,
    leaversUnknownTotal: flows.leaversUnknownTotal,
    avgHeadcount,
    heldHeadcount: last ? last.headcount : null,
    turnoverRate: avgHeadcount > 0 ? (flows.leaverTotal / avgHeadcount) * 100 : null,
    annualisedTurnoverRate:
      avgHeadcount > 0 && periodsPerYear && (periodsElapsed ?? perPeriod.length) > 0
        ? ((flows.leaverTotal / avgHeadcount) * 100 * periodsPerYear) /
          (periodsElapsed ?? perPeriod.length)
        : null,
    complete: flows.complete,
    terminationDatesMapped: flows.terminationDatesMapped,
    hireDatesMapped: flows.hireDatesMapped,
  };
}
