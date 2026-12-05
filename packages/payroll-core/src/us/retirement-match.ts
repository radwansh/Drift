import { classifyComponent } from "../annual/classify";
import type { Category } from "../annual/types";

/**
 * **The employer match stopped while the employee kept deferring** (review PR
 * 5.4, U3).
 *
 * PO-0104 defers 118.27 to the 401(k) in five periods, 19 Apr to 27 Jun 2026,
 * and the employer match is 0.00 after months of a match. Nothing looked at it:
 * the detector's `employer_contribution_missing` pairs **social security**
 * only, which is a different rule for a different thing (a column that was
 * never mapped, rather than a figure that went to zero).
 *
 * ## Pairing, and why it is the category rather than the rule
 *
 * The review asks for the pairing to be made on the classifier's rule name —
 * `us-401k-deferral` and `us-401k-match` — "because `other_deduction` and
 * `other_employer_cost` are catch-alls; even after 8.2's
 * `retirement_employee`/`retirement_employer`, a rule is more precise". It
 * then asks, as item 2, for a nullable column on `component_categories` so a
 * **saved** answer can carry the rule too, since an answer given in the wizard
 * carries only a category.
 *
 * Both of those are one problem, and the categories migration `0013` added are
 * the answer to it. `retirement_employee` and `retirement_employer` exist for
 * exactly this pair and nothing else reaches them: in `classify.ts` the only
 * producer of each is `us-401k-deferral` and `us-401k-match` respectively. So
 * the category is as precise as the rule *and* it is what a saved answer
 * already carries — which makes item 2's column unnecessary rather than
 * deferred. A nullable `rule` column with no reader would be dead schema, and
 * a rule stored for a column the admin placed by hand would be a rule nobody
 * chose: the wizard offers categories, and `retirement_employee` is the
 * answer "this is the employee's retirement deduction".
 *
 * The catch-all worry the review names is real and this does not reintroduce
 * it: a column left on `other_deduction` is **not** paired, by either reading.
 *
 * ## No Australian version, and nothing to turn off
 *
 * The review is explicit: do not build an AU version of this pairing. Since 1
 * January 2020 salary-sacrificed super cannot reduce the employer's Super
 * Guarantee, and under Payday Super the sacrificed amount is inside qualifying
 * earnings (`docs/AU_PAYROLL_SPEC.md` section 2), so "the employee contributed
 * and the employer did not" is not a finding there — it is the law working.
 *
 * Nothing has to be gated for that, which is the same self-gating argument
 * `exempt-overtime.ts` makes. `Salary Sacrifice (Superannuation)` classifies
 * `other_deduction` by `au-salary-sacrifice-super`, and the compulsory SG
 * classifies `social_security_employer`; neither is a retirement category, so
 * an Australian register pairs nothing. The one Australian figure that *is*
 * `retirement_employer` is super **above** the guarantee, and an employer who
 * stops paying extra super while the employee keeps sacrificing is a finding
 * worth having.
 */

export interface RetirementSides {
  /** The employee's own deferral, summed across every such column. */
  deferral: number;
  deferralKeys: string[];
  /** The employer's contribution to the same plan. */
  match: number;
  matchKeys: string[];
}

/**
 * Which columns are the two sides of a retirement plan, and what they total.
 *
 * Absolute, like every other rule here: some exports write a deduction
 * negative and some positive, and "did the employer contribute" is about the
 * magnitude. A column with a blank cell contributes nothing and does not make
 * the side present — `matchKeys` records the columns that are *there*, which is
 * what tells a figure of 0.00 from a column that has gone.
 */
export function retirementSidesOf(
  components: Readonly<Record<string, number | null>>,
  categoryOf: (key: string) => Category = classifyComponent,
): RetirementSides {
  const sides: RetirementSides = { deferral: 0, deferralKeys: [], match: 0, matchKeys: [] };
  for (const [key, value] of Object.entries(components)) {
    const category = categoryOf(key);
    if (category === "retirement_employee") {
      sides.deferralKeys.push(key);
      if (value !== null && value !== undefined) sides.deferral += Math.abs(value);
    } else if (category === "retirement_employer") {
      sides.matchKeys.push(key);
      if (value !== null && value !== undefined) sides.match += Math.abs(value);
    }
  }
  return sides;
}

export interface RetirementMatchOptions {
  /** The company's own answer first, the built-in vocabulary second. */
  categoryOf?: (key: string) => Category;
  /** `payroll-core` knows no currency, so the formatter is injected. */
  formatMoney?: (amount: number) => string;
  /**
   * The currency's smallest unit. A match of half a cent is rounding, not a
   * contribution, and a deferral of half a cent is not a deferral.
   */
  quantum?: number;
}

export interface MatchStoppedFinding {
  /** What the employee deferred in the current period. */
  deferral: number;
  /** What the employer contributed in it — 0.00, or the column has gone. */
  match: number;
  /** What the employer contributed in the previous one. */
  previousMatch: number;
  /** True when no employer-retirement column is on the current register. */
  columnGone: boolean;
  description: string;
}

function money(options: RetirementMatchOptions): (amount: number) => string {
  return options.formatMoney ?? ((amount: number) => amount.toFixed(2));
}

/**
 * **The comparison rule**: the match was there last period and is gone now,
 * while the deferral continues.
 *
 * A warning rather than a critical: the plan may have a last-period true-up, a
 * cap the employee has reached, or an eligibility rule the register cannot
 * show. What makes it worth saying is the *pair* — a deferral with no match
 * beside it, in a company that was matching a fortnight ago.
 *
 * It needs both periods, so it cannot be the Employee File's rule; see
 * `detectMatchGaps` for the series version.
 */
export function detectMatchStopped(
  current: Readonly<Record<string, number | null>>,
  previous: Readonly<Record<string, number | null>>,
  options: RetirementMatchOptions = {},
): MatchStoppedFinding | null {
  const categoryOf = options.categoryOf ?? classifyComponent;
  const quantum = options.quantum ?? 0.01;
  const now = retirementSidesOf(current, categoryOf);
  const before = retirementSidesOf(previous, categoryOf);

  if (now.deferral < quantum) return null;
  if (before.match < quantum) return null;
  if (now.match >= quantum) return null;

  const print = money(options);
  const columnGone = now.matchKeys.length === 0;
  const gone = columnGone
    ? " The employer column is no longer on the register."
    : "";

  return {
    deferral: now.deferral,
    match: now.match,
    previousMatch: before.match,
    columnGone,
    description:
      `The employee is still deferring ${print(now.deferral)} to a retirement plan, but the ` +
      `employer contribution has gone from ${print(before.match)} to ${print(now.match)}.` +
      `${gone} Check the plan's match formula and the pay item.`,
  };
}

/** One period of the series the Employee File reads. */
export interface RetirementPeriod {
  deferral: number;
  match: number;
}

export interface MatchGapFinding {
  /** The position in the series that was handed in. */
  index: number;
  deferral: number;
  description: string;
}

/**
 * **The Employee File rule**: every period where the employee deferred and the
 * employer did not, in a spell where other periods had both.
 *
 * The "where other periods had both" condition is the whole reason this is a
 * series function rather than a per-period one, and it is what keeps the rule
 * off a company that has simply never matched — which is most of them, and
 * none of their business. A no-match company produces nothing; a matching
 * company's five-period gap produces five warnings, one per period, because
 * each is a period whose contribution is missing.
 *
 * `periods` is the **current spell's** paid periods, in order. Nothing is
 * compared across a spell boundary: a recycled id is two people, and the
 * previous holder's match says nothing about this one's.
 */
export function detectMatchGaps(
  periods: readonly RetirementPeriod[],
  options: RetirementMatchOptions = {},
): MatchGapFinding[] {
  const quantum = options.quantum ?? 0.01;
  const matched = periods.some((p) => p.deferral >= quantum && p.match >= quantum);
  if (!matched) return [];

  const print = money(options);
  const findings: MatchGapFinding[] = [];
  for (const [index, period] of periods.entries()) {
    if (period.deferral < quantum || period.match >= quantum) continue;
    findings.push({
      index,
      deferral: period.deferral,
      description:
        `The employee deferred ${print(period.deferral)} to a retirement plan in this period with ` +
        "no employer contribution beside it, in a range where other periods have both.",
    });
  }
  return findings;
}
