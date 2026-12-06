import { describe, it, expect } from "vitest";
import {
  bridgeAggregates,
  bridgeComparison,
  type DriverAggregateSide,
  type DriverBridge,
  type DriverLineId,
} from "./driver-bridge";
import type { ComparisonOutput } from "./types";

/**
 * **Review PR 9.1: why the cost moved.**
 *
 * The one property that matters is that the lines sum to the change exactly, so
 * every test below checks it as well as whatever else it is about. A bridge
 * that nearly adds up is worse than none.
 */

/** A comparison row, with only the fields the bridge reads. */
function row(
  externalId: string,
  status: ComparisonOutput["status"],
  previous: { gross: number; components: Record<string, number | null> } | null,
  current: { gross: number; components: Record<string, number | null> } | null,
): ComparisonOutput {
  return {
    employeeExternalId: externalId,
    employeeName: externalId,
    department: null,
    status,
    previousGross: previous?.gross ?? null,
    currentGross: current?.gross ?? null,
    previousNet: null,
    currentNet: null,
    netDelta: null,
    grossDelta: null,
    previousComponents: previous?.components ?? {},
    currentComponents: current?.components ?? {},
    componentDeltas: [],
    anomalyFlags: null,
    lifeEvent: null,
    hireDate: null,
    terminationDate: null,
    joinedInPeriod: false,
    leftInPeriod: false,
  } as unknown as ComparisonOutput;
}

const sumLines = (lines: { amount: number }[]) =>
  Math.round(lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;

const lineOf = (bridge: DriverBridge, id: DriverLineId) => bridge.lines.find((l) => l.id === id);

describe("bridgeComparison", () => {
  it("decomposes a continuing employee's movement by category, and adds up", () => {
    const results = [
      row(
        "A",
        "increased",
        { gross: 5000, components: { Salary: 4000, Overtime: 500, Bonus: 500, PAYG: -1200 } },
        { gross: 6200, components: { Salary: 4200, Overtime: 1000, Bonus: 1000, PAYG: -1500 } },
      ),
    ];

    const bridge = bridgeComparison(results, { basis: "gross" });

    expect(bridge.start).toBe(5000);
    expect(bridge.end).toBe(6200);
    expect(bridge.change).toBe(1200);
    expect(lineOf(bridge, "base")?.amount).toBe(200);
    expect(lineOf(bridge, "overtime")?.amount).toBe(500);
    expect(lineOf(bridge, "bonus_commission")?.amount).toBe(500);
    expect(sumLines(bridge.lines)).toBe(1200);
    // Withholding moved 300 and is inside gross; a line for it would count the
    // same money twice.
    expect(lineOf(bridge, "other")).toBeUndefined();
  });

  it("takes joiners and leavers out whole", () => {
    const results = [
      row(
        "A",
        "unchanged",
        { gross: 5000, components: { Salary: 5000 } },
        { gross: 5000, components: { Salary: 5000 } },
      ),
      row("B", "new", null, { gross: 3000, components: { Salary: 3000 } }),
      row("C", "departed", { gross: 4000, components: { Salary: 4000 } }, null),
    ];

    const bridge = bridgeComparison(results, { basis: "gross" });

    expect(bridge.start).toBe(9000);
    expect(bridge.end).toBe(8000);
    expect(lineOf(bridge, "joiners")?.amount).toBe(3000);
    expect(lineOf(bridge, "leavers")?.amount).toBe(-4000);
    // The continuing employee did not move, so there is no base line at all:
    // folding the joiner and the leaver into it would report a 1,000 pay cut.
    expect(lineOf(bridge, "base")).toBeUndefined();
    expect(sumLines(bridge.lines)).toBe(-1000);
  });

  it("counts employer costs on the tec basis and leaves them out on gross", () => {
    const results = [
      row(
        "A",
        "increased",
        { gross: 5000, components: { Salary: 5000, "Employer Super": 575 } },
        { gross: 6000, components: { Salary: 6000, "Employer Super": 690 } },
      ),
    ];

    const tec = bridgeComparison(results);
    expect(tec.basis).toBe("tec");
    expect(tec.start).toBe(5575);
    expect(tec.end).toBe(6690);
    expect(lineOf(tec, "employer_costs")?.amount).toBe(115);
    expect(sumLines(tec.lines)).toBe(1115);

    const gross = bridgeComparison(results, { basis: "gross" });
    expect(gross.end).toBe(6000);
    expect(lineOf(gross, "employer_costs")).toBeUndefined();
    expect(sumLines(gross.lines)).toBe(1000);
  });

  /**
   * **An unmapped earnings column lands in `other`, and the bridge still adds
   * up.** Gross is the register's own figure and the lines are the mapped
   * columns, so the gap has to go somewhere a reader can see it — this is the
   * same gap `other_earnings_balance` names in the annual bridge.
   */
  it("puts the gap between gross and the mapped columns in 'other'", () => {
    const results = [
      row(
        "A",
        "increased",
        { gross: 5000, components: { Salary: 4000 } },
        { gross: 6000, components: { Salary: 4500 } },
      ),
    ];

    const bridge = bridgeComparison(results, { basis: "gross" });

    expect(lineOf(bridge, "base")?.amount).toBe(500);
    expect(lineOf(bridge, "other")?.amount).toBe(500);
    expect(sumLines(bridge.lines)).toBe(1000);
  });

  it("names the columns behind a line, largest first", () => {
    const results = [
      row(
        "A",
        "increased",
        { gross: 1000, components: { Bonus: 1000, Commission: 0 } },
        { gross: 4000, components: { Bonus: 1500, Commission: 2500 } },
      ),
    ];

    const line = lineOf(bridgeComparison(results, { basis: "gross" }), "bonus_commission");
    expect(line?.amount).toBe(3000);
    expect(line?.keys).toEqual([
      { key: "Commission", amount: 2500 },
      { key: "Bonus", amount: 500 },
    ]);
  });

  it("reports nothing but a zero change for two identical registers", () => {
    const results = [
      row(
        "A",
        "unchanged",
        { gross: 5000, components: { Salary: 5000 } },
        { gross: 5000, components: { Salary: 5000 } },
      ),
    ];
    const bridge = bridgeComparison(results);
    expect(bridge.change).toBe(0);
    expect(bridge.lines).toEqual([]);
  });

  it("works in a currency with no minor unit", () => {
    const results = [
      row(
        "A",
        "increased",
        { gross: 300_000, components: { Salary: 300_000 } },
        { gross: 310_000, components: { Salary: 310_000 } },
      ),
    ];
    const bridge = bridgeComparison(results, { basis: "gross", decimals: 0 });
    expect(lineOf(bridge, "base")?.amount).toBe(10_000);
    expect(sumLines(bridge.lines)).toBe(10_000);
  });
});

describe("bridgeAggregates", () => {
  const side = (
    headcount: number,
    gross: number,
    byCategory: DriverAggregateSide["byCategory"],
    periods?: number,
  ): DriverAggregateSide => ({ headcount, gross, byCategory, periods });

  /**
   * The review's formulas, on figures chosen so each line is checkable by
   * hand: headcount `(HC₁ − HC₀) × cost per head₀`, and every category
   * `(cat₁/HC₁ − cat₀/HC₀) × HC₁`.
   */
  it("takes the headcount out first, at the old cost per head", () => {
    const previous = side(10, 100_000, { base_salary: 100_000 });
    const current = side(11, 115_500, { base_salary: 115_500 });

    const bridge = bridgeAggregates(previous, current, { basis: "gross" });

    // 1 extra head at 10,000 each.
    expect(lineOf(bridge, "headcount")?.amount).toBe(10_000);
    // (115,500/11 − 100,000/10) × 11 = (10,500 − 10,000) × 11.
    expect(lineOf(bridge, "base")?.amount).toBe(5500);
    expect(bridge.change).toBe(15_500);
    expect(sumLines(bridge.lines)).toBe(15_500);
  });

  it("reports a pure headcount change with no pay line at all", () => {
    const previous = side(10, 100_000, { base_salary: 100_000 });
    const current = side(12, 120_000, { base_salary: 120_000 });

    const bridge = bridgeAggregates(previous, current, { basis: "gross" });

    expect(lineOf(bridge, "headcount")?.amount).toBe(20_000);
    expect(lineOf(bridge, "base")).toBeUndefined();
    expect(sumLines(bridge.lines)).toBe(20_000);
  });

  /**
   * **A 27-fortnight year is not a 3.8% pay rise.** The calendar line comes out
   * before the headcount, and the rest is then per period per head.
   */
  it("raises a calendar line when the two windows hold different period counts", () => {
    const previous = side(10, 260_000, { base_salary: 260_000 }, 26);
    const current = side(10, 270_000, { base_salary: 270_000 }, 27);

    const bridge = bridgeAggregates(previous, current, { basis: "gross" });

    // 260,000/26 = 10,000 a period, and there is one more of them.
    expect(lineOf(bridge, "calendar")?.amount).toBe(10_000);
    expect(lineOf(bridge, "headcount")).toBeUndefined();
    expect(lineOf(bridge, "base")).toBeUndefined();
    expect(bridge.change).toBe(10_000);
    expect(sumLines(bridge.lines)).toBe(10_000);
  });

  it("adds up when the calendar, the headcount and the pay all move", () => {
    const previous = side(10, 260_000, { base_salary: 200_000, overtime: 60_000 }, 26);
    const current = side(12, 331_000, { base_salary: 280_000, overtime: 51_000 }, 27);

    const bridge = bridgeAggregates(previous, current, { basis: "gross" });

    expect(bridge.change).toBe(71_000);
    expect(sumLines(bridge.lines)).toBe(71_000);
    expect(lineOf(bridge, "calendar")?.amount).toBe(10_000);
    expect(lineOf(bridge, "headcount")?.amount).toBeCloseTo(54_000, 2);
  });

  it("counts employer costs into the total on the tec basis", () => {
    const previous = side(10, 100_000, {
      base_salary: 100_000,
      social_security_employer: 11_500,
    });
    const current = side(10, 110_000, {
      base_salary: 110_000,
      social_security_employer: 12_650,
    });

    const bridge = bridgeAggregates(previous, current);

    expect(bridge.start).toBe(111_500);
    expect(bridge.end).toBe(122_650);
    expect(lineOf(bridge, "employer_costs")?.amount).toBe(1150);
    expect(sumLines(bridge.lines)).toBe(11_150);
  });

  /**
   * **Never divide by a zero headcount.** Every line would be `Infinity` and
   * the chart unreadable; one honest `other` line says the change happened and
   * that nothing here explains it.
   */
  it("reports the change as 'other' when a side has no headcount", () => {
    const bridge = bridgeAggregates(side(0, 0, {}), side(5, 50_000, { base_salary: 50_000 }), {
      basis: "gross",
    });

    expect(bridge.change).toBe(50_000);
    expect(bridge.lines).toHaveLength(1);
    expect(lineOf(bridge, "other")?.amount).toBe(50_000);
  });

  it("states the key detail on the same per-head basis as its line", () => {
    const previous: DriverAggregateSide = {
      headcount: 10,
      gross: 100_000,
      byCategory: { bonus_commission: 100_000 },
      byKey: {
        Bonus: { category: "bonus_commission", total: 60_000 },
        Commission: { category: "bonus_commission", total: 40_000 },
      },
    };
    const current: DriverAggregateSide = {
      headcount: 10,
      gross: 130_000,
      byCategory: { bonus_commission: 130_000 },
      byKey: {
        Bonus: { category: "bonus_commission", total: 70_000 },
        Commission: { category: "bonus_commission", total: 60_000 },
      },
    };

    const line = lineOf(
      bridgeAggregates(previous, current, { basis: "gross" }),
      "bonus_commission",
    );
    expect(line?.amount).toBe(30_000);
    expect(line?.keys).toEqual([
      { key: "Commission", amount: 20_000 },
      { key: "Bonus", amount: 10_000 },
    ]);
    expect((line?.keys ?? []).reduce((t, k) => t + k.amount, 0)).toBe(line?.amount);
  });
});
