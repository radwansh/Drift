import { describe, it, expect } from "vitest";
import { aggregateResults } from "./aggregator";
import type { ComparisonOutput } from "./types";

function makeComparison(overrides: Partial<ComparisonOutput>): ComparisonOutput {
  return {
    employeeExternalId: "1",
    employeeName: "Test",
    department: null,
    currentComponents: {},
    previousComponents: {},
    componentDeltas: [],
    currentGross: null,
    previousGross: null,
    currentNet: null,
    previousNet: null,
    grossDelta: null,
    netDelta: null,
    status: "unchanged",
    lifeEvent: null,
    hireDate: null,
    terminationDate: null,
    joinedInPeriod: false,
    leftInPeriod: false,
    anomalyFlags: null,
    ...overrides,
  };
}

describe("aggregateResults", () => {
  it("returns empty summary for no results", () => {
    const result = aggregateResults([]);
    expect(result.employeesAffected.total).toBe(0);
    expect(result.distribution).toHaveLength(5);
  });

  it("counts employee statuses correctly", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        status: "increased",
        netDelta: 500,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 5500 },
      }),
      makeComparison({
        employeeExternalId: "2",
        status: "decreased",
        netDelta: -300,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 4700 },
      }),
      makeComparison({
        employeeExternalId: "3",
        status: "unchanged",
        netDelta: 0,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 5000 },
      }),
      makeComparison({
        employeeExternalId: "4",
        status: "new",
        previousComponents: {},
        currentComponents: { salary: 4000 },
      }),
      makeComparison({
        employeeExternalId: "5",
        status: "departed",
        previousComponents: { salary: 4000 },
        currentComponents: {},
      }),
    ];

    const result = aggregateResults(results);
    expect(result.employeesAffected.increased).toBe(1);
    expect(result.employeesAffected.decreased).toBe(1);
    expect(result.employeesAffected.unchanged).toBe(1);
    expect(result.newEmployees).toBe(1);
    expect(result.departedEmployees).toBe(1);
  });

  it("calculates total payroll variance", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        status: "increased",
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 5500 },
        previousNet: 5000,
        currentNet: 5500,
        previousGross: 6250,
        currentGross: 6875,
        netDelta: 500,
      }),
      makeComparison({
        employeeExternalId: "2",
        status: "decreased",
        previousComponents: { salary: 3000 },
        currentComponents: { salary: 2500 },
        previousNet: 3000,
        currentNet: 2500,
        previousGross: 3750,
        currentGross: 3125,
        netDelta: -500,
      }),
    ];

    const result = aggregateResults(results);
    expect(result.totalPayrollVariance.absolute).toBe(0);
    expect(result.totalPayrollVariance.percentage).toBe(0);
    expect(result.totalNet).toEqual({ previous: 8000, current: 8000, absolute: 0, percentage: 0 });
    expect(result.totalGross).toEqual({
      previous: 10_000,
      current: 10_000,
      absolute: 0,
      percentage: 0,
    });
  });

  /**
   * The regression test for the headline bug.
   *
   * Deduction columns are **positive** here, which is the case the repo had no
   * fixture for — every existing one carried a negative tax column, where the
   * component sum happens to equal net and the bug is invisible. With positive
   * deductions the component sum comes to gross plus deductions, so all three
   * figures differ and the headline cannot accidentally be right.
   */
  it("reports net and gross, never the sum of components", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        status: "increased",
        // Sum: 10,000 -> 11,000. Gross: 8,000 -> 8,800. Net: 6,000 -> 6,600.
        previousComponents: { base: 8000, tax: 2000 },
        currentComponents: { base: 8800, tax: 2200 },
        previousGross: 8000,
        currentGross: 8800,
        previousNet: 6000,
        currentNet: 6600,
        netDelta: 600,
      }),
    ];

    const result = aggregateResults(results);

    expect(result.totalNet.absolute).toBe(600);
    expect(result.totalGross.absolute).toBe(800);
    // The old behaviour: 11,000 - 10,000.
    expect(result.totalPayrollVariance.absolute).not.toBe(1000);
    expect(result.totalPayrollVariance.absolute).toBe(600);

    // The three money cells in a top-movers row must tie.
    const mover = result.topMovers[0]!;
    expect(mover.currentNet - mover.previousNet).toBeCloseTo(mover.changeAmount, 2);
    expect(mover.previousNet).toBe(6000);
    expect(mover.currentNet).toBe(6600);

    // Percentage is against the employee's own previous net, not the sum.
    expect(mover.changePercentage).toBe(10);
  });

  it("counts a missing gross or net instead of adding it as zero", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        status: "increased",
        previousNet: 1000,
        currentNet: 1200,
        previousGross: 1000,
        // Current gross absent: must not read as a 1,000 drop.
        currentGross: null,
        netDelta: 200,
      }),
    ];

    const result = aggregateResults(results);
    expect(result.incompleteTotals).toEqual({ grossMissing: 1, netMissing: 0 });
    expect(result.totalNet.absolute).toBe(200);
  });

  it("reports an unmeasurable percentage as null rather than zero", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        status: "new",
        currentNet: 4000,
        currentGross: 5000,
      }),
    ];

    const result = aggregateResults(results);
    expect(result.totalNet.previous).toBe(0);
    expect(result.totalNet.current).toBe(4000);
    // A movement from nothing is not a 0% change.
    expect(result.totalNet.percentage).toBeNull();
  });

  it("finds largest increase and decrease", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        employeeName: "Alice",
        department: "Eng",
        status: "increased",
        netDelta: 1000,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 6000 },
      }),
      makeComparison({
        employeeExternalId: "2",
        employeeName: "Bob",
        department: "Sales",
        status: "decreased",
        netDelta: -2000,
        previousComponents: { salary: 8000 },
        currentComponents: { salary: 6000 },
      }),
    ];

    const result = aggregateResults(results);
    expect(result.largestIncrease?.employeeName).toBe("Alice");
    expect(result.largestIncrease?.amount).toBe(1000);
    expect(result.largestDecrease?.employeeName).toBe("Bob");
    expect(result.largestDecrease?.amount).toBe(-2000);
  });

  it("computes distribution buckets", () => {
    const results: ComparisonOutput[] = [
      // Bucketing is against each employee's own previous net, so these need
      // net populated — the component values alone no longer stand in for it.
      makeComparison({
        status: "increased",
        netDelta: 1500,
        previousNet: 5000,
        currentNet: 6500,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 6500 },
      }),
      makeComparison({
        status: "decreased",
        netDelta: -1000,
        previousNet: 5000,
        currentNet: 4000,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 4000 },
      }),
      makeComparison({
        status: "unchanged",
        netDelta: 0,
        previousNet: 5000,
        currentNet: 5000,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 5000 },
      }),
    ];

    const result = aggregateResults(results);
    const count = (label: string) =>
      result.distribution.find((d) => d.label === label)?.count;

    // Review PR 7.4 renamed the bands to say what they hold: the old
    // "1-10%" bucket started at 0.01%.
    expect(count("increased more than 10%")).toBe(1);
    expect(count("decreased more than 10%")).toBe(1);
    expect(count("unchanged")).toBe(1);

    // The engine no longer writes a colour: it had red on decreases and green
    // on increases, the opposite of Ink & Signal, and the chart ignored it.
    expect(result.distribution.every((d) => d.color === undefined)).toBe(true);
  });

  /**
   * **Review PR 7.4: one definition of "unchanged".**
   *
   * The function used to check `r.status === "unchanged"` and then *also* sweep
   * anyone within ±0.01% into the same bucket, so the chart and the status
   * counts disagreed about the same person.
   */
  it("agrees with employeesAffected, including a movement under 0.01%", () => {
    const results: ComparisonOutput[] = [
      // 1 cent on 500,000: the classifier calls this increased, and it is
      // 0.0002% — which the old rule swept into "unchanged".
      makeComparison({
        status: "increased",
        netDelta: 0.01,
        previousNet: 500000,
        currentNet: 500000.01,
        previousComponents: { salary: 500000 },
        currentComponents: { salary: 500000.01 },
      }),
      makeComparison({
        status: "unchanged",
        netDelta: 0,
        previousNet: 5000,
        currentNet: 5000,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 5000 },
      }),
    ];

    const result = aggregateResults(results);
    const count = (label: string) =>
      result.distribution.find((d) => d.label === label)?.count ?? 0;

    expect(count("unchanged")).toBe(result.employeesAffected.unchanged);
    expect(count("unchanged")).toBe(1);
    expect(count("increased up to 10%")).toBe(1);
  });

  it("puts an unbounded rise in the outer band, not in unchanged", () => {
    // A previous net of zero has no percentage. It used to be filed as
    // "unchanged" to keep the buckets summing; they still sum, because a
    // status of increased now always lands in an increased band.
    const results: ComparisonOutput[] = [
      makeComparison({
        status: "increased",
        netDelta: 500,
        previousNet: 0,
        currentNet: 500,
        previousComponents: { salary: 0 },
        currentComponents: { salary: 500 },
      }),
    ];

    const result = aggregateResults(results);
    const count = (label: string) =>
      result.distribution.find((d) => d.label === label)?.count ?? 0;

    expect(count("increased more than 10%")).toBe(1);
    expect(count("unchanged")).toBe(0);
  });

  it("sums the buckets to the compared population", () => {
    const results: ComparisonOutput[] = [
      makeComparison({ status: "increased", netDelta: 1500, previousNet: 5000, currentNet: 6500 }),
      makeComparison({ status: "decreased", netDelta: -50, previousNet: 5000, currentNet: 4950 }),
      makeComparison({ status: "unchanged", netDelta: 0, previousNet: 5000, currentNet: 5000 }),
      // Present in one register only: counted by `employeesAffected.total`,
      // not banded, because there is no movement to band.
      makeComparison({ status: "new", netDelta: null, previousNet: null, currentNet: 4000 }),
      makeComparison({ status: "departed", netDelta: null, previousNet: 4000, currentNet: null }),
    ];

    const result = aggregateResults(results);
    const banded = result.distribution.reduce((t, d) => t + d.count, 0);
    const compared =
      result.employeesAffected.increased +
      result.employeesAffected.decreased +
      result.employeesAffected.unchanged;

    expect(banded).toBe(compared);
    expect(banded).toBe(3);
  });

  it("computes top movers", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        employeeName: "Alice",
        status: "increased",
        netDelta: 5000,
        previousComponents: { salary: 10000 },
        currentComponents: { salary: 15000 },
      }),
      makeComparison({
        employeeExternalId: "2",
        employeeName: "Bob",
        status: "decreased",
        netDelta: -3000,
        previousComponents: { salary: 10000 },
        currentComponents: { salary: 7000 },
      }),
    ];

    const result = aggregateResults(results);
    expect(result.topMovers).toHaveLength(2);
    expect(result.topMovers[0]!.employeeName).toBe("Alice");
    expect(result.topMovers[0]!.changeAmount).toBe(5000);
  });

  it("computes department breakdown", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        employeeName: "Alice",
        department: "Eng",
        status: "increased",
        // Department totals are gross.
        previousGross: 5000,
        currentGross: 6000,
        previousComponents: { salary: 5000 },
        currentComponents: { salary: 6000 },
      }),
      makeComparison({
        employeeExternalId: "2",
        employeeName: "Bob",
        department: "Sales",
        status: "unchanged",
        previousGross: 4000,
        currentGross: 4000,
        previousComponents: { salary: 4000 },
        currentComponents: { salary: 4000 },
      }),
    ];

    const result = aggregateResults(results);
    expect(result.departmentBreakdown).toHaveLength(2);
    const eng = result.departmentBreakdown.find((d) => d.department === "Eng")!;
    expect(eng.absoluteChange).toBe(1000);
  });

  it("collects anomalies", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        employeeName: "Alice",
        anomalyFlags: [
          { type: "test", severity: "critical", description: "Critical issue", exposure: null },
        ],
      }),
    ];

    const result = aggregateResults(results);
    expect(result.anomalies).toHaveLength(1);
    expect(result.anomalies[0]!.type).toBe("test");
  });
});

/**
 * The money breakdown feeds a chart with a currency axis, so a column of hours
 * on it is not a rounding question — it is a wrong picture. `Ordinary Hours`
 * led the Australian one; the US year put `Regular Hours` and `Overtime Hours`
 * in beside the pay.
 */
describe("the money breakdown is money only", () => {
  const delta = (component: string, absoluteDiff: number) => ({
    component,
    previousValue: 0,
    currentValue: absoluteDiff,
    absoluteDiff,
    percentageDiff: null,
  });

  const withDeltas = () => [
    makeComparison({
      componentDeltas: [
        delta("Regular Earnings", 1200),
        delta("Regular Hours", 8),
        delta("Overtime Hours", 2.5),
        delta("Annual Leave", 400),
      ],
    }),
  ];

  it("keeps quantities out of it, and puts them in their own list", () => {
    const summary = aggregateResults(withDeltas(), 2);

    const money = summary.componentBreakdown.map((c) => c.component);
    expect(money).toContain("Regular Earnings");
    expect(money).toContain("Annual Leave");
    expect(money.filter((c) => c.endsWith("Hours"))).toEqual([]);

    const quantities = summary.quantityBreakdown.map((q) => q.component).sort();
    expect(quantities).toEqual(["Overtime Hours", "Regular Hours"]);
  });

  it("carries the category, so a chart can group the sides", () => {
    const summary = aggregateResults(withDeltas(), 2);
    const earnings = summary.componentBreakdown.find((c) => c.component === "Regular Earnings");

    expect(earnings?.category).toBe("base_salary");
  });

  /**
   * A company that answered a heading itself gets its answer honoured here
   * too — the whole point of threading the resolver through.
   */
  it("honours the company's own answer about what is a quantity", () => {
    const rows = [makeComparison({ componentDeltas: [delta("Shift Units", 12)] })];
    const summary = aggregateResults(rows, 2, () => "other_quantity");

    expect(summary.componentBreakdown).toEqual([]);
    expect(summary.quantityBreakdown.map((q) => q.component)).toEqual(["Shift Units"]);
  });

  /**
   * It counted anybody whose delta was not null, **a change of zero
   * included**, so every component reported the whole compared population:
   * "Bonus, 43 employees" in a period where nobody's bonus moved.
   */
  it("counts an employee only when the figure actually moved", () => {
    const rows = [
      makeComparison({ employeeExternalId: "1", componentDeltas: [delta("Bonus", 0)] }),
      makeComparison({ employeeExternalId: "2", componentDeltas: [delta("Bonus", 0)] }),
      makeComparison({ employeeExternalId: "3", componentDeltas: [delta("Bonus", 250)] }),
    ];
    const summary = aggregateResults(rows, 2);
    const bonus = summary.componentBreakdown.find((c) => c.component === "Bonus");

    expect(bonus?.employeeCount).toBe(1);
  });

  /** Below the currency's smallest unit is rounding, not a movement. */
  it("ignores a movement smaller than the currency's smallest unit", () => {
    const rows = [makeComparison({ componentDeltas: [delta("Bonus", 0.004)] })];
    const summary = aggregateResults(rows, 2);

    expect(summary.componentBreakdown.find((c) => c.component === "Bonus")?.employeeCount).toBe(0);
  });

  /** An ignored column is on neither list: it is not pay and not a quantity. */
  it("drops an ignored column entirely", () => {
    const rows = [makeComparison({ componentDeltas: [delta("Pay Frequency", 1)] })];
    const summary = aggregateResults(rows, 2, () => "ignore");

    expect(summary.componentBreakdown).toEqual([]);
    expect(summary.quantityBreakdown).toEqual([]);
  });
});

/**
 * **The register has pay in it, and no gross or net.**
 *
 * The last line of defence against the Tidewell failure. The upload wizard
 * recognised gross and net from a table of six literal strings, so a register
 * whose totals are named `Gross Earnings` and `Net Pay` imported with gross 0
 * and net 0 on every row while the components came through intact.
 *
 * Nothing was empty and nothing errored, which is what made it dangerous: the
 * pay-run-cost card showed the employer superannuation alone, 1,124,666.80,
 * under the label "gross plus employer costs", against a real gross of
 * 11,312,550.04.
 */
describe("aggregateResults - gross and net missing from a register that has pay", () => {
  const withComponents = (id: string, previous: number, current: number): ComparisonOutput =>
    makeComparison({
      employeeExternalId: id,
      status: "unchanged",
      // The shape the failure produces: the totals never reached the snapshot,
      // so both sides are zero, while the components are all present.
      currentGross: 0,
      previousGross: 0,
      currentNet: 0,
      previousNet: 0,
      previousComponents: { base_salary: previous },
      currentComponents: { base_salary: current },
      componentDeltas: [
        {
          component: "base_salary",
          previousValue: previous,
          currentValue: current,
          absoluteDiff: current - previous,
          percentageDiff: null,
        },
      ],
    });

  it("raises the flag when every gross and net is zero and components hold money", () => {
    const result = aggregateResults([
      withComponents("1", 5000, 5200),
      withComponents("2", 4000, 4000),
    ]);

    expect(result.grossNetUnmapped).toBe(true);
    // The symptom it explains: nobody moved, because status is read off net.
    expect(result.employeesAffected.increased).toBe(0);
    expect(result.employeesAffected.decreased).toBe(0);
  });

  it("stays down for an ordinary register", () => {
    const result = aggregateResults([
      makeComparison({
        employeeExternalId: "1",
        status: "increased",
        previousGross: 5000,
        currentGross: 5500,
        previousNet: 4000,
        currentNet: 4400,
        netDelta: 400,
        previousComponents: { base_salary: 5000 },
        currentComponents: { base_salary: 5500 },
        componentDeltas: [
          {
            component: "base_salary",
            previousValue: 5000,
            currentValue: 5500,
            absoluteDiff: 500,
            percentageDiff: 10,
          },
        ],
      }),
    ]);

    expect(result.grossNetUnmapped).toBe(false);
  });

  /**
   * A register with nothing in it at all is empty, not misconfigured, and
   * saying "your gross column is unmapped" about it would send an admin to
   * fix a mapping that is fine.
   */
  it("stays down for a register with no money anywhere", () => {
    const result = aggregateResults([
      makeComparison({
        employeeExternalId: "1",
        currentGross: 0,
        previousGross: 0,
        currentNet: 0,
        previousNet: 0,
      }),
    ]);

    expect(result.grossNetUnmapped).toBe(false);
  });

  it("stays down when gross is zero but net came through", () => {
    const result = aggregateResults([
      makeComparison({
        employeeExternalId: "1",
        currentGross: 0,
        previousGross: 0,
        currentNet: 4000,
        previousNet: 4000,
        componentDeltas: [
          {
            component: "base_salary",
            previousValue: 5000,
            currentValue: 5000,
            absoluteDiff: 0,
            percentageDiff: 0,
          },
        ],
      }),
    ]);

    expect(result.grossNetUnmapped).toBe(false);
  });
});
