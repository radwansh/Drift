import { describe, it, expect } from "vitest";
import {
  detectExemptOvertime,
  flsaStatusOf,
  normaliseFlsaStatus,
} from "./exempt-overtime";
import { detectAnomalies } from "../anomaly-detector";
import type { ComparisonOutput, EmployeeRecord } from "../types";

/**
 * **Review PR 5.5: overtime paid to an employee marked Exempt.**
 *
 * PO-0106 is FLSA Exempt and was paid 1,104.48 of overtime in each of the three
 * periods ending 3, 17 and 31 October 2026. It is allowed — 29 CFR 541.604(a) —
 * and it is still worth a look, so this is a warning and never a breach.
 */
describe("normaliseFlsaStatus", () => {
  it("reads every spelling of exempt and non-exempt", () => {
    expect(normaliseFlsaStatus("Exempt")).toBe("exempt");
    expect(normaliseFlsaStatus("EXEMPT")).toBe("exempt");
    expect(normaliseFlsaStatus("FLSA Exempt")).toBe("exempt");

    expect(normaliseFlsaStatus("Non-exempt")).toBe("non_exempt");
    expect(normaliseFlsaStatus("Non Exempt")).toBe("non_exempt");
    expect(normaliseFlsaStatus("NONEXEMPT")).toBe("non_exempt");
    expect(normaliseFlsaStatus("non-exempt (hourly)")).toBe("non_exempt");
  });

  /**
   * Every spelling of non-exempt contains the word "exempt", so the order of
   * the two tests decides whether this rule flags one employee or the whole
   * hourly workforce.
   */
  it("never reads non-exempt as exempt", () => {
    for (const value of ["Non-exempt", "Non Exempt", "NONEXEMPT", "nonexempt"]) {
      expect(normaliseFlsaStatus(value)).not.toBe("exempt");
    }
  });

  it("answers unknown for a blank, a dash or anything else", () => {
    expect(normaliseFlsaStatus("")).toBe("unknown");
    expect(normaliseFlsaStatus(null)).toBe("unknown");
    expect(normaliseFlsaStatus(undefined)).toBe("unknown");
    expect(normaliseFlsaStatus("-")).toBe("unknown");
    expect(normaliseFlsaStatus("Full-time")).toBe("unknown");
  });

  /**
   * **`Pay Type` is not an exemption.** Salaried non-exempt staff are owed
   * overtime, so `Salary` must not answer `exempt` even when somebody maps that
   * column as the FLSA one.
   */
  it("does not treat Salary as exempt", () => {
    expect(normaliseFlsaStatus("Salary")).toBe("unknown");
    expect(normaliseFlsaStatus("Salaried")).toBe("unknown");
    expect(normaliseFlsaStatus("Hourly")).toBe("non_exempt");
  });
});

describe("flsaStatusOf", () => {
  it("finds the column under any of the names an admin may accept", () => {
    expect(flsaStatusOf({ "FLSA Status": "Exempt" })).toBe("exempt");
    expect(flsaStatusOf({ "Exempt Status": "Exempt" })).toBe("exempt");
    expect(flsaStatusOf({ "FLSA Classification": "Exempt" })).toBe("exempt");
  });

  it("ignores every other dimension", () => {
    expect(flsaStatusOf({ "Work State": "IL", "Pay Type": "Salary" })).toBe("unknown");
    expect(flsaStatusOf({})).toBe("unknown");
    expect(flsaStatusOf(undefined)).toBe("unknown");
  });
});

describe("detectExemptOvertime", () => {
  const row = (overrides: Partial<Parameters<typeof detectExemptOvertime>[0]> = {}) => ({
    dimensions: { "FLSA Status": "Exempt", "Work State": "IL" },
    components: { "Regular Earnings": 4423.08, "Overtime Earnings": 1104.48 },
    ...overrides,
  });

  it("raises the review's sentence, with the amount formatted", () => {
    const finding = detectExemptOvertime(row());
    expect(finding?.description).toBe(
      "Overtime of 1,104.48 paid to an employee marked Exempt. " +
        "This is allowed, but check the FLSA status and the pay item.",
    );
    expect(finding?.overtime).toBeCloseTo(1104.48, 2);
    expect(finding?.overtimeKeys).toEqual(["Overtime Earnings"]);
  });

  it("prints the amount through the formatter it was given", () => {
    const finding = detectExemptOvertime(row(), {
      formatMoney: (amount) => `USD ${amount.toFixed(2)}`,
    });
    expect(finding?.description).toContain("Overtime of USD 1104.48 paid");
  });

  it("says nothing for a non-exempt employee paid the same overtime", () => {
    expect(detectExemptOvertime(row({ dimensions: { "FLSA Status": "Non-exempt" } }))).toBeNull();
  });

  it("says nothing when the register maps no FLSA column", () => {
    expect(detectExemptOvertime(row({ dimensions: {} }))).toBeNull();
    expect(detectExemptOvertime({ components: row().components })).toBeNull();
  });

  it("says nothing when an exempt employee has no overtime", () => {
    expect(
      detectExemptOvertime(
        row({ components: { "Regular Earnings": 4423.08, "Overtime Earnings": 0 } }),
      ),
    ).toBeNull();
    expect(
      detectExemptOvertime(row({ components: { "Regular Earnings": 4423.08 } })),
    ).toBeNull();
  });

  /** A reversal is the correction, not the thing to look at. */
  it("says nothing for negative overtime", () => {
    expect(
      detectExemptOvertime(row({ components: { "Overtime Earnings": -1104.48 } })),
    ).toBeNull();
  });

  it("sums every overtime column and names them all", () => {
    const finding = detectExemptOvertime(
      row({
        components: {
          "Overtime Earnings": 1000,
          "Double Time": 200,
          "Regular Earnings": 4423.08,
        },
      }),
    );
    expect(finding?.overtime).toBeCloseTo(1200, 2);
    expect(finding?.overtimeKeys).toEqual(["Overtime Earnings", "Double Time"]);
  });

  /** The company's own answer decides, as it does in every other engine. */
  it("honours a saved category the built-in vocabulary would not give", () => {
    const finding = detectExemptOvertime(
      row({ components: { "Extra Shifts": 300 } }),
      { categoryOf: (key) => (key === "Extra Shifts" ? "overtime" : "other_earning") },
    );
    expect(finding?.overtime).toBeCloseTo(300, 2);
  });
});

/**
 * The comparison's half: the flag is raised on the **current** period alone and
 * before the pair guard, so a joiner's first period is covered too — which is
 * the period most likely to carry the wrong FLSA status.
 */
describe("the detector raises it on the current period", () => {
  const record = (overrides: Partial<EmployeeRecord> = {}): EmployeeRecord => ({
    externalId: "PO-0106",
    name: "A Person",
    department: "Operations",
    components: { "Regular Earnings": 4423.08, "Overtime Earnings": 1104.48 },
    grossSalary: 5527.56,
    netSalary: 4000,
    dimensions: { "FLSA Status": "Exempt" },
    ...overrides,
  });

  const output = (): ComparisonOutput => ({
    employeeExternalId: "PO-0106",
    employeeName: "A Person",
    department: "Operations",
    currentComponents: {},
    previousComponents: {},
    componentDeltas: [],
    currentGross: 5527.56,
    previousGross: 5527.56,
    currentNet: 4000,
    previousNet: 4000,
    grossDelta: 0,
    netDelta: 0,
    status: "unchanged",
    lifeEvent: null,
    hireDate: null,
    terminationDate: null,
    joinedInPeriod: false,
    leftInPeriod: false,
    anomalyFlags: null,
  });

  it("flags it as a warning, never a breach", () => {
    const flags = detectAnomalies(record(), record(), output());
    const flag = flags.find((f) => f.type === "exempt_overtime");
    expect(flag?.severity).toBe("warning");
    expect(flag?.description).toContain("marked Exempt");
  });

  it("flags a joiner's first period, which has no previous row", () => {
    const flags = detectAnomalies(record(), null, output());
    expect(flags.some((f) => f.type === "exempt_overtime")).toBe(true);
  });

  it("raises nothing when the register carries no FLSA column", () => {
    const flags = detectAnomalies(
      record({ dimensions: undefined }),
      record({ dimensions: undefined }),
      output(),
    );
    expect(flags.some((f) => f.type === "exempt_overtime")).toBe(false);
  });
});
