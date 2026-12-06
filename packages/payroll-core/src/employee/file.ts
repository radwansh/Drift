import type { Category, ExpectedSlot, PeriodType } from "../annual/types";
import { classifyComponent, ambiguityFor } from "../annual/classify";
import type { AnomalyTolerances } from "../anomaly-detector";
import { minorUnits } from "../money";
import { formatDayMonthYear } from "../date-text";
import { buildChangeLog } from "./changelog";
import {
  currentSpell as currentSpellOf,
  employmentSpells,
  priorSpells as priorSpellsOf,
  type EmploymentSpell,
} from "./employment";
import { buildEmployeeFlags } from "./flags";
import { buildEmployeeKpis } from "./kpis";
import { buildPresence } from "./presence";
import { buildEmployeeSlots, paidSlots } from "./slots";
import type {
  EmployeeFileResult,
  EmployeeFlag,
  EmployeePeriodInput,
  EmployeeSlotRow,
  EmployeeSnapshotRow,
  EmployeeTieOuts,
} from "./types";

/**
 * "2026-09-18" as "18 Sep 2026", for a message a payroll admin reads.
 *
 * The month table moved to `src/date-text.ts` in review PR 5.2, because the
 * termination-pay finding prints the same fragment and two tables would drift.
 * The name and the null handling stay, so every caller here is unaffected.
 */
export function formatSpellDate(date: string | null): string {
  if (date === null) return "an unknown date";
  return formatDayMonthYear(date) ?? date;
}

/**
 * **A recycled id is two people, and the file says so** (PR 6.3, answer key
 * mistake 7).
 *
 * QH-1018 was Darren Pike, who left on 18 September 2026, and is Mia Fonoti,
 * hired on 1 February 2027. The file called that "Rehired" and then compared
 * the two of them: a change log reading "Base rate · Ordinary Hours 3,856.19 →
 * 2,988.77 (−22.49%)" and "Labourer → Apprentice Carpenter", and a February
 * flag blaming a 39.9% net fall on "Unused Annual Leave on Termination" — which
 * was Darren's final pay set against Mia's first.
 *
 * Critical, because the harm is not on this screen. Year-to-date and STP
 * figures reported under one id merge two people's pay, and that reaches the
 * ATO.
 */
function idReuseFlag(
  externalId: string,
  previous: EmploymentSpell,
  current: EmploymentSpell,
): EmployeeFlag {
  const until = formatSpellDate(previous.terminationDate ?? null);
  const from = formatSpellDate(current.hireDate ?? null);

  return {
    type: "id_reused_by_another_person",
    severity: "critical",
    description:
      `Employee ID ${externalId} was ${previous.latestName ?? "an earlier holder"} until ${until} ` +
      `and is ${current.latestName ?? "a new holder"} from ${from}. ` +
      "Year-to-date and STP figures under this ID merge two people.",
    source: "anomaly",
    slotLabel: current.fromLabel,
    slotIndex: current.fromIndex,
    /**
     * **No amount, and that is the finding** (review PR 9.3). Two people's pay
     * is merged under one id; what that costs depends on what the ATO or the
     * IRS makes of the merged year-to-date, which is not a figure on a
     * register. Putting a number here would be a guess at a penalty.
     */
    exposure: null,
    expected: null,
    actual: null,
    difference: null,
    spansGap: false,
  };
}

/**
 * The whole file, assembled from snapshot rows and a slot calendar.
 *
 * `buildEmployeeSlots` -> totals -> flags -> presence -> KPIs -> change log, in
 * that order, because each stage reads the one before it. The router calls this
 * and returns the result; nothing arithmetical lives in `apps/web`.
 */

/**
 * The three-step category resolution of spec 2.2: the company's saved
 * `component_categories.category`, else `classifyComponent(key)`, else
 * `uncategorised`.
 *
 * Identical to `resolveFor` in `annual/summary.ts`, and deliberately so. One
 * classifier, one answer — otherwise the Employee File and the annual dashboard
 * put the same column on different sides of the same bridge.
 */
export function resolveEmployeeCategory(
  saved?: Readonly<Record<string, Category>>,
): (key: string) => Category {
  return (key: string) => saved?.[key] ?? classifyComponent(key);
}

/**
 * The question a column raises, or undefined when it can be placed.
 *
 * A column the company has already decided is never asked about again, which is
 * why the saved map short-circuits it rather than being consulted afterwards.
 */
export function ambiguityOfFor(
  saved?: Readonly<Record<string, Category>>,
): (key: string) => { question: string } | undefined {
  return (key: string) => (saved?.[key] ? undefined : ambiguityFor(key));
}

/**
 * R3, R5 and R6, reported rather than reconciled away.
 *
 * Where the sum of employee grosses differs from `payroll_periods.total_gross`,
 * the file says which cause applies: duplicate rows, or several runs merged
 * onto one slot. And R6 — `period_component_totals` applies
 * `DISTINCT ON (employee_external_id)` while this feature sums every row, so
 * with duplicates present the two **differ by the dropped rows**. The Employee
 * File is authoritative for the register tie-out, and the gap is displayed
 * rather than hidden, because the next person to see the discrepancy must find
 * the decision instead of "fixing" one side.
 */
function buildTieOuts(
  slots: readonly EmployeeSlotRow[],
  periods: readonly EmployeePeriodInput[],
): EmployeeTieOuts {
  const totalGrossById = new Map<string, number | null>();
  const controlById = new Map<string, EmployeePeriodInput>();
  for (const period of periods) {
    totalGrossById.set(period.id, period.totalGross ?? null);
    controlById.set(period.id, period);
  }

  const perSlot: EmployeeTieOuts["perSlot"] = [];
  const controlTotals: EmployeeTieOuts["controlTotals"] = [];
  let anyDuplicate = false;

  for (const slot of paidSlots(slots)) {
    let periodTotalGross: number | null = null;
    for (const run of slot.runs) {
      const total = totalGrossById.get(run.periodId) ?? null;
      if (total === null) continue;
      periodTotalGross = (periodTotalGross ?? 0) + total;
    }

    if (slot.kind === "duplicate") anyDuplicate = true;

    perSlot.push({
      slotLabel: slot.slot.label,
      slotIndex: slot.slot.index,
      employeeGross: slot.gross ?? 0,
      periodTotalGross,
      cause:
        slot.kind === "duplicate"
          ? "duplicate_rows"
          : slot.mergedRunCount > 1
            ? "merged_runs"
            : null,
    });

    // R5: a line the admin left blank is **not** a pass. Clarivo's own totals
    // can only ever agree with themselves, so an unsupplied control total means
    // the register was never checked against anything outside Clarivo.
    for (const run of slot.runs) {
      const period = controlById.get(run.periodId);
      if (!period) continue;
      controlTotals.push({
        slotLabel: slot.slot.label,
        grossSupplied: period.controlTotalGross !== null && period.controlTotalGross !== undefined,
        netSupplied: period.controlTotalNet !== null && period.controlTotalNet !== undefined,
      });
    }
  }

  return {
    perSlot,
    controlTotals,
    aggregateGapCause: anyDuplicate ? "duplicate_rows" : null,
  };
}

export interface BuildEmployeeFileOptions {
  externalId: string;
  /** R — the expected slot calendar for the selected range. */
  expected: readonly ExpectedSlot[];
  /** Ready periods in scope, **already de-duplicated** by `dedupePeriods`. */
  periods: readonly EmployeePeriodInput[];
  cadence: PeriodType;
  currency: string;
  /** Every snapshot row for this employee in scope. **Not** de-duplicated. */
  rows: readonly EmployeeSnapshotRow[];
  /** The company's saved `component_categories`. */
  savedCategories?: Readonly<Record<string, Category>>;
  /** From `companies.settings`, with `DEFAULT_TOLERANCES` as the fallback. */
  tolerances?: Partial<AnomalyTolerances>;
  /** How many re-uploads `dedupePeriods` superseded. */
  supersededUploads: number;
  /** A full year's slot count for this cadence. See `BuildEmployeeKpisOptions`. */
  slotsPerYear: number;
  /**
   * How a flag prints an amount, from the caller that knows the currency
   * (review PR 5.2). Absent, amounts print at two decimals with no code,
   * which is what a pure test wants and what a screen must not show.
   */
  formatMoney?: (amount: number) => string;
}

export function buildEmployeeFile(opts: BuildEmployeeFileOptions): EmployeeFileResult {
  const {
    externalId,
    expected,
    periods,
    cadence,
    currency,
    rows,
    savedCategories,
    tolerances,
    supersededUploads,
    slotsPerYear,
    formatMoney,
  } = opts;

  // Per block, so a KWD block keeps three decimals and a JPY block none. Every
  // "is this zero" and "did this change" test downstream uses q, never 0.01.
  const decimals = minorUnits(currency);

  // Rows outside the selected scope are **named, not merged**. There is no
  // combined figure anywhere — no FX, no "equivalent" — and `assignSlot` run
  // with the wrong cadence collapses two semi-monthly slots into one month, so
  // merging cadences would misplace every period rather than merely mislabel
  // the total.
  const inScope = rows.filter((row) => row.currency === currency);
  const otherCurrencies = [
    ...new Set(rows.filter((row) => row.currency !== currency).map((row) => row.currency)),
  ].sort();
  const otherCadences = [
    ...new Set(periods.filter((p) => p.periodType !== cadence).map((p) => p.periodType)),
  ].sort();

  const scopedPeriods = periods.filter(
    (period) => period.periodType === cadence && period.currency === currency,
  );

  const slots = buildEmployeeSlots({
    expected,
    periods: scopedPeriods,
    cadence,
    rows: inScope,
    resolve: resolveEmployeeCategory(savedCategories),
    ambiguityOf: ambiguityOfFor(savedCategories),
    decimals,
  });

  /**
   * **Employment spells, and nothing compared across them** (PR 6.3).
   *
   * A spell is the run of slots sharing a `hire_date`; a new one starts when
   * the hire date changes or after a termination. The slot list the UI draws
   * stays whole — every slot in R, as section 3 requires — but everything
   * *derived* reads the current spell only, because an entry comparing one
   * spell with the previous one is comparing two different people whenever the
   * id was recycled.
   */
  const spells = employmentSpells(
    paidSlots(slots).map((slot) => ({
      index: slot.slot.index,
      label: slot.slot.label,
      name: slot.name,
      hireDate: slot.hireDate,
      terminationDate: slot.terminationDate,
    })),
  );
  const spell = currentSpellOf(spells);
  const earlierSpells = priorSpellsOf(spells);

  // The current spell's window. With no paid slot at all there is no spell, and
  // the whole range is the honest scope.
  const spellSlots = spell ? slots.filter((s) => s.slot.index >= spell.fromIndex) : slots;
  const spellExpected = spell ? expected.filter((s) => s.index >= spell.fromIndex) : expected;

  /**
   * The status is the **current spell's**, so a recycled id does not read
   * "Rehired" — which said one person came back and put her predecessor's name
   * in the header beside hers.
   *
   * `idMayBeReused` is passed in because it is a fact about the spell list, and
   * the restricted slot set has exactly one span by construction.
   */
  const idMayBeReused = spell?.startedBy === "id_reuse";

  const presence = buildPresence({ slots: spellSlots, decimals, idMayBeReused });

  const { flags: spellFlags, tolerancesSource } = buildEmployeeFlags({
    externalId,
    slots: spellSlots,
    decimals,
    savedCategories,
    tolerances,
    formatMoney,
  });

  // The id-reuse flag is the one thing that must look across the boundary: it
  // exists to report that the boundary is there.
  const previousSpell = earlierSpells[0];
  const flags =
    idMayBeReused && spell && previousSpell
      ? [idReuseFlag(externalId, previousSpell, spell), ...spellFlags]
      : spellFlags;

  const changeLog = buildChangeLog({ slots: spellSlots, decimals });

  const kpis = buildEmployeeKpis({
    slots: spellSlots,
    expected: spellExpected,
    presence,
    flags,
    changeLog,
    decimals,
    supersededUploads,
    slotsPerYear,
  });

  const paid = paidSlots(spellSlots);
  const latest = paid[paid.length - 1];

  return {
    externalId,
    latestName: presence.names[0] ?? null,
    priorNames: presence.names.slice(1),
    latestDepartment: latest?.department ?? null,
    cadence,
    currency,
    decimals,
    slots,
    spells,
    priorSpells: earlierSpells,
    currentSpellHireDate: spell?.hireDate ?? null,
    presence,
    kpis,
    flags,
    changeLog,
    tieOuts: buildTieOuts(slots, scopedPeriods),
    tolerancesSource,
    otherCurrencies,
    otherCadences,
  };
}
