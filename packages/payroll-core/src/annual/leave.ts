import type { Category } from "./types";
import { classifyComponentWithReason } from "./classify";

/**
 * **A reporting tag for paid leave, which is a second axis over the category**
 * (review PR 11.1).
 *
 * Paid leave is `base_salary`, and that is right: it is pay for time the
 * employee was employed, it belongs in the gross-to-net bridge, and it is
 * forecast like any other base component. But the Absences panel read only
 * `absence_deduction` and `absence_days`, so for both sample companies it said
 * "No absence columns are mapped" and invited a recategorisation **that would
 * have broken the bridge** — AUD 216,209.12 of annual leave and 56,143.54 of
 * personal leave, and USD 91,046.88 of PTO, were invisible on a payroll
 * product.
 *
 * So the tag never changes the category. It is orthogonal, the way `lifeEvent`
 * is orthogonal to `status` on a comparison.
 */
export type LeaveTag = "annual" | "personal" | "public_holiday" | "loading" | "other";

export const LEAVE_TAGS = ["annual", "personal", "public_holiday", "loading", "other"] as const;

export const LEAVE_TAG_LABELS: Record<LeaveTag, string> = {
  annual: "Annual leave and PTO",
  personal: "Personal and sick leave",
  public_holiday: "Public holidays",
  loading: "Leave loading",
  other: "Other leave",
};

/**
 * The review says the tag is "derived from the classifier rule", and for two
 * rules it is: `leave-taken` and `leave-loading` name leave outright. **The
 * rule is not enough on its own**, and that is worth knowing before trying to
 * build this on the rule alone:
 *
 * ```
 * Annual Leave          -> base_salary  [leave-taken]
 * Personal Leave        -> base_salary  [leave-taken]
 * Annual Leave Loading  -> other_earning[leave-loading]
 * Public Holiday Pay    -> base_salary  [salary-bare]   <- no leave rule
 * PTO Pay               -> base_salary  [salary-bare]   <- no leave rule
 * Holiday Pay           -> base_salary  [salary-bare]   <- no leave rule
 * ```
 *
 * `salary-bare` is the fallthrough every unrecognised earnings column lands on,
 * so a tag taken from the rule would miss the whole US holiday and PTO bill —
 * 91,046.88 of it in 2025 — while catching the Australian columns. The key is
 * what is read; the rule is used where it is decisive.
 */
const PATTERNS: readonly { tag: LeaveTag; re: RegExp }[] = [
  // First: "Annual Leave Loading" holds both words, and it is loading.
  { tag: "loading", re: /loading/ },
  { tag: "personal", re: /personal|sick|carer|compassionate|bereavement/ },
  // "Holiday Pay" on a US register is public holidays. A UK register means
  // annual leave by the same words, which is why the tag is a *reporting* tag
  // a company can be given control of later rather than a category.
  { tag: "public_holiday", re: /public holiday|holiday/ },
  { tag: "annual", re: /annual leave|\bpto\b|vacation|long service/ },
];

/**
 * Rules that are leave but are deliberately **not** tagged, because tagging
 * them would double-count a figure a reader already has elsewhere:
 *
 * - `termination-pay` — "Unused Annual Leave on Termination" is a payout of a
 *   balance, not leave taken in the year, and it is already reported as
 *   termination pay.
 * - `leave-excluded` — parental leave paid by a scheme, which is excluded from
 *   the bridge on purpose.
 */
const NOT_TAGGED = new Set(["termination-pay", "leave-excluded"]);

/**
 * The leave tag for a component key, or `null` where it is not leave.
 *
 * Pass the category when it is known: an `absence_deduction` is unpaid absence,
 * which is the panel's *second* block and not paid leave, so it is never
 * tagged.
 */
export function leaveTagOf(key: string, category?: Category): LeaveTag | null {
  if (category === "absence_deduction" || category === "absence_days") return null;

  const { rule } = classifyComponentWithReason(key);
  if (NOT_TAGGED.has(rule)) return null;

  const text = key.toLowerCase();
  for (const { tag, re } of PATTERNS) {
    if (re.test(text)) return tag;
  }

  // Any other leave the vocabulary itself recognised — "Long Service Leave" is
  // caught above, but a company heading the vocabulary knows and these
  // patterns do not should still be counted rather than dropped.
  if (rule === "leave-taken") return "other";
  if (rule === "leave-loading") return "loading";
  return null;
}

/**
 * Total paid leave in a `byKey` map, split by tag.
 *
 * One definition with three callers — the year, a department, and a single
 * period row — so a panel showing leave by period cannot drift from the KPI
 * above it. `AnnualPeriodRow.byKey` is the per-period input; the summary's
 * `categories.byKey` is the year's.
 */
export function leaveTotalsOf(
  byKey: Readonly<Record<string, { category: Category; total: number }>>,
): { total: number; byTag: Partial<Record<LeaveTag, number>> } {
  const byTag: Partial<Record<LeaveTag, number>> = {};
  let total = 0;
  for (const [key, entry] of Object.entries(byKey)) {
    const tag = leaveTagOf(key, entry.category);
    if (tag === null) continue;
    byTag[tag] = (byTag[tag] ?? 0) + entry.total;
    total += entry.total;
  }
  return { total, byTag };
}
