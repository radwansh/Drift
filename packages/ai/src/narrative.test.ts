import { describe, it, expect } from "vitest";
import { generateNarrative } from "./narrative";
import type { AggregatedSummary } from "@saas/payroll-core";

function makeSummary(overrides: Partial<AggregatedSummary> = {}): AggregatedSummary {
  return {
    totalPayrollVariance: { absolute: 15000, percentage: 5.2 },
    totalNet: { previous: 288_461.54, current: 303_461.54, absolute: 15000, percentage: 5.2 },
    totalGross: { previous: 360_576.92, current: 379_326.92, absolute: 18_750, percentage: 5.2 },
    /**
     * Review PR 9.2. The pay run's cost is gross plus every employer cost, and
     * it is the Dashboard's headline — so a narrative fixture that left it at
     * zero would describe a company whose payroll costs it only what it pays
     * out. 20% of gross, which is an ordinary employer burden.
     */
    totalEmployerCosts: {
      previous: 72_115.38,
      current: 75_865.38,
      absolute: 3750,
      percentage: 5.2,
    },
    totalEmploymentCost: {
      previous: 432_692.3,
      current: 455_192.3,
      absolute: 22_500,
      percentage: 5.2,
    },
    increasesTotal: 18_000,
    decreasesTotal: -3000,
    /**
     * Review PR 9.1. The lines sum to `totalEmploymentCost.absolute`, which is
     * the bridge's one hard property, so a fixture has to honour it too: a
     * narrative told the cost rose 22,500 by a decomposition adding to
     * something else would be testing against a register that cannot exist.
     */
    drivers: {
      basis: "tec" as const,
      start: 432_692.3,
      end: 455_192.3,
      change: 22_500,
      lines: [
        {
          id: "base" as const,
          label: "Base pay",
          amount: 19_500,
          keys: [{ key: "gross_salary", amount: 19_500 }],
        },
        {
          id: "bonus_commission" as const,
          label: "Bonus and commission",
          amount: 3000,
          keys: [{ key: "bonus", amount: 3000 }],
        },
      ],
    },
    incompleteTotals: { grossMissing: 0, netMissing: 0 },
    employeesAffected: { total: 100, increased: 30, decreased: 10, unchanged: 60 },
    newEmployees: 3,
    departedEmployees: 2,
    /**
     * Null, not 0: this fixture maps no hire or termination dates, and the
     * by-date counts mean "no row in either register carried the date". A 0
     * would be a claim that nobody joined or left, which is the mistake the
     * nullable type exists to prevent.
     */
    joinedByDate: null,
    leftByDate: null,
    lifeEvents: { leaving: 0, firstFullPeriod: 0, idReused: 0 },
    largestIncrease: { employeeName: "Alice Smith", department: "Engineering", amount: 2500 },
    largestDecrease: { employeeName: "Bob Jones", department: "Sales", amount: -1800 },
    averageChange: { absolute: 150, percentage: 2.1 },
    distribution: [
      { label: "increased >10%", count: 5, color: "#16a34a" },
      { label: "increased 1-10%", count: 25, color: "#22c55e" },
      { label: "unchanged", count: 60, color: "#6b7280" },
      { label: "decreased 1-10%", count: 8, color: "#f97316" },
      { label: "decreased >10%", count: 2, color: "#ef4444" },
    ],
    componentBreakdown: [
      { component: "gross_salary", totalChange: 12000, employeeCount: 40, category: "base_salary" },
      { component: "bonus", totalChange: 3000, employeeCount: 15, category: "bonus_commission" },
    ],
    quantityBreakdown: [],
    companyNotes: [],
    departmentBreakdown: [
      {
        department: "Engineering",
        headcountCurrent: 50,
        headcountPrevious: 48,
        totalCurrent: 500000,
        totalPrevious: 480000,
        absoluteChange: 20000,
        percentageChange: 4.17,
      },
    ],
    topMovers: [
      {
        employeeName: "Alice Smith",
        department: "Engineering",
        previousNet: 8000,
        currentNet: 10500,
        changeAmount: 2500,
        changePercentage: 31.25,
      },
    ],
    exposure: { total: 0, byType: [], counted: 0, uncounted: 0 },
    anomalies: [
      {
        employeeId: "E123",
        employeeName: "Charlie Brown",
        type: "large_change_no_explanation",
        severity: "warning",
        description: "Net changed by 45% but no individual component changed",
        exposure: null,
      },
    ],
    ...overrides,
  };
}

describe("generateNarrative", () => {
  it("returns a narrative with summary highlights and concerns", async () => {
    const summary = makeSummary();
    const result = await generateNarrative(summary, "Acme Corp", "June 2024", "May 2024", "USD");

    expect(result.summary).toBeTruthy();
    expect(result.summary).toContain("increase");
    expect(result.summary).toContain("Acme Corp");
    expect(result.highlights.length).toBeGreaterThan(0);
    expect(result.concerns.length).toBeGreaterThan(0);
    expect(["routine", "review", "critical"]).toContain(result.severity);
  });

  it("sets critical severity for critical anomalies", async () => {
    const summary = makeSummary({
      anomalies: [
        {
          employeeId: "E999",
          employeeName: "Critical Case",
          type: "duplicate_employee",
          severity: "critical",
          description: "Duplicate employee record detected",
          exposure: null,
        },
      ],
    });
    const result = await generateNarrative(summary, "Test Co", "Q2", "Q1", "USD");
    expect(result.severity).toBe("critical");
  });

  it("handles no anomalies", async () => {
    const summary = makeSummary({ anomalies: [] });
    const result = await generateNarrative(summary, "Stable Corp", "Jan", "Dec", "USD");

    expect(result.severity).toBe("routine");
    expect(result.concerns.length).toBe(0);
  });

  it("handles negative variance", async () => {
    const summary = makeSummary({
      totalPayrollVariance: { absolute: -5000, percentage: -2.5 },
    });
    const result = await generateNarrative(summary, "Down Co", "Feb", "Jan", "USD");

    expect(result.summary).toContain("decrease");
  });

  it("handles zero variance", async () => {
    const summary = makeSummary({
      totalPayrollVariance: { absolute: 0, percentage: 0 },
      employeesAffected: { total: 50, increased: 0, decreased: 0, unchanged: 50 },
      averageChange: { absolute: 0, percentage: 0 },
    });
    const result = await generateNarrative(summary, "Flat Co", "Mar", "Feb", "USD");

    expect(result.summary).toBeTruthy();
  });

  it("includes new/departed employee counts when present", async () => {
    const summary = makeSummary({ newEmployees: 5, departedEmployees: 3 });
    const result = await generateNarrative(summary, "Growth Inc", "P2", "P1", "USD");

    expect(result.summary).toContain("5 new");
    expect(result.summary).toContain("3");
  });
});
