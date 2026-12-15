/**
 * **Merging the small groups** (review PR 13), for the two row shapes the
 * product shows department figures in.
 *
 * `small-groups.ts` decides *which* departments merge; this decides what the
 * merged row says. They are separate files because the decision is shared and
 * the merge is not: a comparison row holds two periods' figures and a percentage
 * between them, where an annual row holds a year, a forecast and a headcount
 * flow, and nothing sensible is common to both but the name.
 *
 * **Neither function is called by the engine.** `computeSummary` and
 * `runComparison` build the real figures and know nothing about roles; the
 * routers apply this after reading them, which is also what keeps
 * `annual.getSummary`'s 30-second memo usable — one computation serves an admin
 * and a viewer, suppressed on the way out rather than cached twice.
 */

import type { DepartmentView } from "./summary";
import {
  SMALL_TEAMS_LABEL,
  selectSmallGroups,
  type SmallGroupSelection,
} from "./small-groups";

/** What a merge did, for a caller that wants to tell the reader. */
export interface SmallGroupMergeResult<T> {
  rows: T[];
  /** `null` when nothing merged, so a caller can skip its note entirely. */
  merged: (SmallGroupSelection & { label: string }) | null;
}

/**
 * Merge the annual dashboard's department rows.
 *
 * **Money and counts add; rates are recomputed; per-head figures are removed.**
 *
 * - Costs, leave, absences, hours, joiners and leavers are sums, because each is
 *   a total and totals add.
 * - `shareOfTotal` is a sum too: three shares of the same company total.
 * - `turnoverRate` is **recomputed** from the summed leavers over the summed
 *   employed headcount, never averaged — averaging two rates weights a
 *   one-person department equally with a twenty-person one, which is how
 *   Safety & Quality's arithmetically-correct 52% would have swamped the group.
 * - **`costPerHeadFullYear` and `costPerHeadYtd` are zeroed**, which the
 *   department table already renders as an em dash — its cell is written
 *   `costPerHeadFullYear !== 0 ? … : "—"`, because a department with no cost
 *   has no cost per head either. A cost per head over a group
 *   assembled precisely because its members are too small to name is the one
 *   number that would undo the merge: 254,576.04 over 1 is the General Manager's
 *   salary whatever the row is called.
 * - `avgFte` is dropped for the same reason — it is a per-person figure.
 *
 * The merged row is placed where its cost puts it, not pinned to the bottom: the
 * table is read as a ranking and a row parked outside the order reads as a
 * footnote rather than as part of the company.
 */
export function mergeDepartmentViews(
  departments: DepartmentView[],
  minGroupSize: number,
): SmallGroupMergeResult<DepartmentView> {
  const selection = selectSmallGroups(
    departments.map((d) => ({ department: d.department, headcount: d.avgHeadcount })),
    minGroupSize,
  );
  if (!selection) return { rows: departments, merged: null };

  const names = new Set(selection.departments);
  const members = departments.filter((d) => names.has(d.department));
  const kept = departments.filter((d) => !names.has(d.department));

  const sum = (pick: (d: DepartmentView) => number) =>
    round2(members.reduce((total, d) => total + pick(d), 0));

  /**
   * `null` means "no column mapped" on these, and must survive the merge as
   * `null`: a 0 would say the group worked no overtime, where the truth is that
   * nobody knows. A group where *some* members have the column mapped reports
   * the sum of those — partial, but a real figure, and the alternative is to
   * discard the hours a department did report.
   */
  const sumNullable = (pick: (d: DepartmentView) => number | null) => {
    const present = members.map(pick).filter((v): v is number => v !== null);
    return present.length === 0 ? null : round2(present.reduce((a, b) => a + b, 0));
  };

  const employed = sumNullable((d) => d.avgHeadcountEmployed);
  const leavers = sum((d) => d.leavers);

  const mergedRow: DepartmentView = {
    department: SMALL_TEAMS_LABEL,
    avgHeadcount: selection.headcount,
    actual: sum((d) => d.actual),
    fullYear: sum((d) => d.fullYear),
    shareOfTotal: members.every((d) => d.shareOfTotal === null)
      ? null
      : sum((d) => d.shareOfTotal ?? 0),
    // See the note above: a per-head figure would undo the merge.
    costPerHeadFullYear: 0,
    costPerHeadYtd: 0,
    joiners: sum((d) => d.joiners),
    leavers,
    turnoverRate: employed && employed > 0 ? round2((leavers / employed) * 100) : null,
    avgHeadcountEmployed: employed,
    smallGroup: true,
    leaveTotal: sum((d) => d.leaveTotal),
    personalLeaveTotal: sum((d) => d.personalLeaveTotal),
    overtimeHours: sumNullable((d) => d.overtimeHours),
    hoursWorked: sumNullable((d) => d.hoursWorked),
    avgFte: null,
    absencesDays: sum((d) => d.absencesDays),
    absencesAmount: sum((d) => d.absencesAmount),
  };

  const rows = [...kept, mergedRow].sort((a, b) => b.actual - a.actual);
  return { rows, merged: { ...selection, label: SMALL_TEAMS_LABEL } };
}

/** The comparison's department row, structurally — see `payroll-core/types.ts`. */
export interface ComparisonDepartmentRow {
  department: string;
  headcountCurrent: number;
  headcountPrevious: number;
  totalCurrent: number;
  totalPrevious: number;
  absoluteChange: number;
  percentageChange: number | null;
}

/**
 * Merge the comparison's department table.
 *
 * **The decision is made on the current period's headcount**, which is the
 * population behind the figure a reader is looking at. A department that had
 * four people last period and one now is a department of one now, and its
 * current total is that person's pay.
 *
 * `percentageChange` is **recomputed from the merged totals**, not averaged, and
 * is `null` where the previous total is zero — a department that did not exist
 * last period has no percentage, and `Infinity` rendered as a number is worse
 * than an em dash.
 */
export function mergeComparisonDepartments<T extends ComparisonDepartmentRow>(
  departments: T[],
  minGroupSize: number,
): SmallGroupMergeResult<ComparisonDepartmentRow> {
  const selection = selectSmallGroups(
    departments.map((d) => ({ department: d.department, headcount: d.headcountCurrent })),
    minGroupSize,
  );
  if (!selection) return { rows: departments, merged: null };

  const names = new Set(selection.departments);
  const members = departments.filter((d) => names.has(d.department));
  const kept = departments.filter((d) => !names.has(d.department));

  const sum = (pick: (d: T) => number) =>
    round2(members.reduce((total, d) => total + pick(d), 0));

  const totalCurrent = sum((d) => d.totalCurrent);
  const totalPrevious = sum((d) => d.totalPrevious);

  const mergedRow: ComparisonDepartmentRow = {
    department: SMALL_TEAMS_LABEL,
    headcountCurrent: sum((d) => d.headcountCurrent),
    headcountPrevious: sum((d) => d.headcountPrevious),
    totalCurrent,
    totalPrevious,
    absoluteChange: round2(totalCurrent - totalPrevious),
    percentageChange:
      totalPrevious === 0
        ? null
        : round2(((totalCurrent - totalPrevious) / totalPrevious) * 100),
  };

  const rows = [...kept, mergedRow].sort((a, b) => b.totalCurrent - a.totalCurrent);
  return { rows, merged: { ...selection, label: SMALL_TEAMS_LABEL } };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
