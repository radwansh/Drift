import { describe, it, expect } from "vitest";
import { runComparison } from "./comparator";
import { detectLifeEvent, lifeEventNote, terminationPayKeys } from "./life-events";
import type { EmployeeRecord } from "./types";

/**
 * Life events, and the five statuses they are kept separate from (PR 6.4).
 *
 * The cases are the Australian year's, reduced to two registers each: Kieran
 * Doyle's final June, the three March redundancies, Ella Whitford's first full
 * November, and a recycled id inside one consecutive pair.
 */

const FEB = { start: "2027-02-01", end: "2027-02-28" };
const MAR = { start: "2027-03-01", end: "2027-03-31" };

const rec = (over: Partial<EmployeeRecord> = {}): EmployeeRecord => ({
  externalId: "QH-1001",
  name: "Ada Byron",
  department: "Site Operations",
  components: { "Ordinary Hours": 6000 },
  grossSalary: 6000,
  netSalary: 4500,
  hireDate: "2024-01-08",
  terminationDate: null,
  ...over,
});

describe("leaving", () => {
  it("is the period the termination date falls in", () => {
    const result = detectLifeEvent(
      {
        current: rec({ terminationDate: "2027-03-25" }),
        previous: rec(),
      },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBe("leaving");
    expect(result.leftInPeriod).toBe(true);
  });

  /**
   * `departed` means "absent from the current register", so it can only ever
   * notice the period **after** the final pay. May→June 2027 reported 0
   * departures with Kieran Doyle's termination dated 11 June on his own row.
   */
  it("is found in the month of the final pay, which 'departed' cannot be", () => {
    const { results, summary } = runComparison(
      [rec({ terminationDate: "2027-03-11", netSalary: 2000 })],
      [rec()],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(results[0]?.lifeEvent).toBe("leaving");
    expect(summary.leftByDate).toBe(1);
    // The five statuses are untouched: he is still in the register, so he is a
    // decrease and not "departed".
    expect(results[0]?.status).toBe("decreased");
    expect(summary.departedEmployees).toBe(0);
  });

  it("is found from termination pay even with no date mapped", () => {
    const result = detectLifeEvent(
      {
        current: rec({
          terminationDate: null,
          components: {
            "Ordinary Hours": 1500,
            "Unused Annual Leave on Termination": 4454.64,
          },
        }),
        previous: rec(),
      },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBe("leaving");
    expect(result.terminationKeys).toEqual([
      { key: "Unused Annual Leave on Termination", value: 4454.64 },
    ]);
  });

  it("names the leaving money in the note", () => {
    const result = detectLifeEvent(
      {
        current: rec({
          components: { "Unused Annual Leave on Termination": 4454.64 },
          terminationDate: "2027-03-25",
        }),
        previous: rec(),
      },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(lifeEventNote(result)).toBe(
      "Final pay includes Unused Annual Leave on Termination 4,454.64.",
    );
  });

  it("does not read a retro payment as leaving money", () => {
    // `other_earning` would catch this; the classifier **rule** does not.
    expect(terminationPayKeys(rec({ components: { "Retro Adjustment": 300 } }))).toEqual([]);
  });
});

describe("first full period", () => {
  /**
   * Ella Whitford and Nathan Bose started part-way through October, so
   * November is up 15.8% and 46.7% — the payroll working correctly.
   */
  it("is a hire date in the previous period", () => {
    const result = detectLifeEvent(
      { current: rec({ hireDate: "2027-02-12" }), previous: rec({ hireDate: "2027-02-12" }) },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBe("first_full_period");
  });

  it("is not a hire date in the current period, which is a joiner", () => {
    const result = detectLifeEvent(
      { current: rec({ hireDate: "2027-03-02" }), previous: null },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBeNull();
    expect(result.joinedInPeriod).toBe(true);
  });

  it("explains the movement rather than reporting it", () => {
    const { results } = runComparison(
      [rec({ hireDate: "2027-02-12", netSalary: 4500 })],
      [rec({ hireDate: "2027-02-12", netSalary: 2100 })],
      { currentPeriod: MAR, previousPeriod: FEB, previousPeriodLabel: "Feb 2027" },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    const movement = flags.find((f) => f.type === "net_change_beyond_tolerance");
    expect(movement?.severity).toBe("info");
    expect(movement?.description).toBe(
      "First full period after starting part-way through Feb 2027.",
    );
  });
});

describe("a life event never hides a critical flag", () => {
  it("keeps a negative net on a leaver", () => {
    const { results } = runComparison(
      [rec({ terminationDate: "2027-03-25", netSalary: -361.33, grossSalary: 606.77 })],
      [rec()],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    expect(results[0]?.lifeEvent).toBe("leaving");
    expect(flags.find((f) => f.type === "negative_net")?.severity).toBe("critical");
  });

  /**
   * Paid in a period that begins after the termination date.
   *
   * Review PR 5.2: the sentence carries the amount, the window and the date
   * as a reader writes them, and `Ordinary Hours` is **money** on this
   * register — so it is named as worked time rather than counted as 6,000
   * hours.
   */
  it("raises paid-after-termination as critical, with the figures in it", () => {
    const { results } = runComparison(
      [rec({ terminationDate: "2027-01-20" })],
      [rec({ terminationDate: "2027-01-20" })],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    const flag = flags.find((f) => f.type === "paid_after_termination");
    expect(flag?.severity).toBe("critical");
    expect(flag?.description).toBe(
      "Paid 6,000.00 (Ordinary Hours) for 1\u201331 Mar 2027, after the termination date of " +
        "20 Jan 2027.",
    );
  });

  /**
   * The other half of the split: a later run carrying only a payout is a
   * warning, and the sentence says why rather than leaving the reader to
   * guess whether somebody was overpaid.
   */
  it("raises a warning when the period carries only a payout", () => {
    const { results } = runComparison(
      [
        rec({
          terminationDate: "2027-01-20",
          components: { "Unused Annual Leave on Termination": 4454.64 },
          grossSalary: 4454.64,
          netSalary: 3100,
        }),
      ],
      [rec({ terminationDate: "2027-01-20" })],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    const flag = flags.find((f) => f.type === "paid_after_termination");
    expect(flag?.severity).toBe("warning");
    expect(flag?.description).toContain("4,454.64");
    expect(flag?.description).toContain("a later run can legitimately carry");
    expect(flag?.description).toContain("Unused Annual Leave on Termination");
  });

  /** The amount is printed by the formatter the caller injects, not here. */
  it("prints the amount through the formatter it was given", () => {
    const { results } = runComparison(
      [rec({ terminationDate: "2027-01-20" })],
      [rec({ terminationDate: "2027-01-20" })],
      {
        currentPeriod: MAR,
        previousPeriod: FEB,
        formatMoney: (amount) => `AUD ${amount.toFixed(2)}`,
      },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    expect(flags.find((f) => f.type === "paid_after_termination")?.description).toContain(
      "Paid AUD 6000.00",
    );
  });

  it("does not raise it for a termination inside the period", () => {
    const { results } = runComparison(
      [rec({ terminationDate: "2027-03-25" })],
      [rec()],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    expect(flags.some((f) => f.type === "paid_after_termination")).toBe(false);
  });

  /**
   * A missing employer contribution is about a column that may not be mapped.
   * Leaving does not explain it, and it is what catches the Australian year's
   * three super mistakes.
   */
  it("keeps a mapping warning at warning", () => {
    const { results } = runComparison(
      [
        rec({
          terminationDate: "2027-03-25",
          components: { "Ordinary Hours": 6000, "Employee Social Security": -500 },
        }),
      ],
      [rec({ components: { "Ordinary Hours": 6000, "Employee Social Security": -500 } })],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    const flags = results[0]?.anomalyFlags ?? [];
    expect(flags.find((f) => f.type === "employer_contribution_missing")?.severity).toBe("warning");
  });
});

describe("a recycled id inside one consecutive pair", () => {
  /**
   * The name **and** the hire date both differ: two facts, not one. A rename
   * alone is a marriage; a changed hire date alone is a correction.
   */
  it("is reported as an id reuse rather than an increase or decrease", () => {
    const { results, summary } = runComparison(
      [rec({ name: "Mia Fonoti", hireDate: "2027-02-01", netSalary: 2988 })],
      [rec({ name: "Darren Pike", hireDate: "2021-04-12", netSalary: 3856 })],
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(results[0]?.lifeEvent).toBe("id_reused");
    expect(summary.lifeEvents.idReused).toBe(1);
    // And the pay movement between two different people is not described as a
    // pay cut.
    const movement = (results[0]?.anomalyFlags ?? []).find(
      (f) => f.type === "net_change_beyond_tolerance",
    );
    expect(movement?.severity).toBe("info");
    expect(movement?.description).toContain("different people");
  });

  it("is not triggered by a rename alone", () => {
    const result = detectLifeEvent(
      {
        current: rec({ name: "Mariam Khoury" }),
        previous: rec({ name: "Mariam Haddad" }),
      },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBeNull();
  });

  it("is not triggered by a changed hire date alone", () => {
    const result = detectLifeEvent(
      {
        current: rec({ hireDate: "2024-01-09" }),
        previous: rec({ hireDate: "2024-01-08" }),
      },
      { currentPeriod: MAR, previousPeriod: FEB },
    );

    expect(result.lifeEvent).toBeNull();
  });
});

describe("a comparison with no dates behaves as it did before", () => {
  it("finds no life event and reports the by-date counts as null", () => {
    const bare = (over: Partial<EmployeeRecord>): EmployeeRecord => {
      const { hireDate: _h, terminationDate: _t, ...rest } = rec(over);
      return rest;
    };

    const { results, summary } = runComparison(
      [bare({ netSalary: 4800 })],
      [bare({ netSalary: 4500 })],
    );

    expect(results[0]?.lifeEvent).toBeNull();
    expect(results[0]?.status).toBe("increased");
    expect(summary.joinedByDate).toBeNull();
    expect(summary.leftByDate).toBeNull();
  });
});
