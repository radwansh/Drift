/**
 * **Reading a company's minimum group size, and applying it to a stored
 * comparison summary** (review PR 13).
 *
 * The decision and both merges live in `@saas/payroll-core`. This is the thin
 * layer between them and the two things only the app knows: what the company
 * stored in `companies.settings`, and who is asking.
 */

import {
  DEFAULT_MIN_GROUP_SIZE,
  mergeComparisonDepartments,
  normaliseMinGroupSize,
  type ComparisonDepartmentRow,
} from "@saas/payroll-core";
import { canReadPayDetail } from "@/lib/roles";

/**
 * The company's minimum, normalised.
 *
 * Shaped like `planOfSettings` in `lib/plans.ts`: `unknown` in, a usable value
 * out, no throwing. `companies.settings` is one jsonb column shared by five
 * features, so every reader of it is written to survive whatever is in there.
 */
export function minGroupSizeOfSettings(settings: unknown): number {
  if (settings === null || typeof settings !== "object") return DEFAULT_MIN_GROUP_SIZE;
  const value = (settings as Record<string, unknown>).minGroupSize;
  if (typeof value !== "number") return DEFAULT_MIN_GROUP_SIZE;
  return normaliseMinGroupSize(value);
}

function isComparisonDepartmentRow(value: unknown): value is ComparisonDepartmentRow {
  if (value === null || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.department === "string" && typeof row.headcountCurrent === "number";
}

/**
 * Merge the small departments in a stored comparison summary, for a reader
 * without pay-detail access.
 *
 * **It takes `unknown`, because that is what the column gives.**
 * `comparison_runs.result_summary` is a bare `jsonb` with no `$type<>`, so a
 * cast here would be the "alias and parse, never cast" rule broken in the one
 * place a wrong guess silently publishes a salary. Anything that does not look
 * like a department row is passed through untouched, which is the safe
 * direction: a summary this cannot read is one it also cannot have widened.
 *
 * **Applied on read, never at write.** The stored summary is what the admin who
 * ran the comparison computed, and it has to stay that — suppressing before the
 * insert would mean an admin's own table was permanently missing the rows their
 * role entitles them to, with no way back short of re-running.
 *
 * **Generic so it does not erase a type it was handed.** `comparisons.run`
 * passes the freshly computed `AggregatedSummary`, and the Dashboard reads its
 * fields; the three stored sites pass `unknown`, which is what the column
 * gives. Returning `unknown` for all four would have forced a cast at the one
 * call that had a real type — the wrong direction. The single cast is at the
 * return instead, where the shape is preserved by construction: the only key
 * replaced is `departmentBreakdown`, with rows of the shape that came in.
 */
export function suppressComparisonDepartments<T>(
  summary: T,
  role: string | null | undefined,
  minGroupSize: number,
): T {
  if (canReadPayDetail(role)) return summary;
  if (summary === null || typeof summary !== "object") return summary;

  const shaped = summary as Record<string, unknown>;
  const breakdown = shaped.departmentBreakdown;
  if (!Array.isArray(breakdown) || !breakdown.every(isComparisonDepartmentRow)) return summary;

  const { rows, merged } = mergeComparisonDepartments(breakdown, minGroupSize);
  // Nothing merged — return the value itself, not a copy of it. "Unchanged"
  // should be literally unchanged: the Dashboard holds this summary in state
  // and React compares it by reference.
  if (!merged) return summary;
  // See the note above: only `departmentBreakdown` changes, and its rows keep
  // the shape they arrived in.
  return { ...shaped, departmentBreakdown: rows } as T;
}
