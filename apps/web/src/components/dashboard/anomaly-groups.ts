/**
 * The flag shape this module works over.
 *
 * Structural rather than `AnomalyResult` from `@saas/payroll-core`, because
 * the dashboard's own flag type has `exposure.counted` optional — a stored
 * `comparison_results` row written before review PR 9.3 has an exposure with
 * no `counted` on it. Treating a missing `counted` as `true` here would add
 * a base movement to a total; see `isCounted` below.
 */
export interface AnomalyLike {
  employeeId: string;
  employeeName: string;
  type: string;
  severity: "info" | "warning" | "critical";
  description: string;
  exposure?: { amount: number; basis: string; counted?: boolean } | null;
}

/**
 * **The anomaly panel, grouped** (review PR 12.3).
 *
 * The panel was a flat list, so the US year presented 345
 * `net_change_beyond_tolerance` warnings as 345 separate things to read. They
 * are one thing — a commission cycle — and the panel should say so once and
 * then let somebody open it.
 *
 * Grouping is by **type**, not by severity: a reader asks "what kind of problem
 * is this?" and then "how big?". Severity orders the groups.
 */

export type ReviewStatus = "open" | "reviewed" | "accepted";

export interface AnomalyReviewRow {
  employeeExternalId: string;
  flagType: string;
  status: string;
  note: string | null;
}

export interface ReviewedAnomaly extends AnomalyLike {
  /** `open` where nothing has been recorded — the default, not a stored row. */
  review: ReviewStatus;
  note: string | null;
}

export interface AnomalyGroup {
  type: string;
  /** The worst severity in the group, which is how the groups are ordered. */
  severity: "info" | "warning" | "critical";
  count: number;
  /** How many nobody has dealt with yet. */
  openCount: number;
  /**
   * **Money at stake across the group**, counting only `counted` exposures.
   *
   * A `base_rate_change` carries "the change in base", which is the size of a
   * step and not an amount anybody owes — review PR 9.3 marks those
   * `counted: false` precisely so a total cannot absorb them. Summing them here
   * would reintroduce that bug one level up.
   */
  exposure: number;
  /** Open exposure only: what the 9.3 tile counts. */
  openExposure: number;
  /** Whether the group has an amount anybody could owe at all. */
  hasCountedExposure: boolean;
  /** Criticals open by default; everything else starts collapsed. */
  defaultOpen: boolean;
  items: ReviewedAnomaly[];
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, warning: 1, info: 2 };

/**
 * **A missing `counted` is not counted.**
 *
 * Review PR 9.3 added the flag; a `comparison_results` row written before it
 * carries an exposure with no `counted` at all. Defaulting that to `true`
 * would quietly put a base movement — the size of a step, not money anybody
 * owes — into an approval total, which is the bug 9.3 exists to prevent. The
 * live pipeline always sets it, so the only rows this affects are old ones, and
 * for those "do not add it up" is the safe answer.
 */
function isCounted(
  exposure: AnomalyLike["exposure"],
): exposure is { amount: number; basis: string; counted: true } {
  return exposure?.counted === true;
}

function isStatus(value: string): value is ReviewStatus {
  return value === "open" || value === "reviewed" || value === "accepted";
}

/**
 * Attach each flag's recorded judgement.
 *
 * Matched on (employee, type) — the natural key minus the pair, which the
 * caller has already narrowed to. A flag with no row is `open`: the absence of
 * a review is the same fact as an open one, and writing a row per flag on every
 * run would be a table of nothing.
 */
export function withReviews(
  anomalies: readonly AnomalyLike[],
  reviews: readonly AnomalyReviewRow[],
): ReviewedAnomaly[] {
  const byKey = new Map<string, AnomalyReviewRow>();
  for (const review of reviews) {
    byKey.set(`${review.employeeExternalId}\u0000${review.flagType}`, review);
  }

  return anomalies.map((anomaly) => {
    const found = byKey.get(`${anomaly.employeeId}\u0000${anomaly.type}`);
    const status = found && isStatus(found.status) ? found.status : "open";
    return { ...anomaly, review: status, note: found?.note ?? null };
  });
}

export interface AnomalyFilters {
  severity?: readonly string[];
  type?: readonly string[];
  department?: readonly string[];
  /** Only the flags nobody has dealt with. */
  unreviewedOnly?: boolean;
}

/**
 * Filtering is applied to the items, and the groups are built from what is
 * left — so a group's count is the count of what the reader can see, never a
 * total that disagrees with the rows under it.
 *
 * `department` needs a lookup because an `AnomalyResult` carries the employee
 * id and not their department; the caller supplies it from the comparison rows
 * it already holds.
 */
export function groupAnomalies(
  anomalies: readonly ReviewedAnomaly[],
  filters: AnomalyFilters = {},
  departmentOf: (employeeId: string) => string | null = () => null,
): AnomalyGroup[] {
  const visible = anomalies.filter((a) => {
    if (filters.severity?.length && !filters.severity.includes(a.severity)) return false;
    if (filters.type?.length && !filters.type.includes(a.type)) return false;
    if (filters.unreviewedOnly && a.review !== "open") return false;
    if (filters.department?.length) {
      const department = departmentOf(a.employeeId);
      if (department === null || !filters.department.includes(department)) return false;
    }
    return true;
  });

  const byType = new Map<string, ReviewedAnomaly[]>();
  for (const anomaly of visible) {
    const held = byType.get(anomaly.type) ?? [];
    held.push(anomaly);
    byType.set(anomaly.type, held);
  }

  const groups: AnomalyGroup[] = [];
  for (const [type, items] of byType) {
    let severity: "info" | "warning" | "critical" = "info";
    let exposure = 0;
    let openExposure = 0;
    let openCount = 0;
    let hasCountedExposure = false;

    for (const item of items) {
      if (SEVERITY_RANK[item.severity]! < SEVERITY_RANK[severity]!) severity = item.severity;
      if (item.review === "open") openCount += 1;
      if (isCounted(item.exposure)) {
        hasCountedExposure = true;
        exposure += item.exposure.amount;
        if (item.review === "open") openExposure += item.exposure.amount;
      }
    }

    groups.push({
      type,
      severity,
      count: items.length,
      openCount,
      exposure,
      openExposure,
      hasCountedExposure,
      // Criticals open by default. A warning group of 339 commission notes
      // expanded on arrival is the flat list again.
      defaultOpen: severity === "critical",
      // Worst first inside a group, then the largest amount, then by name so
      // the order does not shuffle between renders.
      items: [...items].sort(
        (a, b) =>
          SEVERITY_RANK[a.severity]! - SEVERITY_RANK[b.severity]! ||
          (b.exposure?.amount ?? 0) - (a.exposure?.amount ?? 0) ||
          a.employeeName.localeCompare(b.employeeName),
      ),
    });
  }

  return groups.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity]! - SEVERITY_RANK[b.severity]! ||
      b.openExposure - a.openExposure ||
      b.count - a.count ||
      a.type.localeCompare(b.type),
  );
}

/**
 * **What the 9.3 tile counts: open exposure only** (review PR 12.3).
 *
 * The tile summed every finding's exposure, so marking one reviewed changed
 * nothing on it and the figure only ever grew. Counting the open ones makes it
 * the thing a payroll manager actually wants — what is still outstanding.
 */
export function openExposureTotal(anomalies: readonly ReviewedAnomaly[]): number {
  return anomalies.reduce(
    (total, a) =>
      a.review === "open" && isCounted(a.exposure) ? total + a.exposure.amount : total,
    0,
  );
}
