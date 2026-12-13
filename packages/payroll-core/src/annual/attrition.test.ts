import { describe, expect, it } from "vitest";
import { leaverTypeOf, tenureMonths } from "./attrition";

describe("why an employment ended", () => {
  it("infers an involuntary exit from the final pay", () => {
    expect(leaverTypeOf({ finalPayKeys: ["Payment in Lieu of Notice", "Ordinary Hours"] })).toBe(
      "involuntary_inferred",
    );
    expect(leaverTypeOf({ finalPayKeys: ["Redundancy Payment"] })).toBe("involuntary_inferred");
    expect(leaverTypeOf({ finalPayKeys: ["Severance Pay"] })).toBe("involuntary_inferred");
  });

  it("says 'voluntary or unknown' rather than 'voluntary'", () => {
    // Nothing on a register without a termination-reason column says the
    // employee chose to go. It says only that the final pay held nothing
    // marking an employer-ended exit.
    expect(leaverTypeOf({ finalPayKeys: ["Ordinary Hours", "Annual Leave"] })).toBe(
      "voluntary_or_unknown",
    );
    expect(leaverTypeOf({ finalPayKeys: [] })).toBe("voluntary_or_unknown");
    expect(leaverTypeOf({})).toBe("voluntary_or_unknown");
  });

  it("does not read a termination payment as involuntary", () => {
    // Paid on every exit, voluntary ones included: matching it would call
    // every leaver involuntary.
    expect(leaverTypeOf({ finalPayKeys: ["Employment Termination Payment"] })).toBe(
      "voluntary_or_unknown",
    );
    expect(leaverTypeOf({ finalPayKeys: ["Unused Annual Leave on Termination"] })).toBe(
      "voluntary_or_unknown",
    );
  });

  /**
   * **A stated reason beats a guess from a component key**, and no sample
   * register maps a termination-reason column — so this is the only place the
   * override is exercised.
   */
  it("lets a mapped termination reason override the inference, both ways", () => {
    expect(
      leaverTypeOf({
        finalPayKeys: ["Payment in Lieu of Notice"],
        terminationReason: "Resigned",
      }),
    ).toBe("voluntary");

    expect(
      leaverTypeOf({ finalPayKeys: ["Ordinary Hours"], terminationReason: "Redundancy" }),
    ).toBe("involuntary");

    // A reason nobody can place falls back to the inference rather than
    // being treated as either answer.
    expect(
      leaverTypeOf({ finalPayKeys: ["Severance Pay"], terminationReason: "Other" }),
    ).toBe("involuntary_inferred");
    expect(leaverTypeOf({ finalPayKeys: ["Ordinary Hours"], terminationReason: "   " })).toBe(
      "voluntary_or_unknown",
    );
  });
});

describe("tenure in completed calendar months", () => {
  it("counts a month on the day of the month it completes", () => {
    expect(tenureMonths("2026-01-31", "2026-02-28")).toBe(0);
    expect(tenureMonths("2026-01-31", "2026-03-31")).toBe(2);
    expect(tenureMonths("2021-04-12", "2026-09-18")).toBe(65);
  });

  it("does not round a part-month up into service", () => {
    // Eleven months and three weeks is not a year.
    expect(tenureMonths("2026-01-01", "2026-12-24")).toBe(11);
    expect(tenureMonths("2026-01-01", "2027-01-01")).toBe(12);
  });

  it("answers null rather than a negative tenure or a guess", () => {
    expect(tenureMonths(null, "2027-01-01")).toBeNull();
    expect(tenureMonths("2027-01-01", null)).toBeNull();
    expect(tenureMonths("2027-06-01", "2026-06-01")).toBeNull();
  });
});
