import { describe, it, expect } from "vitest";
import { detectAnomalies, collectAnomalies, DEFAULT_TOLERANCES } from "./anomaly-detector";
import { diffComponents } from "./differ";
import type { EmployeeRecord, ComparisonOutput } from "./types";

function makeComparison(overrides: Partial<ComparisonOutput>): ComparisonOutput {
  const base: ComparisonOutput = {
    employeeExternalId: "1",
    employeeName: "Alice",
    department: "Eng",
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
  // Derive the deltas rather than hand-writing them, so a fixture cannot
  // describe a component movement the figures do not support.
  if (!overrides.componentDeltas) {
    base.componentDeltas = diffComponents(base.currentComponents, base.previousComponents);
  }
  return base;
}

function rec(
  components: Record<string, number | null>,
  gross: number,
  net: number,
): EmployeeRecord {
  return {
    externalId: "1",
    name: "Alice",
    department: "Eng",
    components,
    grossSalary: gross,
    netSalary: net,
  };
}

const types = (flags: { type: string }[]) => flags.map((f) => f.type);

/**
 * Step 5. The old set produced 3,166 flags across the twelve samples/2025
 * registers, none critical, all of them the zero-value rule. These cases are
 * the exceptions that replaced it.
 */
describe("detectAnomalies - impossible values", () => {
  it("flags net above gross as critical", () => {
    const comp = makeComparison({
      currentGross: 5000,
      currentNet: 7000,
      previousNet: 5000,
      netDelta: 2000,
    });
    const flags = detectAnomalies(rec({}, 5000, 7000), rec({}, 5000, 5000), comp);

    const flag = flags.find((f) => f.type === "net_exceeds_gross")!;
    expect(flag.severity).toBe("critical");
    // The old detector said "Net changed by 45.5% but no individual component
    // changed" here: true about the data, and the wrong diagnosis.
    expect(flag.description).toMatch(/above gross/i);
  });

  it("flags negative net as critical", () => {
    const comp = makeComparison({
      currentGross: 1000,
      currentNet: -250,
      previousNet: 900,
      netDelta: -1150,
    });
    const flags = detectAnomalies(rec({}, 1000, -250), rec({}, 1000, 900), comp);
    expect(flags.find((f) => f.type === "negative_net")?.severity).toBe("critical");
  });

  it("checks impossible values for a joiner too", () => {
    // No previous record, so the old guard returned early and checked nothing.
    // Net above gross is the same defect whether or not the person is new.
    const comp = makeComparison({ status: "new", currentGross: 5000, currentNet: 6000 });
    const flags = detectAnomalies(rec({}, 5000, 6000), null, comp);
    expect(types(flags)).toContain("net_exceeds_gross");
  });
});

describe("detectAnomalies - rate and net movements", () => {
  it("flags a base-salary rise beyond tolerance, which fired nothing before", () => {
    // The audit's case: a 40% base rise with nothing else changed produced no
    // flag of any kind.
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000 },
      currentComponents: { "Basic Salary": 7000 },
      previousGross: 5000,
      currentGross: 7000,
      previousNet: 5000,
      currentNet: 7000,
      netDelta: 2000,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 7000 }, 7000, 7000),
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      comp,
    );

    const flag = flags.find((f) => f.type === "base_rate_change")!;
    expect(flag).toBeDefined();
    expect(flag.severity).toBe("warning");
    expect(flag.description).toMatch(/rose 40\.0%/);
  });

  it("stays quiet on a base movement inside tolerance", () => {
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000 },
      currentComponents: { "Basic Salary": 5100 },
      previousNet: 5000,
      currentNet: 5100,
      netDelta: 100,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 5100 }, 5100, 5100),
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      comp,
    );
    expect(types(flags)).not.toContain("base_rate_change");
  });

  it("honours a per-company tolerance", () => {
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000 },
      currentComponents: { "Basic Salary": 5100 },
      previousNet: 5000,
      currentNet: 5100,
      netDelta: 100,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 5100 }, 5100, 5100),
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      comp,
      { tolerances: { baseChangePct: 1 } },
    );
    expect(types(flags)).toContain("base_rate_change");
  });

  it("names the component driving a net movement", () => {
    // The rule this replaces only fired when *no* component had changed —
    // the one case where there is nothing to name.
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 4000, Bonus: 0 },
      currentComponents: { "Basic Salary": 4000, Bonus: 2000 },
      previousNet: 4000,
      currentNet: 6000,
      netDelta: 2000,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 4000, Bonus: 2000 }, 6000, 6000),
      rec({ "Basic Salary": 4000, Bonus: 0 }, 4000, 4000),
      comp,
    );

    const flag = flags.find((f) => f.type === "net_change_beyond_tolerance")!;
    expect(flag.description).toMatch(/Bonus/);
    expect(flag.description).toMatch(/rose 50\.0%/);
  });

  it("measures the net movement against net, not against the component sum", () => {
    // The audit's case: previous net 4,000 -> 4,960 is +24.0%, but the old
    // rule divided by the component sum (6,000) and computed 16.0%, so it
    // stayed silent below its own 20% threshold.
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 4000, "Income Tax": 2000 },
      currentComponents: { "Basic Salary": 4960, "Income Tax": 2000 },
      previousNet: 4000,
      currentNet: 4960,
      netDelta: 960,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 4960, "Income Tax": 2000 }, 6960, 4960),
      rec({ "Basic Salary": 4000, "Income Tax": 2000 }, 6000, 4000),
      comp,
    );
    expect(flags.find((f) => f.type === "net_change_beyond_tolerance")?.description).toMatch(
      /24\.0%/,
    );
  });
});

describe("detectAnomalies - components appearing and disappearing", () => {
  it("flags a component appearing with a value", () => {
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000 },
      currentComponents: { "Basic Salary": 5000, Housing: 300 },
      previousNet: 5000,
      currentNet: 5300,
      netDelta: 300,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 5000, Housing: 300 }, 5300, 5300),
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      comp,
    );
    expect(types(flags)).toContain("new_component_with_value");
  });

  it("ignores a component appearing with nothing in it", () => {
    // The old rule flagged a new key whatever it held. A column the register
    // had simply not used before is not an event.
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000 },
      currentComponents: { "Basic Salary": 5000, Overtime: 0 },
      previousNet: 5000,
      currentNet: 5000,
      netDelta: 0,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 5000, Overtime: 0 }, 5000, 5000),
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      comp,
    );
    expect(types(flags)).not.toContain("new_component_with_value");
  });

  it("flags a paid component that disappeared", () => {
    const comp = makeComparison({
      previousComponents: { "Basic Salary": 5000, Housing: 300 },
      currentComponents: { "Basic Salary": 5000 },
      previousNet: 5300,
      currentNet: 5000,
      netDelta: -300,
    });
    const flags = detectAnomalies(
      rec({ "Basic Salary": 5000 }, 5000, 5000),
      rec({ "Basic Salary": 5000, Housing: 300 }, 5300, 5300),
      comp,
    );
    expect(types(flags)).toContain("component_removed_with_value");
  });
});

describe("detectAnomalies - employer contribution", () => {
  it("flags an employee contribution with no employer counterpart", () => {
    const components = { "Basic Salary": 5000, "Social Security Employee": 400 };
    const comp = makeComparison({
      previousComponents: components,
      currentComponents: components,
      previousNet: 4600,
      currentNet: 4600,
      netDelta: 0,
    });
    const flags = detectAnomalies(rec(components, 5000, 4600), rec(components, 5000, 4600), comp);
    expect(types(flags)).toContain("employer_contribution_missing");
  });

  it("stays quiet when the employer side is mapped", () => {
    const components = {
      "Basic Salary": 5000,
      "Social Security Employee": 400,
      "Employer Social Security": 600,
    };
    const comp = makeComparison({
      previousComponents: components,
      currentComponents: components,
      previousNet: 4600,
      currentNet: 4600,
      netDelta: 0,
    });
    const flags = detectAnomalies(rec(components, 5000, 4600), rec(components, 5000, 4600), comp);
    expect(types(flags)).not.toContain("employer_contribution_missing");
  });
});

/**
 * The measurement that justified the rebuild, as a test rather than a claim.
 */
describe("detectAnomalies - the noise is gone", () => {
  it("raises nothing on an unchanged payroll whose optional components are zero", () => {
    // The audit's synthetic control: payroll completely unchanged, Overtime
    // and Bonus at zero. The old detector produced two flags per employee,
    // one of them severity "warning", for a month in which nothing happened.
    const components = { "Basic Salary": 5000, Overtime: 0, Bonus: 0 };
    const comp = makeComparison({
      previousComponents: components,
      currentComponents: components,
      previousGross: 5000,
      currentGross: 5000,
      previousNet: 5000,
      currentNet: 5000,
      netDelta: 0,
      grossDelta: 0,
    });
    const flags = detectAnomalies(rec(components, 5000, 5000), rec(components, 5000, 5000), comp);
    expect(flags).toEqual([]);
  });

  it("has defaults that keep the old net threshold", () => {
    expect(DEFAULT_TOLERANCES.netChangePct).toBe(20);
  });
});

describe("collectAnomalies", () => {
  it("collects anomalies from multiple results", () => {
    const results: ComparisonOutput[] = [
      makeComparison({
        employeeExternalId: "1",
        employeeName: "Alice",
        anomalyFlags: [{ type: "test", severity: "warning", description: "flag1", exposure: null }],
      }),
      makeComparison({
        employeeExternalId: "2",
        employeeName: "Bob",
        anomalyFlags: [{ type: "test", severity: "info", description: "flag2", exposure: null }],
      }),
    ];

    const collected = collectAnomalies(results);
    expect(collected).toHaveLength(2);
    expect(collected[0]!.employeeId).toBe("1");
    expect(collected[1]!.employeeId).toBe("2");
  });

  it("skips results with null anomalyFlags", () => {
    const results: ComparisonOutput[] = [makeComparison({ anomalyFlags: null })];
    expect(collectAnomalies(results)).toHaveLength(0);
  });
});

/**
 * The company's saved answers, which this detector ignored.
 *
 * The built-in vocabulary cannot know every heading. It learned the US ones in
 * review PR 3.1 — "Regular Earnings" is `base_salary` now — but a company with
 * an unusual pay item still answers it by hand in the upload wizard, and both
 * the upload gate and the annual engine honour that answer. This detector did
 * not: it asked `classifyComponent` directly, so it decided what counted as
 * base pay from the vocabulary alone.
 *
 * That is the shape of the 479 "Base pay fell 100.0%" warnings the review
 * measured: base computed from the components the vocabulary happened to
 * recognise, and a period in which the employee was paid only through one it
 * did not. "Wellness Stipend" stands in for that here, because it is a heading
 * no vocabulary claims — which is the case that will always exist, whatever is
 * added to `classify.ts`.
 */
describe("categoryOf: the company's own answer for what a component is", () => {
  const withUnknownHeading = (previous: number, current: number) => ({
    current: {
      externalId: "E1",
      name: "Dana",
      department: null,
      components: { "Wellness Stipend": current },
      grossSalary: current,
      netSalary: current,
    },
    previous: {
      externalId: "E1",
      name: "Dana",
      department: null,
      components: { "Wellness Stipend": previous },
      grossSalary: previous,
      netSalary: previous,
    },
  });

  const outputFor = (previous: number, current: number) => ({
    employeeExternalId: "E1",
    employeeName: "Dana",
    department: null,
    currentComponents: { "Wellness Stipend": current },
    previousComponents: { "Wellness Stipend": previous },
    componentDeltas: [
      {
        component: "Wellness Stipend",
        previousValue: previous,
        currentValue: current,
        absoluteDiff: current - previous,
        percentageDiff: ((current - previous) / previous) * 100,
      },
    ],
    currentGross: current,
    previousGross: previous,
    currentNet: current,
    previousNet: previous,
    grossDelta: current - previous,
    netDelta: current - previous,
    status: "increased" as const,
    anomalyFlags: null,
    lifeEvent: null,
    hireDate: null,
    terminationDate: null,
    joinedInPeriod: false,
    leftInPeriod: false,
  });

  it("treats a component the company answered as base pay as base pay", () => {
    const { current, previous } = withUnknownHeading(5000, 7500);
    const flags = detectAnomalies(current, previous, outputFor(5000, 7500), {
      categoryOf: () => "base_salary",
    });

    expect(flags.map((f) => f.type)).toContain("base_rate_change");
  });

  /**
   * Without the option the vocabulary decides, and it does not know the
   * heading — so there is no base pay on either side and no base movement to
   * report. This is the behaviour every pure test in this file relies on, and
   * it is why the default has to stay `classifyComponent`.
   */
  it("finds no base movement without the option, because the heading is unknown", () => {
    const { current, previous } = withUnknownHeading(5000, 7500);
    const flags = detectAnomalies(current, previous, outputFor(5000, 7500));

    expect(flags.map((f) => f.type)).not.toContain("base_rate_change");
  });

  /**
   * The 479 "fell 100.0%" warnings in one sentence: base computed from
   * components the vocabulary recognised, a period in which the employee took
   * no leave, and the whole of their base apparently gone.
   */
  it("does not report a 100% fall when only the unrecognised heading is paid", () => {
    const paidLeaveThenNot = {
      current: {
        externalId: "E2",
        name: "Sam",
        department: null,
        components: { "Wellness Stipend": 4000, "PTO Pay": 0 },
        grossSalary: 4000,
        netSalary: 4000,
      },
      previous: {
        externalId: "E2",
        name: "Sam",
        department: null,
        components: { "Wellness Stipend": 3200, "PTO Pay": 800 },
        grossSalary: 4000,
        netSalary: 4000,
      },
    };
    const output = {
      ...outputFor(4000, 4000),
      employeeExternalId: "E2",
      employeeName: "Sam",
      status: "unchanged" as const,
      currentComponents: paidLeaveThenNot.current.components,
      previousComponents: paidLeaveThenNot.previous.components,
      componentDeltas: [
        {
          component: "Wellness Stipend",
          previousValue: 3200,
          currentValue: 4000,
          absoluteDiff: 800,
          percentageDiff: 25,
        },
        {
          component: "PTO Pay",
          previousValue: 800,
          currentValue: 0,
          absoluteDiff: -800,
          percentageDiff: -100,
        },
      ],
    };

    const honoured = detectAnomalies(paidLeaveThenNot.current, paidLeaveThenNot.previous, output, {
      categoryOf: () => "base_salary",
    });
    expect(honoured.map((f) => f.description).join(" ")).not.toContain("100.0%");
  });
});

/**
 * **Review PR 5.7: tell a rate change from an hours change, and name a
 * doubled payment.**
 *
 * The rule compared base **pay**, so for hourly staff an hours change and a
 * mistyped rate looked identical, and the two real Australian mistakes it does
 * catch were worded like noise: "Base pay rose 38.7%, from 7656.999999999999
 * to 10621" for a rate keyed 64.50 instead of 46.50, and "Base pay rose
 * 100.0%" for a month's salary paid twice.
 */
describe("PR 5.7: the rate, the pay, or the duplicate", () => {
  const hourly = (hours: number, earnings: number, extra: Record<string, number> = {}) => ({
    "Regular Hours": hours,
    "Regular Earnings": earnings,
    ...extra,
  });

  const pair = (current: Record<string, number>, previous: Record<string, number>) =>
    makeComparison({ currentComponents: current, previousComponents: previous });

  /** With an hours column, the rate is what is reported — not the pay. */
  it("reports a rate move on similar hours, naming both rates", () => {
    const current = hourly(80, 2528);
    const previous = hourly(80, 2080);
    const flags = detectAnomalies(
      rec(current, 2528, 2000),
      rec(previous, 2080, 1700),
      pair(current, previous),
    );

    const flag = flags.find((f) => f.type === "base_rate_change");
    expect(flag?.description).toBe(
      "Hourly rate rose 21.5%, from 26.00 to 31.60, on similar hours (80 against 80).",
    );
  });

  /**
   * **The acceptance that matters most.** PO-0313's final period is half PTO:
   * base ÷ regular hours reads 52.67 an hour against a real 31.60, a 66.7%
   * "rise" on a period where nothing about the rate changed. 780 US
   * employee-pairs read that way.
   */
  it("says nothing when only the hours moved", () => {
    const current = hourly(72, 2275.2, { "PTO Pay": 1516.8 });
    const previous = hourly(80, 2528, { "PTO Pay": 0 });
    const flags = detectAnomalies(
      rec(current, 3792, 3000),
      rec(previous, 2528, 2000),
      pair(current, previous),
    );

    expect(types(flags)).not.toContain("base_rate_change");
  });

  /**
   * Without an hours column the base-pay rule stays, and says the two things
   * that would explain the movement without a rate: the FTE and the leave.
   */
  it("keeps the base-pay rule where there are no hours, with the FTE and the leave", () => {
    const current = { "Ordinary Hours": 10621 };
    const previous = { "Ordinary Hours": 7657 };
    const flags = detectAnomalies(
      { ...rec(current, 10621, 8000), fte: 1 },
      { ...rec(previous, 7657, 6000), fte: 1 },
      pair(current, previous),
    );

    const flag = flags.find((f) => f.type === "base_rate_change");
    expect(flag?.description).toBe(
      "Base pay rose 38.7%, from 7,657.00 to 10,621.00, with FTE unchanged at 1.0 and " +
        "no leave in either period.",
    );
    // No raw float: 10621 - 7657 is 2963.9999999999995 in binary.
    expect(flag?.description).not.toMatch(/\d{6,}/);
  });

  it("names an FTE change rather than implying a rate", () => {
    const current = { Salary: 2500 };
    const previous = { Salary: 5000 };
    const flags = detectAnomalies(
      { ...rec(current, 2500, 2000), fte: 0.5 },
      { ...rec(previous, 5000, 4000), fte: 1 },
      pair(current, previous),
    );

    expect(flags.find((f) => f.type === "base_rate_change")?.description).toContain(
      "with FTE moving from 1.0 to 0.5",
    );
  });

  it("prints the amounts through the formatter it was given", () => {
    const current = { Salary: 7000 };
    const previous = { Salary: 5000 };
    const flags = detectAnomalies(
      rec(current, 7000, 6000),
      rec(previous, 5000, 4000),
      pair(current, previous),
      { formatMoney: (amount) => `AUD ${amount.toFixed(2)}` },
    );

    expect(flags.find((f) => f.type === "base_rate_change")?.description).toContain(
      "from AUD 5000.00 to AUD 7000.00",
    );
  });

  /**
   * **AU mistake 5: a month's salary paid twice.** 13,173.33 becomes
   * 26,346.66, which is exactly twice the median of the months before it.
   */
  it("raises a critical duplicate payment for an exact doubling", () => {
    const current = { Salary: 26346.66 };
    const previous = { Salary: 13173.33 };
    const flags = detectAnomalies(
      { ...rec(current, 26346.66, 20000), fte: 1 },
      { ...rec(previous, 13173.33, 10000), fte: 1 },
      pair(current, previous),
      { basePayHistory: [13173.33, 13173.33, 13173.33] },
    );

    const flag = flags.find((f) => f.type === "possible_duplicate_payment");
    expect(flag?.severity).toBe("critical");
    expect(flag?.description).toBe(
      "Possible duplicate payment: base pay of 26,346.66 is exactly 2x the median of " +
        "13,173.33 across this employee's 4 earlier periods, with no FTE or rate change.",
    );

    // One account of the movement, not two: the duplicate outranks the
    // base-pay rule, which would also have fired at 100%.
    expect(types(flags)).not.toContain("base_rate_change");
  });

  it("finds a trebling too", () => {
    const current = { Salary: 15000 };
    const previous = { Salary: 5000 };
    const flags = detectAnomalies(
      rec(current, 15000, 12000),
      rec(previous, 5000, 4000),
      pair(current, previous),
      { basePayHistory: [5000, 5000] },
    );
    expect(flags.find((f) => f.type === "possible_duplicate_payment")?.description).toContain(
      "exactly 3x",
    );
  });

  /**
   * **PO-0402's first full period.** He goes from 870.00 to 1,740.00 — exactly
   * 2x — because his first period was a half period. With the pair supplying
   * one sample and no history behind it, the rule cannot reach two samples and
   * stays silent, without needing to know what a part period is.
   */
  it("skips an employee's first full period", () => {
    const current = { Salary: 1740 };
    const previous = { Salary: 870 };
    const flags = detectAnomalies(
      rec(current, 1740, 1500),
      rec(previous, 870, 800),
      pair(current, previous),
    );
    expect(types(flags)).not.toContain("possible_duplicate_payment");
    // The base-pay rule still has its say, because nothing more precise did.
    expect(types(flags)).toContain("base_rate_change");
  });

  it("stays silent when a doubled FTE explains the doubling", () => {
    const current = { Salary: 10000 };
    const previous = { Salary: 5000 };
    const flags = detectAnomalies(
      { ...rec(current, 10000, 8000), fte: 1 },
      { ...rec(previous, 5000, 4000), fte: 0.5 },
      pair(current, previous),
      { basePayHistory: [5000, 5000] },
    );
    expect(types(flags)).not.toContain("possible_duplicate_payment");
  });

  it("stays silent when the hourly rate doubled, which is the other rule", () => {
    const current = hourly(80, 5000);
    const previous = hourly(80, 2500);
    const flags = detectAnomalies(
      rec(current, 5000, 4000),
      rec(previous, 2500, 2000),
      pair(current, previous),
      { basePayHistory: [2500, 2500] },
    );
    expect(types(flags)).not.toContain("possible_duplicate_payment");
    expect(flags.find((f) => f.type === "base_rate_change")?.description).toContain(
      "Hourly rate rose 100.0%",
    );
  });

  it("does not call an ordinary rise a duplicate", () => {
    const current = { Salary: 5500 };
    const previous = { Salary: 5000 };
    const flags = detectAnomalies(
      rec(current, 5500, 4500),
      rec(previous, 5000, 4000),
      pair(current, previous),
      { basePayHistory: [5000, 5000, 5000] },
    );
    expect(types(flags)).not.toContain("possible_duplicate_payment");
  });
});

/**
 * **A part period must not count towards "exactly twice the usual".**
 *
 * The median the duplicate rule tests against is a median of *months*. A
 * starter's first short month is a fraction of one, and leaving it in is how
 * an ordinary new starter reached a critical: two working days in the first
 * month and twenty-one in the second sum to the twenty-three of the third, so
 * the third is exactly twice their mean.
 *
 * The callers keep part periods out of `basePayHistory`; this file keeps them
 * out of the previous side, which joins the sample inside the detector.
 */
describe("checkDuplicatePayment: a part period is not a sample", () => {
  const september = { start: "2024-09-01", end: "2024-09-30" };
  const october = { start: "2024-10-01", end: "2024-10-31" };

  /** 21 of 23 days in the previous month, then a full month at the same rate. */
  const partPrevious = { Salary: 2100 };
  const fullCurrent = { Salary: 2300 };

  const pairOf = (current: Record<string, number>, previous: Record<string, number>) =>
    makeComparison({ currentComponents: current, previousComponents: previous });

  it("stays silent when the previous period holds the hire date", () => {
    // Sample without the exclusion: [2100, 2500] -> median 2300, and the
    // current month is 2300. Exactly 1x is no multiple, so make the arithmetic
    // the real one: the part month plus the full month equals this month.
    const current = { Salary: 4600 };
    const flags = detectAnomalies(
      { ...rec(current, 4600, 3600), fte: 1, hireDate: "2024-09-10" },
      { ...rec(partPrevious, 2100, 1700), fte: 1, hireDate: "2024-09-10" },
      pairOf(current, partPrevious),
      {
        basePayHistory: [2500],
        currentPeriod: october,
        previousPeriod: september,
      },
    );

    // [2100 (part, excluded), 2500] -> one sample -> the rule does not fire.
    expect(types(flags)).not.toContain("possible_duplicate_payment");

    /**
     * **And the same inputs without the window still fire**, which is what
     * makes the assertion above mean something. Without this, a later change
     * that silenced the rule for an unrelated reason would leave the test
     * green while proving nothing.
     */
    const unguarded = detectAnomalies(
      { ...rec(current, 4600, 3600), fte: 1, hireDate: "2024-09-10" },
      { ...rec(partPrevious, 2100, 1700), fte: 1, hireDate: "2024-09-10" },
      pairOf(current, partPrevious),
      { basePayHistory: [2500] },
    );
    // [2100, 2500] -> median 2300 -> 4,600 is exactly 2x it.
    expect(types(unguarded)).toContain("possible_duplicate_payment");
  });

  it("still raises the critical on a genuine doubling after full periods", () => {
    // The same shape with nothing short in it: three full periods behind a
    // month paid twice. The exclusion must not have blunted the rule.
    const current = { Salary: 5000 };
    const previous = { Salary: 2500 };
    const flags = detectAnomalies(
      { ...rec(current, 5000, 4000), fte: 1, hireDate: "2021-03-01" },
      { ...rec(previous, 2500, 2000), fte: 1, hireDate: "2021-03-01" },
      pairOf(current, previous),
      {
        basePayHistory: [2500, 2500, 2500],
        currentPeriod: october,
        previousPeriod: september,
      },
    );

    const flag = flags.find((f) => f.type === "possible_duplicate_payment");
    expect(flag?.severity).toBe("critical");
    expect(flag?.description).toContain("exactly 2x");
  });

  it("keeps the previous side when no window says it is a part period", () => {
    // A company that mapped no dates, or a caller that passes no windows, gets
    // the rule exactly as it was. Stated so the contract is visible: the
    // exclusion is evidence-driven, never inferred from a short-looking month.
    const current = { Salary: 5000 };
    const previous = { Salary: 2500 };
    const flags = detectAnomalies(
      { ...rec(current, 5000, 4000), fte: 1 },
      { ...rec(previous, 2500, 2000), fte: 1 },
      pairOf(current, previous),
      { basePayHistory: [2500] },
    );

    expect(types(flags)).toContain("possible_duplicate_payment");
  });
});
