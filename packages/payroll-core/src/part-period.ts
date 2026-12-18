import { classifyComponent } from "./annual/classify";
import type { Category } from "./annual/types";
import { formatDayMonthYear } from "./date-text";
import type { PeriodWindow } from "./life-events";

/**
 * **Part-period pay for a joiner or a leaver** (review PR 5.9).
 *
 * Every row carries a hire and a termination date, and nothing compared the pay
 * with the days employed. A starter or a leaver paid for the whole period is
 * one of the commonest overpayments in payroll, and it is invisible to every
 * other rule here: the amount is *lower* than a full period for a joiner whose
 * first period is short, so no movement test fires, and the register still
 * reconciles because the money really was paid.
 *
 * ## The measure is working days, not calendar days
 *
 * Monday to Friday, counted inclusively across the period. Both sample years
 * are prorated this way and the arithmetic matches to the cent:
 *
 *   - Darren Pike left on 18 September 2026. September has 22 working days and
 *     he was employed for 14 of them, and his September base is exactly
 *     `6,059.73 x 14/22 = 3,856.19` — 6,059.73 being his **July** base, the
 *     last whole month he worked a full set of ordinary hours. So the
 *     employer prorates on this measure, to the cent.
 *
 *     His August base is 5,220.69, which is the figure the series half
 *     actually measures against, and 3,856.19 is below that too: the rule is
 *     silent whichever whole period is next door. That a construction
 *     register's ordinary hours move month to month is why the rule fires
 *     only on pay **at or above** a full period's and never on a proration
 *     that uses a different basis.
 *   - The August 2026 joiners started on **Monday 3 August**. 1 and 2 August
 *     are a Saturday and a Sunday, so they were employed for all 21 of the
 *     month's working days and their share is **1.000** — which is why a rule
 *     written on calendar days would raise three findings against a register
 *     that is right.
 *
 * `holidays` is accepted and defaults to empty. Clarivo has no public-holiday
 * calendar and must not invent one: a public holiday in Australia can be
 * observed across one State and not another, and a wrong holiday moves the
 * expected figure in a direction somebody would act on. Supplied, a holiday is
 * dropped from **both** the numerator and the denominator, so it cannot change
 * the share on its own.
 *
 * ## Like for like, by heading
 *
 * **Base pay is compared through the headings the full period also pays.**
 * The classifier reads a leave line as base pay, and rightly: paid leave is
 * pay for ordinary hours. But the *same column* carries the lump sum that
 * settles unused leave on the way out, and the two are indistinguishable from
 * a column name — "PTO Pay" and "Salary" match the one `salary-bare` rule, so
 * no classifier rule can separate them.
 *
 * PO-0105 is the case. His final fortnight, 13-26 July 2025, pays 40 regular
 * hours and `USD 1,107.60` — **exactly** the 5-of-10 working days he was
 * employed for — and beside it `USD 1,273.74` of PTO Pay, the payout. Totalled,
 * his base pay reads 2,381.34 against a full period's 2,215.20, and the rule
 * called a correct final pay an overpayment. Restricted to the headings the
 * previous period pays — Regular Earnings and Holiday Pay — it reads 1,107.60
 * and says nothing.
 *
 * A heading with no counterpart cannot say whether this period was paid "at
 * least a full period's" through it: there is no full-period figure to be at
 * least as much as. The restriction can only ever lower the figure the rule
 * tests, so it is the quiet direction, which is the one to take for a rule
 * that names an amount somebody will go and look for.
 *
 * ## One-sided, on purpose
 *
 * It fires only when base pay is **at least** the adjacent full period's while
 * the share is below 1. It does not check that a proration is exactly right:
 * Kieran Doyle's final period is prorated on a slightly different basis from
 * the one above, which is the employer's arrangement and not a finding, and a
 * rule that policed the formula would raise a figure against every part period
 * in every register. What it says is narrower and defensible — this employee
 * was not employed for the whole period, and was paid as though they were.
 *
 * ## Why the full period has to come from the caller
 *
 * The expected figure is the adjacent **full** period's base pay times the
 * share, and which period is adjacent depends on the direction: the period
 * *after* a hire, the period *before* a termination. A pairwise comparison can
 * see the second and not the first — a joiner has no row on the previous
 * register at all — so the series is where this rule is complete. See
 * `employee/flags.ts` for that half and `anomaly-detector.ts` for the leaver
 * half the comparison can reach.
 */

const SATURDAY = 6;
const SUNDAY = 0;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Working days in an inclusive range, Monday to Friday, less any holiday given.
 *
 * UTC throughout: these are calendar dates with no time and no zone, and a
 * local-time `Date` puts one a day out for half the year — which here would
 * move a weekend and change the count.
 */
export function countWorkingDays(
  start: string,
  end: string,
  holidays: readonly string[] = [],
): number {
  if (!ISO_DATE.test(start) || !ISO_DATE.test(end)) return 0;
  const from = new Date(`${start}T00:00:00Z`);
  const to = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return 0;

  const skip = new Set(holidays);
  let days = 0;
  const cursor = from;
  while (cursor <= to) {
    const day = cursor.getUTCDay();
    const iso = cursor.toISOString().slice(0, 10);
    if (day !== SATURDAY && day !== SUNDAY && !skip.has(iso)) days += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export interface EmploymentDates {
  hireDate?: string | null;
  terminationDate?: string | null;
}

/**
 * Whether a date falls inside a period, both ends included.
 *
 * ISO-8601 strings compare correctly as strings, which is why nothing here
 * parses a `Date`: a `Date` would bring a timezone to a question that has
 * none, and the register's dates are days rather than instants.
 */
export function dateInPeriod(date: string | null | undefined, period: PeriodWindow): boolean {
  if (date === null || date === undefined) return false;
  return date >= period.start && date <= period.end;
}

/**
 * **Does this period hold either end of this person's employment?**
 *
 * The cheap half of `workingDayShare`, exported because three callers need the
 * question answered without the arithmetic: a part period is not a sample.
 *
 * `checkDuplicatePayment` takes a median of a person's earlier base pay and
 * asks whether this month is exactly twice it. A starter's first part month
 * belongs to no such series — it is a fraction of a month's pay, not a
 * month's pay — and leaving it in is how a new starter became a critical.
 * A starter hired on the 29th of August has 2 working days in August and 21
 * in September, which sum to October's 23: October then sits at exactly twice
 * the median of a two-sample series whose median was the mean of a part month
 * and a full one.
 *
 * A period holding a termination date is the same thing at the other end.
 */
export function isPartPeriod(period: PeriodWindow, dates: EmploymentDates): boolean {
  return dateInPeriod(dates.hireDate, period) || dateInPeriod(dates.terminationDate, period);
}

export interface WorkingDayShare {
  /** Working days the employee was employed for, inside the period. */
  employedDays: number;
  /** Working days in the whole period. */
  periodDays: number;
  /** `employedDays / periodDays`, 1 when they covered the whole period. */
  share: number;
  /** Which date made this a part period. Both can be true; `hired` is named. */
  reason: "hired" | "left";
  /** The date itself, for the message. */
  date: string;
}

/**
 * The share of the period's working days this employee was employed for, or
 * `null` when the period is not a part period at all.
 *
 * `null` rather than `{ share: 1 }` for a period containing neither date: "this
 * is not a part period" and "this is a part period that happens to cover every
 * working day" are different facts, and the August joiners are the second.
 */
export function workingDayShare(
  period: PeriodWindow,
  dates: EmploymentDates,
  holidays: readonly string[] = [],
): WorkingDayShare | null {
  const hired = dates.hireDate ?? null;
  const left = dates.terminationDate ?? null;
  const hiredInside = dateInPeriod(hired, period);
  const leftInside = dateInPeriod(left, period);
  if (!hiredInside && !leftInside) return null;

  const periodDays = countWorkingDays(period.start, period.end, holidays);
  if (periodDays === 0) return null;

  const from = hiredInside && hired !== null && hired > period.start ? hired : period.start;
  const to = leftInside && left !== null && left < period.end ? left : period.end;
  const employedDays = countWorkingDays(from, to, holidays);

  return {
    employedDays,
    periodDays,
    share: employedDays / periodDays,
    // A period holding both dates is somebody hired and gone inside it; the
    // hire is what the message leads with, because it is the earlier fact.
    reason: hiredInside ? "hired" : "left",
    date: (hiredInside ? hired : left) ?? period.start,
  };
}

/**
 * Total of every component the vocabulary — or the company's own answer — reads
 * as base salary.
 *
 * The one definition in the package: `anomaly-detector.ts` imports it rather
 * than keeping the private copy it used to have, because a rule that compares
 * base pay across two periods and a rule that compares it against a share of a
 * period have to mean the same thing by "base pay".
 */
export function basePayOf(
  components: Readonly<Record<string, number | null>>,
  categoryOf: (key: string) => Category = classifyComponent,
): number {
  let total = 0;
  for (const [key, value] of Object.entries(components)) {
    if (value === null || value === undefined) continue;
    if (categoryOf(key) === "base_salary") total += value;
  }
  return total;
}

/**
 * Base pay through the headings `against` also pays, and those headings.
 *
 * A key counts when it is base pay **and** `against` carries at least the
 * currency's smallest unit for it. Present-and-zero is not paid: a register
 * that prints every column for every employee would otherwise make every
 * heading comparable.
 */
function comparableBase(
  components: Readonly<Record<string, number | null>>,
  against: Readonly<Record<string, number | null>>,
  categoryOf: (key: string) => Category,
  quantum: number,
): { total: number; keys: string[] } {
  let total = 0;
  const keys: string[] = [];
  for (const [key, value] of Object.entries(against)) {
    if (value === null || value === undefined) continue;
    if (Math.abs(value) < quantum) continue;
    if (categoryOf(key) !== "base_salary") continue;
    keys.push(key);
    const paid = components[key];
    if (paid === null || paid === undefined) continue;
    total += paid;
  }
  return { total, keys };
}

export interface PartPeriodOptions {
  /** The company's own answer first, the built-in vocabulary second. */
  categoryOf?: (key: string) => Category;
  /** `payroll-core` knows no currency, so the formatter is injected. */
  formatMoney?: (amount: number) => string;
  /**
   * Public holidays, as ISO dates. Empty by default and deliberately so: see
   * the note at the top of this module.
   */
  holidays?: readonly string[];
  /** The currency's smallest unit. Below it, there is nothing to report. */
  quantum?: number;
}

export interface PartPeriodFinding {
  /** The headings both periods pay, which is what `actual` totals. */
  comparedKeys: string[];
  employedDays: number;
  periodDays: number;
  share: number;
  reason: "hired" | "left";
  date: string;
  /** The adjacent full period's base pay. */
  fullPeriodBase: number;
  /** `fullPeriodBase x share`. */
  expected: number;
  /**
   * This period's base pay **through `comparedKeys`**, which is at most its
   * whole base pay and is the figure the rule tests. See the like-for-like
   * note at the top of this module.
   */
  actual: number;
  /** `actual - expected`. Positive by construction. */
  over: number;
  description: string;
}

export interface PartPeriodInput {
  period: PeriodWindow;
  components: Readonly<Record<string, number | null>>;
  hireDate?: string | null;
  terminationDate?: string | null;
  /**
   * The adjacent **full** period's components, whole: the period after a hire,
   * the period before a termination. The caller picks the period, because only
   * the caller knows which ones it has and which are themselves part periods.
   *
   * Components rather than a total, so this module computes both sides with
   * one `categoryOf` and decides for itself which headings are comparable. A
   * caller passing a number could not have restricted its own side, which is
   * the whole of the PO-0105 finding above.
   */
  fullPeriodComponents: Readonly<Record<string, number | null>>;
}

/**
 * The rule. `null` whenever there is nothing to say — which is every period of
 * both sample years.
 */
export function detectPartPeriodPay(
  input: PartPeriodInput,
  options: PartPeriodOptions = {},
): PartPeriodFinding | null {
  const quantum = options.quantum ?? 0.01;
  const categoryOf = options.categoryOf ?? classifyComponent;

  const coverage = workingDayShare(input.period, input, options.holidays);
  if (coverage === null) return null;
  // Employed for every working day of the period. The August 2026 joiners.
  if (coverage.share >= 1) return null;

  const full = basePayOf(input.fullPeriodComponents, categoryOf);
  if (full < quantum) return null;

  const { total: actual, keys: comparedKeys } = comparableBase(
    input.components,
    input.fullPeriodComponents,
    categoryOf,
    quantum,
  );
  // Paid less than a full period, which is what proration looks like. Half a
  // cent of rounding is not an overpayment.
  if (actual < full - quantum / 2) return null;

  const expected = round(full * coverage.share, quantum);
  const over = round(actual - expected, quantum);
  if (over < quantum) return null;

  const print = options.formatMoney ?? ((amount: number) => amount.toFixed(2));
  const when =
    coverage.reason === "hired"
      ? `Hired ${formatDayMonthYear(coverage.date)}`
      : `Left ${formatDayMonthYear(coverage.date)}`;

  return {
    comparedKeys,
    employedDays: coverage.employedDays,
    periodDays: coverage.periodDays,
    share: coverage.share,
    reason: coverage.reason,
    date: coverage.date,
    fullPeriodBase: full,
    expected,
    actual,
    over,
    description:
      `${when}, so this period covers ${coverage.employedDays} of its ${coverage.periodDays} ` +
      `working days — but base pay is ${print(actual)}, which is a full period's: ` +
      `${coverage.employedDays}/${coverage.periodDays} working days = ${print(expected)} ` +
      `expected; ${print(over)} over.`,
  };
}

/** To the currency's smallest unit, without the float noise. */
function round(value: number, quantum: number): number {
  const steps = 1 / quantum;
  return Math.round(value * steps) / steps;
}
