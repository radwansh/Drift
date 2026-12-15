import { describe, it, expect } from "vitest";
import { suppressComparisonDepartments, minGroupSizeOfSettings } from "@/server/small-group-visibility";
import { DEFAULT_MIN_GROUP_SIZE } from "@saas/payroll-core";

/**
 * **Review PR 13 on the comparison's department table.**
 *
 * CLAUDE.md records a viewer's access to the comparison's per-employee rows as
 * a product decision — the owner answered that question on 5 December 2026 and
 * the answer was yes. This is a different claim: the department table says
 * "this department costs X" in a table whose premise is that it contains no
 * individuals, and for a department of one that sentence is a salary. Only
 * `departmentBreakdown` is touched.
 */

const SUMMARY = {
  totalEmployees: 50,
  departmentBreakdown: [
    {
      department: "Management",
      headcountCurrent: 1,
      headcountPrevious: 1,
      totalCurrent: 21214.67,
      totalPrevious: 21214.67,
      absoluteChange: 0,
      percentageChange: 0,
    },
    {
      department: "Safety & Quality",
      headcountCurrent: 2,
      headcountPrevious: 2,
      totalCurrent: 21535.03,
      totalPrevious: 20000,
      absoluteChange: 1535.03,
      percentageChange: 7.68,
    },
    {
      department: "Site Operations",
      headcountCurrent: 25,
      headcountPrevious: 25,
      totalCurrent: 228979.54,
      totalPrevious: 220000,
      absoluteChange: 8979.54,
      percentageChange: 4.08,
    },
  ],
};

describe("suppressComparisonDepartments", () => {
  it("leaves an admin and a manager untouched", () => {
    for (const role of ["admin", "manager"]) {
      const out = suppressComparisonDepartments(SUMMARY, role, 3) as typeof SUMMARY;
      expect(out).toBe(SUMMARY);
      expect(out.departmentBreakdown.map((d) => d.department)).toContain("Management");
    }
  });

  it("merges the small departments for a viewer", () => {
    const out = suppressComparisonDepartments(SUMMARY, "viewer", 3) as typeof SUMMARY;
    const names = out.departmentBreakdown.map((d) => d.department);

    expect(names).not.toContain("Management");
    expect(names).not.toContain("Safety & Quality");
    expect(names).toContain("Site Operations");

    const merged = out.departmentBreakdown.find((d) => d.department === "Other (small teams)");
    expect(merged?.headcountCurrent).toBe(3);
    expect(merged?.totalCurrent).toBeCloseTo(42749.7, 2);
    expect(merged?.totalPrevious).toBeCloseTo(41214.67, 2);
    expect(merged?.absoluteChange).toBeCloseTo(1535.03, 2);
    // Recomputed from the merged totals, never averaged from the two rows'
    // percentages — 0% and 7.68% average to 3.84%, which is the movement of
    // neither group nor of the whole.
    expect(merged?.percentageChange).toBeCloseTo(3.72, 2);

    // Nothing else on the summary moved.
    expect(out.totalEmployees).toBe(50);
  });

  it("decides on the current period's headcount", () => {
    // A department that had four people last period and one now is a department
    // of one now, and its current total is that person's pay.
    const shrunk = {
      departmentBreakdown: [
        { ...SUMMARY.departmentBreakdown[0]!, department: "Depot", headcountCurrent: 1, headcountPrevious: 4 },
        SUMMARY.departmentBreakdown[2]!,
      ],
    };
    const out = suppressComparisonDepartments(shrunk, "viewer", 3) as typeof shrunk;
    expect(out.departmentBreakdown.map((d) => d.department)).not.toContain("Depot");
  });

  it("gives a null percentage where the previous total is zero", () => {
    const fresh = {
      departmentBreakdown: [
        {
          department: "New Team",
          headcountCurrent: 1,
          headcountPrevious: 0,
          totalCurrent: 5000,
          totalPrevious: 0,
          absoluteChange: 5000,
          percentageChange: null,
        },
        { ...SUMMARY.departmentBreakdown[2]!, totalPrevious: 0, percentageChange: null },
      ],
    };
    const out = suppressComparisonDepartments(fresh, "viewer", 3) as typeof fresh;
    const merged = out.departmentBreakdown.find((d) => d.department === "Other (small teams)");
    // `Infinity` rendered as a number is worse than an em dash.
    expect(merged?.percentageChange).toBeNull();
  });

  it("passes through anything that does not look like a department table", () => {
    // `comparison_runs.result_summary` is a bare jsonb with no `$type<>`, so a
    // cast would be "alias and parse, never cast" broken in the one place a
    // wrong guess silently publishes a salary.
    expect(suppressComparisonDepartments(null, "viewer", 3)).toBeNull();
    expect(suppressComparisonDepartments("not an object", "viewer", 3)).toBe("not an object");
    expect(suppressComparisonDepartments({ totalEmployees: 3 }, "viewer", 3)).toEqual({
      totalEmployees: 3,
    });
    const wrongShape = { departmentBreakdown: [{ department: "X" }] };
    expect(suppressComparisonDepartments(wrongShape, "viewer", 3)).toBe(wrongShape);
  });

  it("treats an unknown or missing role as having no pay-detail access", () => {
    // The closed direction. `canReadPayDetail` answers false for null, so a
    // caller that forgot to pass a role suppresses rather than publishes.
    for (const role of [null, undefined, "", "auditor"]) {
      const out = suppressComparisonDepartments(SUMMARY, role, 3) as typeof SUMMARY;
      expect(out.departmentBreakdown.map((d) => d.department)).toContain("Other (small teams)");
    }
  });

  it("does nothing at a minimum of 1", () => {
    const out = suppressComparisonDepartments(SUMMARY, "viewer", 1) as typeof SUMMARY;
    expect(out).toBe(SUMMARY);
  });
});

describe("minGroupSizeOfSettings", () => {
  it("defaults, parses and clamps", () => {
    expect(minGroupSizeOfSettings(null)).toBe(DEFAULT_MIN_GROUP_SIZE);
    expect(minGroupSizeOfSettings({})).toBe(DEFAULT_MIN_GROUP_SIZE);
    expect(minGroupSizeOfSettings({ minGroupSize: 5 })).toBe(5);
    expect(minGroupSizeOfSettings({ minGroupSize: 0 })).toBe(1);
    expect(minGroupSizeOfSettings({ minGroupSize: 500 })).toBe(100);
    // A string is not a number: the column is shared by five features and every
    // reader of it is written to survive whatever is in there.
    expect(minGroupSizeOfSettings({ minGroupSize: "5" })).toBe(DEFAULT_MIN_GROUP_SIZE);
    expect(minGroupSizeOfSettings("nonsense")).toBe(DEFAULT_MIN_GROUP_SIZE);
  });
});
