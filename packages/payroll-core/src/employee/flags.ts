import type { Category } from "../annual/types";
import type { EmployeeRecord, ComparisonOutput } from "../types";
import {
  reconcileRegister,
  describeBreach,
  type ReconcileRow,
  type ReconciliationReport,
} from "../reconcile";
import { detectAnomalies, DEFAULT_TOLERANCES, type AnomalyTolerances } from "../anomaly-detector";
import { resolveEmployeeCategory } from "./file";
import { diffComponents } from "../differ";
import { calculateDelta } from "../delta-calculator";
import { cleanPaidSlots, paidSlots, gapLabelsBetween } from "./slots";
import { detectPaidAfterTermination, type TerminationPayRow } from "../termination-pay";
import { detectExemptOvertime } from "../us/exempt-overtime";
import { detectMatchGaps, retirementSidesOf } from "../us/retirement-match";
import { smallestUnit } from "../money";
import { detectPartPeriodPay, isPartPeriod, workingDayShare } from "../part-period";
import type { EmployeeFlag, EmployeeSlotRow, EmployeeSnapshotRow } from "./types";

/**
 * Reconciliation breaches and anomaly flags, by reuse (step C4).
 *
 * Two engines in this package already do this work. Neither is called the
 * obvious way here, and both reuses are worth stating precisely, because
 * re-implementing either produces a third answer to a question the product
 * should only have one answer to.
 */

/**
 * The slot's components as `reconcileRegister` wants them.
 *
 * Absent keys stay absent rather than becoming 0 — `reconcileRegister` skips
 * `null` and `undefined`, and a blank cell read as 0 is spec 7.14's trap.
 */
function componentsOf(slot: EmployeeSlotRow): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const component of slot.components) out[component.key] = component.total;
  return out;
}

/**
 * The window the slot's pay was actually **for**, from the uploads on it.
 *
 * Never `slot.slot.start`/`.end`, for the same reason the termination rule
 * refuses them: a 26th-to-25th payroll's calendar slot is labelled "June" and
 * is not the fortnight anybody was paid for, and a rule that counts working
 * days inside a window would count the wrong ones. Several uploads merged onto
 * one slot — an off-cycle run beside the ordinary one — span from the earliest
 * start to the latest end, which is the period the slot's summed money covers.
 */
function runWindowOf(slot: EmployeeSlotRow): { start: string; end: string } | null {
  let start: string | null = null;
  let end: string | null = null;
  for (const run of slot.runs) {
    if (start === null || run.periodStart < start) start = run.periodStart;
    if (end === null || run.periodEnd > end) end = run.periodEnd;
  }
  return start === null || end === null ? null : { start, end };
}

/**
 * Reconcile one employee's range, with the **slots** as the rows.
 *
 * `reconcileRegister` takes `{rows, decimals, rowNumbers, answeredCategories}`
 * where each row is `{employeeId, gross, net, components}`. Passing one
 * pseudo-row per paid slot, with the slot label in place of the employee id,
 * buys three things that calling it per slot does not:
 *
 *   - `breaches` comes back per slot with `expected`, `actual` and
 *     `difference` — exactly spec 4.3's "the slot, the expected figure, the
 *     register's figure and the difference", for all four checks, on **every**
 *     slot in range rather than only the latest. That is spec 7.16.
 *   - `mixedSignColumns` is computed per column **across the range**, which is
 *     precisely spec 7.15's "when a key has both signs for this employee in
 *     range". It is not obtainable by calling the function per slot, because
 *     sign inference is a column-across-rows pass. **This is the reason for the
 *     pseudo-row shape — do not "simplify" it into a per-slot call, which
 *     silently loses all mixed-sign detection.**
 *   - a column it cannot read already suppresses that row's identity-2 verdict,
 *     which is spec 7.15's "suppress the deduction-rate KPIs for the affected
 *     slots" for free.
 *
 * Only paid slots are passed. A `not_paid` or `missing` slot has no rows, so
 * its pseudo-row would be all zeros: it can raise no breach (0 - 0 = 0 on both
 * identities) and carries no sign information, so including it changes nothing
 * and costs a row.
 *
 * Tolerance is the currency's minor unit, absolute, via `decimals`. Not a
 * percentage — 2% of a 20M payroll hides 400,000.
 */
export function reconcileEmployeeRange(opts: {
  slots: readonly EmployeeSlotRow[];
  decimals: number;
  savedCategories?: Readonly<Record<string, Category>>;
}): ReconciliationReport {
  const rows: ReconcileRow[] = paidSlots(opts.slots).map((slot) => ({
    employeeId: slot.slot.label,
    gross: slot.gross ?? 0,
    net: slot.net ?? 0,
    components: componentsOf(slot),
  }));

  return reconcileRegister({
    rows,
    decimals: opts.decimals,
    answeredCategories: opts.savedCategories,
  });
}

/**
 * One **uploaded period's** rows summed, as `detectPaidAfterTermination` wants
 * them.
 *
 * Per period and not per slot, because the rule is a date-against-window test
 * and the slot's window is the calendar grid point rather than what anybody
 * was paid for. Duplicate rows are summed, which is the Employee File's answer
 * everywhere else and the figure that ties to the register.
 *
 * A blank cell stays **null, never 0**: `detectPaidAfterTermination` skips
 * null, and a key read as 0 would be listed as a component of the payment
 * (spec 7.14).
 */
function periodRowOf(rows: readonly EmployeeSnapshotRow[]): TerminationPayRow {
  let grossSalary = 0;
  let terminationDate: string | null = null;
  const components: Record<string, number | null> = {};

  for (const row of rows) {
    grossSalary += row.gross;
    if (
      row.terminationDate !== null &&
      (terminationDate === null || row.terminationDate > terminationDate)
    ) {
      terminationDate = row.terminationDate;
    }
    for (const [key, value] of Object.entries(row.components)) {
      if (value === null) {
        if (!(key in components)) components[key] = null;
        continue;
      }
      components[key] = (components[key] ?? 0) + value;
    }
  }

  return { grossSalary, terminationDate, components };
}

/** An `EmployeeRecord`, as the anomaly detector wants one, from a slot. */
function recordOf(slot: EmployeeSlotRow, externalId: string): EmployeeRecord {
  return {
    externalId,
    name: slot.name ?? externalId,
    department: slot.department,
    components: componentsOf(slot),
    grossSalary: slot.gross ?? 0,
    netSalary: slot.net ?? 0,
  };
}

/**
 * The `ComparisonOutput` a pair of slots implies.
 *
 * Built locally rather than by calling `runComparison`, which throws
 * `DuplicateEmployeeIdsError` — correct for a register-wide comparison, wrong
 * here, where the file sums duplicate rows and flags the slot instead. It also
 * matches whole registers against each other, which is not what is being
 * compared.
 */
function comparisonOf(
  current: EmployeeSlotRow,
  previous: EmployeeSlotRow,
  externalId: string,
  decimals: number,
): ComparisonOutput {
  const currentComponents = componentsOf(current);
  const previousComponents = componentsOf(previous);
  const gross = calculateDelta(current.gross, previous.gross, decimals);
  const net = calculateDelta(current.net, previous.net, decimals);

  return {
    employeeExternalId: externalId,
    employeeName: current.name ?? externalId,
    department: current.department,
    currentComponents,
    previousComponents,
    componentDeltas: diffComponents(currentComponents, previousComponents, decimals),
    currentGross: current.gross,
    previousGross: previous.gross,
    currentNet: current.net,
    previousNet: previous.net,
    grossDelta: gross.absolute,
    netDelta: net.absolute,
    // `detectAnomalies` never reads `status`; the classifier that produces it
    // compares whole registers, which is not what a slot pair is.
    status: "unchanged",
    /**
     * Nor does it read any of these (PR 6.4). The Employee File has its own,
     * richer account of leaving and starting — `presence.ts`'s final settlement
     * and "possibly prorated" slots, and now the employment spells — so the
     * comparison's life events are deliberately not computed here. Reusing
     * them would give one screen two answers to the same question.
     */
    lifeEvent: null,
    hireDate: current.hireDate,
    terminationDate: current.terminationDate,
    joinedInPeriod: false,
    leftInPeriod: false,
    anomalyFlags: null,
  };
}

/**
 * Anomaly types the reconciliation pass already owns.
 *
 * `detectAnomalies` checks these on the current period alone, so iterating
 * pairs would raise them once per pair and never for the first paid slot, which
 * has no pair. `reconcileEmployeeRange` checks the same two identities on
 * **every** paid slot, which is both complete and what spec 7.16 asks for, so
 * the pairwise copies are dropped.
 */
const RECONCILIATION_OWNED = new Set(["negative_net", "net_exceeds_gross"]);

/**
 * Anomaly types a **series** rule above already owns.
 *
 * The same reason as `RECONCILIATION_OWNED`, with a sharper edge:
 * `detectMatchStopped` can only see the period the employer match stopped in,
 * while `detectMatchGaps` sees every period of the gap including that one. Both
 * would fire on PO-0104's BW9 and say it in two different sentences, so the
 * pairwise copy is dropped and the series rule is the file's answer.
 */
const SERIES_OWNED = new Set(["employer_match_stopped"]);

export interface EmployeeFlagsResult {
  flags: EmployeeFlag[];
  reconciliation: ReconciliationReport;
  /** The tolerances the pairwise checks used. */
  tolerances: AnomalyTolerances;
  /** Whether they came from `companies.settings` or the defaults. */
  tolerancesSource: "company" | "default";
}

export interface BuildEmployeeFlagsOptions {
  externalId: string;
  slots: readonly EmployeeSlotRow[];
  decimals: number;
  savedCategories?: Readonly<Record<string, Category>>;
  /** From `companies.settings`. Absent falls back to `DEFAULT_TOLERANCES`. */
  tolerances?: Partial<AnomalyTolerances>;
  /**
   * How a flag prints an amount. Injected, because this package has no
   * currency: `apps/web` passes the same `formatMoney` every card uses, so
   * the flag reads "USD 2,358.98" rather than "2358.98" (review PR 5.2).
   */
  formatMoney?: (amount: number) => string;
}

export function buildEmployeeFlags(opts: BuildEmployeeFlagsOptions): EmployeeFlagsResult {
  const { externalId, slots, decimals, savedCategories } = opts;

  const reconciliation = reconcileEmployeeRange({ slots, decimals, savedCategories });

  const byLabel = new Map<string, EmployeeSlotRow>();
  for (const slot of slots) byLabel.set(slot.slot.label, slot);

  const flags: EmployeeFlag[] = [];

  for (const breach of reconciliation.breaches) {
    const slot = byLabel.get(breach.employeeId);
    flags.push({
      type: breach.code,
      // Both identities failing and either impossibility is `critical`: these
      // are arithmetic that cannot be right, whatever the payroll system
      // intended, and spec 7.16 requires them findable from the list.
      severity: "critical",
      description: describeBreach(breach, decimals),
      source: "reconciliation",
      slotLabel: breach.employeeId,
      slotIndex: slot?.slot.index ?? null,
      expected: breach.expected,
      actual: breach.actual,
      difference: breach.difference,
      /**
       * **A tie-out gap is not money anybody owes** (review PR 9.3). The
       * identity says the register disagrees with itself by `difference`; who
       * is short, and by how much, is not something the register can say. The
       * figure stays on `difference`, where it means what it means.
       */
      exposure: null,
      spansGap: false,
    });
  }

  for (const column of reconciliation.mixedSignColumns) {
    flags.push({
      type: "mixed_sign_column",
      severity: "warning",
      description:
        `"${column.componentKey}" is written as a positive magnitude for some periods and a ` +
        "negative delta for others, so it cannot be read without guessing which rows reduce " +
        "net. The deduction identity is not stated for the affected slots.",
      source: "reconciliation",
      slotLabel: null,
      slotIndex: null,
      expected: null,
      actual: null,
      exposure: null,
      difference: null,
      spansGap: false,
    });
  }

  /**
   * **Paid after the termination date** (review PR 5.2), per uploaded period.
   *
   * The rule is `termination-pay.ts`'s, so the Employee File says exactly what
   * the upload check said before the period landed and what the comparison
   * says about the same row. Nothing here was raising it at all: the
   * reconciliation checks two identities and `detectAnomalies` checks
   * movements, and neither has ever looked at a date.
   *
   * The window is each **run's** own `periodStart`/`periodEnd`, never the
   * slot's: a 26th-to-25th payroll's slot window is not the window anybody
   * was paid for, and the whole rule is a date against a window. Two uploads
   * merged onto one slot are two payments and raise two flags.
   *
   * A `duplicate` slot is **not** skipped the way the pairwise checks below
   * skip it. They skip it because summing two rows reads as a doubling; this
   * compares a date with a window, and the sum is the money that left.
   */
  for (const slot of paidSlots(slots)) {
    for (const run of slot.runs) {
      const finding = detectPaidAfterTermination(
        periodRowOf(slot.rows.filter((row) => row.payrollPeriodId === run.periodId)),
        { start: run.periodStart, end: run.periodEnd },
        { formatMoney: opts.formatMoney },
      );
      if (finding === null) continue;

      flags.push({
        type: "paid_after_termination",
        severity: finding.severity,
        description: finding.description,
        source: "anomaly",
        slotLabel: slot.slot.label,
        slotIndex: slot.slot.index,
        expected: null,
        actual: null,
        difference: null,
        // Gross and the employer cost on the same row (review PR 9.3).
        exposure: {
          amount: finding.gross + finding.employerCost,
          basis: "gross and employer cost paid after the termination date",
          counted: true,
        },
        spansGap: false,
      });
    }
  }

  /**
   * **Overtime paid to an employee marked Exempt** (review PR 5.5), per slot.
   *
   * Per slot rather than per run, because unlike the termination rule this
   * one asks nothing about a window: a duplicate slot's summed overtime is
   * the money that was paid, which is the figure the file reports
   * everywhere else.
   */
  for (const slot of paidSlots(slots)) {
    const exempt = detectExemptOvertime(
      { dimensions: slot.dimensions, components: componentsOf(slot) },
      { categoryOf: resolveEmployeeCategory(savedCategories), formatMoney: opts.formatMoney },
    );
    if (exempt === null) continue;

    flags.push({
      type: "exempt_overtime",
      severity: "warning",
      description: exempt.description,
      source: "anomaly",
      slotLabel: slot.slot.label,
      slotIndex: slot.slot.index,
      expected: null,
      actual: null,
      difference: null,
      exposure: { amount: exempt.overtime, basis: "the overtime paid", counted: true },
      spansGap: false,
    });
  }

  /**
   * **A deferral with no employer contribution beside it** (review PR 5.4),
   * for every period of the range it happened in.
   *
   * The comparison can only ever notice the period the match *stopped* in;
   * PO-0104's gap runs for five, 19 Apr to 27 Jun 2026, and four of them look
   * ordinary pairwise because the match was already zero on both sides. The
   * series is what sees them, which is why the rule has two halves and the
   * file owns this one.
   *
   * `slots` is the **current spell** by construction, so nothing here is
   * compared across a recycled id: the previous holder's match says nothing
   * about this one's.
   */
  const paid = paidSlots(slots);
  const categoryOf = resolveEmployeeCategory(savedCategories);
  const gaps = detectMatchGaps(
    paid.map((slot) => retirementSidesOf(componentsOf(slot), categoryOf)),
    { quantum: smallestUnit(decimals), formatMoney: opts.formatMoney },
  );

  for (const gap of gaps) {
    const slot = paid[gap.index];
    if (slot === undefined) continue;
    flags.push({
      type: "employer_match_stopped",
      severity: "warning",
      description: gap.description,
      source: "anomaly",
      slotLabel: slot.slot.label,
      slotIndex: slot.slot.index,
      expected: null,
      actual: null,
      difference: null,
      /**
       * The deferral the employer did not match, per period of the gap. Over
       * PO-0104's five periods that is 591.35, the review's figure — exactly
       * because this company matches at 100%, which Clarivo cannot see and so
       * does not claim.
       */
      exposure: {
        amount: Math.abs(gap.deferral),
        basis: "the deferral with no employer contribution beside it",
        counted: true,
      },
      spansGap: false,
    });
  }

  /**
   * **A joiner or a leaver paid for a whole period** (review PR 5.9).
   *
   * The series owns this rule, because a joiner is invisible pairwise: there
   * is no previous row at all, so the comparison has nothing to compare and
   * the first period of an employment is exactly where the overpayment lands.
   * `anomaly-detector.ts` reaches the leaver half, which does have two sides.
   *
   * Three narrowings, each the quiet direction:
   *
   *   - **`cleanPaidSlots`, not `paidSlots`.** A `duplicate` slot's base pay is
   *     two rows summed, which reads as a doubling against any full period and
   *     is already excluded from every rate and average in this file.
   *   - **The neighbour must sit on the adjacent slot index.** The full period
   *     is the one next door — after a hire, before a termination. Reaching
   *     past a `missing` or unpaid slot to the next paid one would compare
   *     against a period that may be months away and on a different salary,
   *     and a *lower* neighbour inflates the figure this flag states.
   *   - **The neighbour must be a whole period itself**, or the expected
   *     amount is a share of a share. Somebody hired and gone inside two
   *     periods has no full period in range, and the file says nothing.
   *
   * `slots` is the current spell by construction, so the neighbour is never
   * the previous holder of a recycled id.
   */
  const clean = cleanPaidSlots(slots);
  for (let i = 0; i < clean.length; i += 1) {
    const slot = clean[i];
    if (slot === undefined) continue;
    const window = runWindowOf(slot);
    if (window === null) continue;

    const coverage = workingDayShare(window, slot);
    if (coverage === null || coverage.share >= 1) continue;

    const neighbour = coverage.reason === "hired" ? clean[i + 1] : clean[i - 1];
    if (neighbour === undefined) continue;
    if (Math.abs(neighbour.slot.index - slot.slot.index) !== 1) continue;

    const neighbourWindow = runWindowOf(neighbour);
    if (neighbourWindow === null) continue;
    if (workingDayShare(neighbourWindow, neighbour) !== null) continue;

    const finding = detectPartPeriodPay(
      {
        period: window,
        components: componentsOf(slot),
        hireDate: slot.hireDate,
        terminationDate: slot.terminationDate,
        fullPeriodComponents: componentsOf(neighbour),
      },
      { categoryOf, formatMoney: opts.formatMoney, quantum: smallestUnit(decimals) },
    );
    if (finding === null) continue;

    flags.push({
      type: "part_period_overpaid",
      severity: "warning",
      description: finding.description,
      source: "anomaly",
      slotLabel: slot.slot.label,
      slotIndex: slot.slot.index,
      exposure: {
        amount: finding.over,
        basis: "base pay above the working days employed",
        counted: true,
      },
      expected: null,
      actual: null,
      difference: null,
      spansGap: false,
    });
  }

  const tolerances: AnomalyTolerances = { ...DEFAULT_TOLERANCES, ...opts.tolerances };
  const tolerancesSource: "company" | "default" =
    opts.tolerances && Object.keys(opts.tolerances).length > 0 ? "company" : "default";

  // Pairwise checks run over consecutive members of P(e) — the same `paid`
  // list the series rule above reads — so a pair spanning a `missing` slot is
  // computed between the two **covered** slots and marked "spans a gap"
  // rather than skipped: the movement is real, it is just measured over a
  // longer window than one slot.
  for (let i = 1; i < paid.length; i++) {
    const previous = paid[i - 1];
    const current = paid[i];
    if (!previous || !current) continue;
    // Summing two rows looks like a doubling, so a duplicate slot on either
    // side would fire `net_change_beyond_tolerance` spuriously.
    if (previous.kind === "duplicate" || current.kind === "duplicate") continue;

    const gapLabels = gapLabelsBetween(slots, previous.slot.index, current.slot.index);
    const detected = detectAnomalies(
      recordOf(current, externalId),
      recordOf(previous, externalId),
      comparisonOf(current, previous, externalId, decimals),
      /**
       * The company's saved answers, the same ones `reconcileEmployeeRange`
       * above already reads. They were loaded here and handed to the
       * reconciliation but not to the detector, so the Employee File's flags
       * decided what base pay was from the built-in vocabulary while its
       * tie-outs used the company's own answers — the same split that made a
       * US register report "Base pay fell 100.0%" every period somebody took
       * no leave.
       */
      {
        tolerances,
        decimals,
        categoryOf: resolveEmployeeCategory(savedCategories),
        /**
         * And the formatter, which was missing: every money figure the
         * detector writes reached this page as a raw float, so a missing
         * employer contribution printed `118.27` beside cards reading
         * `USD 118.27`. The same `formatMoney` the series rules above use.
         */
        formatMoney: opts.formatMoney,
        /**
         * **The series the file already holds** (review PR 9.3).
         *
         * These two were never passed, and the cost was specific: the Employee
         * File is the one view with a person's whole year in hand, and it was
         * the only view that could not see a month's salary paid twice.
         * `checkDuplicatePayment` needs two samples at least, so with no
         * history it returned on `sample.length < 2` for every pair and
         * QH-1004's doubled February read as "Base pay rose 100.0%" — a
         * warning worded like every other movement, which is the exact finding
         * review PR 5.7 raised against the comparison. The file inherited it.
         * The same omission left `checkNetChange` unable to escalate a
         * best-ever commission month back to a warning.
         *
         * **Six periods, not the whole series, and that is deliberate.** The
         * file could pass every earlier slot; the comparison can only afford
         * the six it queries. A longer sample here would give a different
         * median, so the file and the Dashboard would print two figures for one
         * employee's one duplicate payment. One answer, shorter sample.
         *
         * The window ends **before** `previous`, because the detector adds the
         * previous period's own base as the first sample itself.
         */
        basePayHistory: historyOf(paid, i, "base_salary", { excludePartPeriods: true }),
        variablePayHistory: historyOf(paid, i, "bonus_commission"),
        /**
         * **The previous slot's window, and deliberately not the current
         * one.**
         *
         * `checkDuplicatePayment` reads it to keep a part period out of its
         * median sample: `historyOf` above excludes part periods from the
         * history, but the previous side joins that sample inside the
         * detector, so without this a starter whose *previous* slot is their
         * short first month still reaches a false critical.
         *
         * The detector's own part-period rule needs **both** windows and so
         * stays dormant, which is what this file wants: it raises
         * `part_period_overpaid` itself, over the whole series, and a second
         * pairwise copy would report one short month twice.
         */
        previousPeriod: { start: previous.slot.start, end: previous.slot.end },
      },
    );

    for (const flag of detected) {
      if (RECONCILIATION_OWNED.has(flag.type) || SERIES_OWNED.has(flag.type)) continue;
      flags.push({
        type: flag.type,
        severity: flag.severity,
        description: flag.description,
        source: "anomaly",
        slotLabel: current.slot.label,
        slotIndex: current.slot.index,
        expected: null,
        actual: null,
        difference: null,
        // The detector's own figure, carried rather than recomputed: the file
        // and the Dashboard must not put two amounts on one finding.
        exposure: flag.exposure,
        spansGap: gapLabels.length > 0,
      });
    }
  }

  return { flags, reconciliation, tolerances, tolerancesSource };
}

/** The two flag types that must be findable from the list without opening a file. */
export const CRITICAL_LIST_FLAGS: readonly string[] = ["net_exceeds_gross", "negative_net"];

/**
 * The last six clean paid slots **before** `paid[index - 1]`, as that
 * category's totals, oldest first.
 *
 * `duplicate` slots are left out: a slot holding two rows is summed, so its
 * base is itself a doubling, and putting it in the sample would raise the
 * median by half a month and hide the very thing the median is there to find.
 *
 * `excludePartPeriods` additionally drops a slot holding the person's hire or
 * termination date, and the spell's own first slot. Only the base-pay sample
 * asks for it: that sample feeds a median the current month is tested against
 * as an exact multiple, so a fraction of a month's pay in it produces a
 * critical on an ordinary starter. The variable-pay sample is read for a
 * largest-so-far comparison instead, where a short month is simply a small
 * number and distorts nothing.
 *
 * `paid` is already restricted to the current employment spell, so `i === 0`
 * is that spell's first slot — a hire date earlier than the first uploaded
 * period leaves no date inside any window to find, and the slot is a part
 * period all the same.
 */
function historyOf(
  paid: readonly EmployeeSlotRow[],
  index: number,
  category: Category,
  opts: { excludePartPeriods?: boolean } = {},
): number[] {
  const history: number[] = [];
  for (let i = index - 2; i >= 0 && history.length < 6; i--) {
    const slot = paid[i];
    if (!slot || slot.kind === "duplicate") continue;
    if (opts.excludePartPeriods) {
      if (i === 0) continue;
      if (isPartPeriod({ start: slot.slot.start, end: slot.slot.end }, slot)) continue;
    }
    history.push(slot.byCategory[category] ?? 0);
  }
  return history.reverse();
}
