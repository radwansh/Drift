import { classifyComponent, classifyComponentWithReason } from "./annual/classify";
import { EMPLOYER_COST_CATEGORIES, isQuantityCategory, type Category } from "./annual/types";
import { formatDateRange, formatDayMonthYear } from "./date-text";

/**
 * **Paid after the termination date** — one rule, three readers (review PR 5.2).
 *
 * US PO-0218's termination date is 12 June 2026 and sits on every row he has.
 * He was then paid for worked time in the two periods after it: 80 hours and
 * USD 2,358.98 for 14–27 June, 72 hours and USD 2,503.17 for 28 June to 11
 * July. USD 4,862.15 of gross, USD 3,674.47 of net, and nothing in the product
 * said a word — not the upload check, not the comparison, not his Employee
 * File. It is either money to recover from a former employee or a termination
 * date entered wrongly, and both need somebody to look.
 *
 * The rule lives here, once, because the three places that have to raise it see
 * different shapes of the same row: the upload check has parsed cells before
 * anything is written, the comparison has a pair, and the Employee File has a
 * slot. A copy in each would be three chances to disagree about the same
 * employee — which is exactly the defect PR 6.1 fixed for "employed".
 *
 * **What it is not.** A termination date *inside* the period is not this: it
 * marks the final pay, and the comparison describes it as a life event (PR
 * 6.4). The window test is `terminationDate < period.start`, so the final pay
 * never raises it however large the payout on it.
 */

/** What the rule needs from a row, and nothing more, so a test can pass a literal. */
export interface TerminationPayRow {
  /** The register's own gross for this period. Zero means nothing was paid. */
  grossSalary: number;
  /** `employee_snapshots.termination_date`. Absent or null means no date. */
  terminationDate?: string | null;
  /** Component totals as the register names them. Null and absent are the same. */
  components: Readonly<Record<string, number | null | undefined>>;
}

export interface TerminationPayOptions {
  /**
   * How to print an amount. Injected, because `payroll-core` has no currency:
   * `apps/web` passes the same `formatMoney` the cards use, so the flag reads
   * "USD 2,358.98" rather than "2358.98". The default is the two-decimal
   * grouping `life-events.ts` already uses for a flag.
   *
   * This is the hook PR 7.2 extends to the rest of the detector's messages.
   */
  formatMoney?: (amount: number) => string;
  /**
   * The company's own category for a heading (review PR 9.3), used for one
   * thing only: summing the **employer cost** on the row, so the finding can
   * say what the payment cost the employer rather than only what it paid the
   * person. The rule itself stays on `classifyComponentWithReason`, because it
   * turns on which *rule* matched ("is this pay for time worked?") and a
   * company override names a category, not a rule.
   */
  categoryOf?: (key: string) => Category;
}

export interface TerminationPayFinding {
  /**
   * `critical` when the payment includes time worked, `warning` when every
   * component on it is one a later run can legitimately carry.
   */
  severity: "critical" | "warning";
  /** The date on the row, echoed so a caller can name it without re-reading. */
  terminationDate: string;
  /** The register's gross for the period. */
  gross: number;
  /** Non-zero components that are payment for time worked. */
  workedTimeKeys: string[];
  /** Non-zero components a later run can legitimately carry. */
  payoutKeys: string[];
  /** Hours worked on the register, when a quantity column carried them. */
  regularHours: number | null;
  /**
   * **Employer cost on the same row** (review PR 9.3): social security, payroll
   * tax, the match, the premium. Zero where the register maps none.
   *
   * Gross plus this is the review's basis for what a payment after a
   * termination date puts at stake — the person was paid, and the employer paid
   * on top of it.
   */
  employerCost: number;
  /** The sentence, with every figure formatted. */
  description: string;
}

/**
 * Classifier rules whose money is **payment for time worked**.
 *
 * Named by rule rather than by category because `base_salary` is both: the
 * `salary-bare` rule claims `PTO Pay` and `Holiday Pay` as well as a bare
 * `Salary` column, and the review puts a leave payout on the warning side. So
 * `salary-bare` is deliberately absent, and a bare `Salary` line paid after a
 * termination date raises the warning with its amount in the sentence rather
 * than a critical. The register's own hours column is the other half of this
 * test and catches the case that matters: somebody clocked time.
 */
export const WORKED_TIME_RULES: ReadonlySet<string> = new Set([
  "us-regular-earnings",
  "au-ordinary-earnings",
  "base",
  "us-shift-differential",
  "overtime",
  "us-overtime",
]);

/**
 * An hours column that counts time **worked** rather than time absent.
 *
 * Only ever asked of a component the classifier has already called a
 * quantity. Asking it of the key alone reads Xero's `Ordinary Hours` — which
 * is a **money** column on an Australian register (`CLAUDE.md`,
 * "`componentBreakdown` is money; `quantityBreakdown` is not") — as 6,000
 * hours. The classifier knows which it is; the key only has to separate
 * worked hours from absence, and overtime, whose money is worked time in its
 * own right.
 */
function isWorkedHoursKey(key: string): boolean {
  const text = key.toLowerCase();
  if (!/\bh(?:ou)?rs?\b/.test(text)) return false;
  return !/overtime|absence|leave|sick|annual|holiday|pto|vacation|unpaid/.test(text);
}

/** "80", "76.5" — never "80.00", because hours are not money. */
function formatHours(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function defaultMoney(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * The finding for one row in one period, or `null` when the rule does not fire.
 *
 * Three conditions, all of them on the row itself: a termination date, a period
 * that **starts after** it, and a gross that is not zero. A row with no gross
 * is somebody who appears on the register without being paid, which is a
 * reporting artefact and not a payment.
 */
export function detectPaidAfterTermination(
  row: TerminationPayRow,
  period: { start: string; end: string },
  options: TerminationPayOptions = {},
): TerminationPayFinding | null {
  const terminationDate = row.terminationDate ?? null;
  if (terminationDate === null) return null;
  if (row.grossSalary === 0) return null;
  if (!(terminationDate < period.start)) return null;

  const money = options.formatMoney ?? defaultMoney;

  const categoryOf = options.categoryOf ?? classifyComponent;

  const workedTimeKeys: string[] = [];
  const payoutKeys: string[] = [];
  let regularHours: number | null = null;
  let employerCost = 0;

  for (const [key, raw] of Object.entries(row.components)) {
    const value = raw ?? 0;
    if (value === 0) continue;

    const { rule, category } = classifyComponentWithReason(key);

    // A quantity is not money and never joins either money list: an hours
    // column counted as a payout would read as an amount in the sentence.
    if (isQuantityCategory(category)) {
      // `hours_worked` says so by construction (review PR 11.2); a pre-0016
      // register has the same hours under `other_quantity`, where the key is
      // all there is to go on.
      if (category === "hours_worked" || (category === "other_quantity" && isWorkedHoursKey(key))) {
        regularHours = (regularHours ?? 0) + value;
      }
      continue;
    }
    if (category === "ignore") continue;

    // Absolute per key, as `buildCategoryTotals` does, so a register that
    // writes employer super negative still reports a cost.
    if (EMPLOYER_COST_CATEGORIES.includes(categoryOf(key))) employerCost += Math.abs(value);

    if (WORKED_TIME_RULES.has(rule)) workedTimeKeys.push(key);
    else payoutKeys.push(key);
  }

  const worked = workedTimeKeys.length > 0 || (regularHours ?? 0) > 0;
  const window = formatDateRange(period.start, period.end);
  const date = formatDayMonthYear(terminationDate) ?? terminationDate;

  // "Paid USD 2,358.98 (80 regular hours) for 14-27 Jun 2026, after the
  // termination date of 12 Jun 2026."
  const detail =
    regularHours !== null && regularHours > 0
      ? ` (${formatHours(regularHours)} regular hours)`
      : workedTimeKeys.length > 0
        ? ` (${listText(workedTimeKeys)})`
        : "";

  let description = `Paid ${money(row.grossSalary)}${detail} for ${window}, after the termination date of ${date}.`;

  if (!worked) {
    description +=
      ` Every component on it is one a later run can legitimately carry` +
      `${payoutKeys.length > 0 ? ` (${listText(payoutKeys)})` : ""}, so this may be a final ` +
      `payout rather than an overpayment.`;
  }

  return {
    severity: worked ? "critical" : "warning",
    terminationDate,
    gross: row.grossSalary,
    workedTimeKeys,
    payoutKeys,
    regularHours,
    employerCost,
    description,
  };
}
