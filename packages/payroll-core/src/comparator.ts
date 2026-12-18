import type { EmployeeRecord, ComparisonOutput, AggregatedSummary } from "./types";
import type { Category } from "./annual/types";
import { matchEmployees, type DuplicateEmployeeId } from "./matcher";
import { diffComponents } from "./differ";
import { calculateDelta } from "./delta-calculator";
import { classifyMatchedPairs } from "./classifier";
import { detectAnomalies, type AnomalyTolerances } from "./anomaly-detector";
import { aggregateResults, computeCompanyNotes } from "./aggregator";
import { roundToMinorUnits, smallestUnit } from "./money";
import { detectLifeEvent, lifeEventNote, type PeriodWindow } from "./life-events";
import { minorUnits } from "./money";
import { detectPaidAfterTermination } from "./termination-pay";

export interface ComparisonResult {
  results: ComparisonOutput[];
  summary: AggregatedSummary;
}

/** At most this many IDs are listed in a refusal; the rest are counted. */
const MAX_IDS_IN_MESSAGE = 10;

/**
 * **How far above the crowd an individual movement still counts as the crowd.**
 *
 * A company note silences the per-person warnings its component drove, and the
 * question is where that stops. Three times the median movement of the people
 * who moved: a keying error that turned 8.5 overtime hours into 85.0 is ten
 * times it and stays a warning, while the ordinary spread of a construction
 * month — where overtime moves for most of the workforce and by very different
 * amounts — sits inside it.
 *
 * The median rather than the mean, because the mean of a month that contains
 * the outlier is dragged by it, which is how an error raises its own ceiling.
 */
const OUTLIER_MULTIPLE = 3;

/**
 * Raised when either register carries more than one row for an employee ID.
 *
 * Step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md. `matchEmployees` keeps the first
 * row per ID and the duplicate list used to be discarded, so the rest of the
 * rows left no trace: one person paid 5,000.00 twice reported a variance of
 * 0.00, `totalNet {previous: 5000, current: 5000, absolute: 0}` and no anomaly
 * of any kind — the whole second payment gone, under a headline saying nothing
 * had moved.
 *
 * The comparison refuses rather than picking a reading. Two rows for one ID may
 * be a genuine off-cycle second payment, a duplicated export, or one ID reused
 * for two people; summing is right for the first, double-counts the second and
 * merges two people's pay in the third, and nothing in a register distinguishes
 * them. The fix belongs in the source system, so the message names the IDs and
 * their row counts and asks for the register again.
 */
export class DuplicateEmployeeIdsError extends Error {
  readonly duplicates: readonly DuplicateEmployeeId[];

  constructor(duplicates: readonly DuplicateEmployeeId[]) {
    super(describeDuplicates(duplicates));
    this.name = "DuplicateEmployeeIdsError";
    this.duplicates = duplicates;
  }
}

function describeDuplicates(duplicates: readonly DuplicateEmployeeId[]): string {
  const subject =
    duplicates.length === 1
      ? "1 employee ID appears more than once"
      : `${duplicates.length} employee IDs appear more than once`;

  const listed = duplicates
    .slice(0, MAX_IDS_IN_MESSAGE)
    .map(
      (d) =>
        `${d.externalId} (${d.currentRows} ${rowWord(d.currentRows)} in the current register, ` +
        `${d.previousRows} in the previous)`,
    )
    .join("; ");

  const omitted = duplicates.length - MAX_IDS_IN_MESSAGE;
  const more = omitted > 0 ? ` and ${omitted} more` : "";

  return (
    `Comparison refused: ${subject} — ${listed}${more}. ` +
    "Two rows for one ID may be a second payment or a duplicated export, and the register " +
    "does not say which, so no total is reported. Correct the duplicate rows at source and " +
    "upload the register again."
  );
}

function rowWord(n: number): string {
  return n === 1 ? "row" : "rows";
}

export interface ComparisonOptions {
  /**
   * ISO 4217 code for the company's currency. Decides the minor units every
   * figure below is rounded to and the threshold at which a movement counts
   * as a change (step 8a). Omitted, everything behaves as two decimals, which
   * is what it did before and is right for most currencies — but wrong for
   * KWD, BHD, OMR, JOD, TND, IQD and LYD, where a real one-fils movement
   * rounded away and the employee read as "unchanged".
   */
  currency?: string;
  /**
   * Per-company anomaly thresholds (step 5), from `companies.settings`.
   * Omitted, `DEFAULT_TOLERANCES` applies.
   */
  tolerances?: Partial<AnomalyTolerances>;
  /**
   * The two period windows, so a hire or termination date can be placed in one
   * of them (PR 6.4).
   *
   * Omitted, no life event is detected from a date — termination *pay* is still
   * found, because that is on the row rather than in the calendar. A comparison
   * run without them behaves exactly as it did before.
   */
  currentPeriod?: PeriodWindow;
  previousPeriod?: PeriodWindow;
  /** A label for the previous period, for the "first full period" note. */
  previousPeriodLabel?: string;
  /**
   * The company's saved answer for what a component is, from
   * `component_categories`, falling back to the built-in vocabulary.
   *
   * The upload gate and the annual engine have always honoured these answers;
   * the comparison did not, so a US register whose "Regular Earnings" was
   * answered `base_salary` had its base pay computed from leave alone.
   */
  categoryOf?: (componentKey: string) => Category;
  /**
   * Each employee's `bonus_commission` total in earlier periods, newest
   * first, keyed by external id. Only `checkNetChange` reads it, and only to
   * escalate a commission more than twice the largest before it.
   *
   * Omitted, variable pay is still recognised and still downgraded — the
   * history only ever makes the result noisier, never quieter.
   */
  variablePayHistory?: Readonly<Record<string, readonly number[]>>;
  /**
   * **Base pay in the periods before the pair**, per employee id, newest
   * first (review PR 5.7).
   *
   * Only the duplicate-payment rule reads it, as the sample for a median.
   * See `AnomalyOptions.basePayHistory`: with no history the rule cannot
   * reach its two samples and stays silent, which is the safe direction for
   * an option a pure test will not pass.
   */
  basePayHistory?: Readonly<Record<string, readonly number[]>>;
  /**
   * How to print an amount in a flag. `apps/web` passes the same
   * `formatMoney` the cards use, so a finding reads "USD 2,358.98" rather
   * than "2358.98" (review PR 5.2; PR 7.2 extends it to the rest).
   *
   * Omitted, amounts print with two decimals and no code, which is what every
   * flag did before.
   */
  formatMoney?: (amount: number) => string;
}

type AnomalyFlag = NonNullable<ComparisonOutput["anomalyFlags"]>[number];

/**
 * A life event turns a **pay-movement** warning into an info note that
 * explains the movement, and leaves everything else alone (PR 6.4).
 *
 * The three things this must get right:
 *
 *   - **critical stays critical.** A negative net is a negative net whether or
 *     not somebody is leaving, and being paid after a termination date is
 *     *more* interesting on a leaver, not less. Downgrading by employee rather
 *     than by flag is how a real problem would have been hidden behind a life
 *     event.
 *   - only flags about the movement are rewritten. A reconciliation breach or a
 *     missing-component flag is not explained by somebody leaving, so it keeps
 *     its severity and its own words.
 *   - the note **says what the movement is**, rather than that there was one:
 *     "Final pay includes Unused Annual Leave on Termination 4,454.64."
 */
function applyLifeEvent(
  flags: readonly AnomalyFlag[],
  event: ReturnType<typeof detectLifeEvent>,
  current: EmployeeRecord | null,
  opts: ComparisonOptions,
): AnomalyFlag[] {
  const extra: AnomalyFlag[] = [];

  /**
   * Paid after the termination date had passed: either an overpayment to
   * recover or a wrong date. Raised here because nothing else looks at the
   * relationship between a date and a period window.
   *
   * **Review PR 5.2** moved the rule into `termination-pay.ts` so the upload
   * check and the Employee File raise the same finding, and split the
   * severity: critical when the payment includes time worked, a warning when
   * every component on it is one a later run can legitimately carry. The old
   * sentence named the raw ISO date and no amount at all, so the reader could
   * not tell USD 4,862.15 of worked time from a leave payout.
   */
  const paidAfter =
    current !== null && opts.currentPeriod !== undefined
      ? detectPaidAfterTermination(current, opts.currentPeriod, {
          formatMoney: opts.formatMoney,
          categoryOf: opts.categoryOf,
        })
      : null;
  if (paidAfter !== null) {
    extra.push({
      type: "paid_after_termination",
      severity: paidAfter.severity,
      description: paidAfter.description,
      /**
       * **Gross plus the employer cost on the same row** (review PR 9.3), the
       * review's own basis: the person was paid after the date and the
       * employer paid on top of it. On the US year PO-0105's two periods after
       * 18 July come to 4,862.15 of gross.
       */
      exposure: {
        amount: paidAfter.gross + paidAfter.employerCost,
        basis: "gross and employer cost paid after the termination date",
        counted: true,
      },
    });
  }

  if (event.lifeEvent === null) return [...flags, ...extra];

  const note = lifeEventNote(event, opts.previousPeriodLabel);

  const rewritten = flags.map((flag) => {
    if (flag.severity === "critical") return flag;
    if (!MOVEMENT_FLAGS.has(flag.type)) return flag;
    /**
     * **The exposure goes with the warning** (review PR 9.3). A life event
     * explains the movement, so there is no money to check: leaving the figure
     * on a downgraded flag would put an explained first or final pay into the
     * approval total, which is the opposite of what the downgrade says.
     */
    return { type: flag.type, severity: "info" as const, description: note, exposure: null };
  });

  return [...rewritten, ...extra];
}

/**
 * The flag types that are **about the size of the movement**, and so are
 * explained by a life event rather than merely softened by one.
 *
 * A closed set, named here rather than guessed from the severity: a flag added
 * later is loud until somebody decides it belongs in this list, which is the
 * safe direction for the default to point.
 */
const MOVEMENT_FLAGS = new Set([
  // "Net fell 39.9%, mostly from Unused Annual Leave on Termination."
  "net_change_beyond_tolerance",
  // "Base pay fell 59.1%" — a part-month, which is what leaving looks like.
  "base_rate_change",
]);

/**
 * Deliberately **not** in that set, though both fire on these employees:
 *
 *   `new_component_with_value` / `component_removed_with_value` are already
 *   `info` and already name the component, so they read correctly as they are —
 *   "Unused Annual Leave on Termination appears for the first time, at
 *   4,454.64" is the explanation, not a complaint.
 *
 *   `employer_contribution_missing` is about a column that may not be mapped.
 *   Leaving does not explain it, and the three super mistakes in the Australian
 *   register are exactly the thing it exists to catch.
 */

export function runComparison(
  currentEmployees: EmployeeRecord[],
  previousEmployees: EmployeeRecord[],
  opts: ComparisonOptions = {},
): ComparisonResult {
  const decimals = minorUnits(opts.currency);
  const { pairs, duplicates } = matchEmployees(currentEmployees, previousEmployees);

  // Before anything is classified, diffed or aggregated. Every figure below is
  // built from `pairs`, which holds one row per ID, so a duplicate makes all of
  // them wrong at once — and wrong in a direction the data cannot reveal.
  if (duplicates.length > 0) {
    throw new DuplicateEmployeeIdsError(duplicates);
  }

  const classifiedPairs = classifyMatchedPairs(pairs, decimals);

  const results: ComparisonOutput[] = classifiedPairs.map((pair) => {
    const currentComponents = pair.current?.components ?? {};
    const previousComponents = pair.previous?.components ?? {};

    const componentDeltas = diffComponents(currentComponents, previousComponents, decimals);

    const { absolute: grossDelta } = calculateDelta(
      pair.current?.grossSalary ?? null,
      pair.previous?.grossSalary ?? null,
      decimals,
    );

    const { absolute: netDelta } = calculateDelta(
      pair.current?.netSalary ?? null,
      pair.previous?.netSalary ?? null,
      decimals,
    );

    const event = detectLifeEvent(pair, {
      currentPeriod: opts.currentPeriod,
      previousPeriod: opts.previousPeriod,
    });

    const comparisonOutput: ComparisonOutput = {
      employeeExternalId: pair.employeeExternalId,
      employeeName: pair.employeeName,
      department: pair.department,
      currentComponents,
      previousComponents,
      componentDeltas,
      currentGross: pair.current?.grossSalary ?? null,
      previousGross: pair.previous?.grossSalary ?? null,
      currentNet: pair.current?.netSalary ?? null,
      previousNet: pair.previous?.netSalary ?? null,
      grossDelta,
      netDelta,
      status: pair.status,
      lifeEvent: event.lifeEvent,
      hireDate: event.hireDate,
      terminationDate: event.terminationDate,
      joinedInPeriod: event.joinedInPeriod,
      leftInPeriod: event.leftInPeriod,
      anomalyFlags: null,
    };

    const detected = detectAnomalies(pair.current, pair.previous, comparisonOutput, {
      tolerances: opts.tolerances,
      decimals,
      categoryOf: opts.categoryOf,
      variablePayHistory: opts.variablePayHistory?.[comparisonOutput.employeeExternalId],
      basePayHistory: opts.basePayHistory?.[comparisonOutput.employeeExternalId],
      formatMoney: opts.formatMoney,
      // The two windows, for the part-period rule's leaver half (review PR
      // 5.9). The same pair `detectLifeEvent` already reads above, so a
      // caller that supplies neither gets the quieter result from both.
      currentPeriod: opts.currentPeriod,
      previousPeriod: opts.previousPeriod,
    });

    const anomalyFlags = applyLifeEvent(detected, event, pair.current, opts);

    comparisonOutput.anomalyFlags = anomalyFlags.length > 0 ? anomalyFlags : null;

    return comparisonOutput;
  });

  /**
   * **A company-wide movement is one event, so it is one note.**
   *
   * When the same component moves the same way for more than half the
   * people compared — an annual bonus, a pay rise, an enterprise-agreement
   * increase — the per-person warnings for it become info notes that name
   * the event. The summary carries the single note.
   *
   * This has to run here rather than in the detector, which sees one
   * employee at a time and cannot know what happened to the other forty-two.
   * It is also why the annual bonus needed it: the bonus is larger than any
   * commission in the six periods before it, so the spike guard in
   * `checkNetChange` escalated it back to a warning for **everyone**.
   *
   * **A company-wide note must not hide an individual outlier.** Two tests
   * stand between the note and the downgrade, because without them the rule
   * silenced every warning its component drove, however large and whichever
   * way it went:
   *
   * - **Same direction.** In a December construction comparison overtime fell
   *   for 815 of 1,176 people, so the note's direction is `down` — and one
   *   person whose overtime *rose* tenfold, 8.5 hours keyed as 85.0, was
   *   downgraded along with them. A movement against the company's is not the
   *   company's movement. The sign is read from the person's own
   *   `componentDeltas`, never parsed back out of the description.
   * - **Not an outlier.** Overtime and base pay move for most of a
   *   construction workforce every month, so without a size test the note is
   *   a standing amnesty for those components. More than `OUTLIER_MULTIPLE`
   *   times the note's `medianAbsMove` stays a warning.
   *
   * `exposure` is untouched either way: what the money is does not change
   * because the company moved too, only whether anybody is asked to look.
   */
  const notes = computeCompanyNotes(
    results,
    (v) => roundToMinorUnits(v, decimals),
    smallestUnit(decimals),
  );
  if (notes.length > 0) {
    const companyWide = new Set(notes.map((n) => n.component));
    for (const result of results) {
      if (!result.anomalyFlags) continue;
      for (const flag of result.anomalyFlags) {
        if (flag.type !== "net_change_beyond_tolerance") continue;
        if (flag.severity !== "warning") continue;
        const driver = [...companyWide].find((c) => flag.description.includes(`"${c}"`));
        if (!driver) continue;
        const note = notes.find((n) => n.component === driver)!;

        /**
         * This person's own movement in the driver component. A flag whose
         * driver has no delta on this row cannot be judged either way, so it
         * keeps the severity the detector gave it.
         */
        const moved = result.componentDeltas.find((d) => d.component === driver)?.absoluteDiff;
        if (moved === null || moved === undefined) continue;

        // Against the company's direction: not the company's movement.
        if (note.direction === "up" ? moved <= 0 : moved >= 0) continue;

        /**
         * Far above the crowd: still this person's finding. Guarded on a
         * positive median so a note with no yardstick downgrades as before —
         * quieter rather than noisier, the safe direction here.
         */
        if (note.medianAbsMove > 0 && Math.abs(moved) > OUTLIER_MULTIPLE * note.medianAbsMove) {
          continue;
        }

        flag.severity = "info";
        flag.description =
          `${flag.description} ` +
          `"${driver}" moved for ${note.employeeCount} of ${note.comparedCount} ` +
          "employees this period, so this is a company-wide change rather than " +
          "something about this person.";
      }
    }
  }

  const summary = aggregateResults(results, decimals, opts.categoryOf);

  return { results, summary };
}
