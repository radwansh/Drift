/**
 * **Small-group suppression** (review PR 13).
 *
 * A department with one person in it reports that person's pay to everybody who
 * can see a total. The Australian year has Management at an average headcount of
 * 1 and AUD 254,576.04 — that figure *is* the General Manager's pay — and the US
 * year has Executive at 1 and USD 303,185.84, the CEO's. Both reach the annual
 * dashboard's department table, its charts, and the workbook's Departments
 * sheet, and `annual.exportWorkbook` is a `memberProcedure`, so that spreadsheet
 * leaves the product in a viewer's hands.
 *
 * **Why this outlives the owner's answer about viewers.** On 5 December 2026 the
 * owner decided a viewer may see named individual pay, so `comparisons.getById`
 * stays open and the Dashboard keeps naming the largest mover. That answer was
 * about the comparison, which is an explicitly per-employee screen. This is a
 * different claim: a department table says "this department costs X", and for a
 * department of one that sentence is a salary stated as a company fact, in a
 * table whose whole purpose is that it contains no individuals. It travels into
 * board packs, and nothing on it warns the reader.
 *
 * **This module decides only *which* departments merge, never how.** Three
 * callers hold three different row shapes — the annual `DepartmentView`, the
 * comparison's `departmentBreakdown` and the workbook's sheet — and each merges
 * its own. One shared selector is what keeps them from drifting into three
 * answers to "is this group too small", which is how `assignSlot` came to exist.
 */

/**
 * The default minimum group size.
 *
 * Three, because two is enough to identify both members by elimination to
 * anybody who knows one of them, and a payroll reader generally knows one of
 * them. Configurable per company (`companies.settings.minGroupSize`) because
 * what counts as anonymous is a company's own judgement about its own staff.
 */
export const DEFAULT_MIN_GROUP_SIZE = 3;

/**
 * The lowest minimum a company may set. **1 is allowed and means "no
 * suppression"** — nothing has a headcount below 1 — which is the honest way to
 * express "we do not want this" rather than a separate boolean that could
 * disagree with the number beside it.
 */
export const MIN_GROUP_SIZE_FLOOR = 1;

/**
 * The highest. Not a safety limit: a minimum above the company's whole headcount
 * merges every department into one row, which is a legitimate choice and is
 * exactly what `belowMinimum` reports.
 */
export const MIN_GROUP_SIZE_CEILING = 100;

/** What the merged row is called, everywhere. */
export const SMALL_TEAMS_LABEL = "Other (small teams)";

export interface GroupSize {
  department: string;
  /**
   * The headcount the decision is made on. Pass **average headcount** on the
   * annual view and the **current period's** headcount on a comparison: the
   * question is how many people stand behind the figure being shown.
   */
  headcount: number;
}

export interface SmallGroupSelection {
  /**
   * The departments to merge, smallest first. Always either empty or at least
   * two long — see `selectSmallGroups`.
   */
  departments: string[];
  /** Their headcounts added together. */
  headcount: number;
  /**
   * **True when the merged group is itself still under the minimum**, because
   * the company has nothing left to merge it with. The group is published
   * anyway: see `selectSmallGroups`.
   */
  belowMinimum: boolean;
}

/**
 * Choose the departments to merge into "Other (small teams)".
 *
 * The rule, and each part of it is load-bearing:
 *
 * 1. A department whose headcount is **below** the minimum is small. At the
 *    minimum exactly it is not — a minimum of 3 says three people are enough.
 * 2. **The merged group must itself reach the minimum.** Merging only the small
 *    ones is not enough: the US year has Executive at 1 and nothing else below
 *    3, so a merge of the small ones alone would publish a one-person group
 *    under a label claiming it is several. So the next smallest department is
 *    added, and the next, until the group reaches the minimum — Executive and
 *    Operations, USD 666,064.44, which is the acceptance for this change.
 *    Australia needs no such step: Management (1) and Safety & Quality (2) make
 *    3 between them, so Finance & Admin stays its own row.
 * 3. **Never a group of one.** A single department relabelled is the same
 *    department, and a reader who can see the company total can still read the
 *    figure off it. Where the pool cannot reach two members — a company with one
 *    department — nothing is merged at all and the row stands, because with one
 *    department the row *is* the company total and no merge can hide it.
 * 4. **A group below the minimum is still published**, flagged, rather than
 *    dropped: a dropped row makes the table stop summing to the company total,
 *    and a table that does not add up is worse than a table that says "these
 *    three people are grouped because there are only three of them".
 *
 * Ties are broken by name so the answer is stable between calls — an unstable
 * selection would move a department in and out of the merged row between two
 * renders of the same page.
 */
export function selectSmallGroups(
  groups: GroupSize[],
  minGroupSize: number = DEFAULT_MIN_GROUP_SIZE,
): SmallGroupSelection | null {
  const min = normaliseMinGroupSize(minGroupSize);

  const sorted = [...groups].sort(
    (a, b) => a.headcount - b.headcount || a.department.localeCompare(b.department),
  );

  const pool = sorted.filter((g) => g.headcount < min);
  if (pool.length === 0) return null;

  const rest = sorted.filter((g) => g.headcount >= min);
  let total = pool.reduce((sum, g) => sum + g.headcount, 0);
  while (total < min && rest.length > 0) {
    const next = rest.shift();
    if (!next) break;
    pool.push(next);
    total += next.headcount;
  }

  // Rule 3. A pool of one can only be a company with a single department.
  if (pool.length < 2) return null;

  return {
    departments: pool.map((g) => g.department),
    headcount: round2(total),
    belowMinimum: total < min,
  };
}

/**
 * Clamp a stored minimum into the range this module will act on.
 *
 * A company's setting is validated where it is written, so a value outside the
 * range can only arrive from a direct SQL edit — and the right answer to one of
 * those is the nearest sensible minimum, not a crash on the dashboard or, worse,
 * a silent fall back to "no suppression".
 */
export function normaliseMinGroupSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MIN_GROUP_SIZE;
  return Math.min(MIN_GROUP_SIZE_CEILING, Math.max(MIN_GROUP_SIZE_FLOOR, Math.floor(value)));
}

/** Sums of two-decimal figures pick up float dust; headcounts are averages. */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
