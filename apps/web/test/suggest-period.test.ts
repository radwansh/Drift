import { describe, it, expect } from "vitest";
import {
  datesFromFilename,
  suggestNextPeriod,
} from "@/components/payroll-periods/suggest-period";

/**
 * **Review PR 12.4: the wizard proposes, instead of asking four times.**
 *
 * It opened on four empty date boxes every time, on a company that has uploaded
 * 47 consecutive fortnights. Four empty boxes are four chances to type the wrong
 * one, and the dates decide which slot a register lands on.
 */

describe("the next period", () => {
  it("proposes the fortnight after the US year's last one", () => {
    const next = suggestNextPeriod([
      { periodType: "bi_weekly", periodStart: "2026-06-14", periodEnd: "2026-06-27" },
    ]);
    expect(next?.periodType).toBe("bi_weekly");
    expect(next?.periodStart).toBe("2026-06-28");
    expect(next?.periodEnd).toBe("2026-07-11");
  });

  it("keeps a 26th-to-25th monthly payroll on its own dates", () => {
    // Adding the 31-day span would give 26 Jan – 25 Feb only by accident, and
    // February's span is 28 — so the month is added to each end, not the days.
    const next = suggestNextPeriod([
      { periodType: "monthly", periodStart: "2026-12-26", periodEnd: "2027-01-25" },
    ]);
    expect(next?.periodStart).toBe("2027-01-26");
    expect(next?.periodEnd).toBe("2027-02-25");
  });

  it("keeps a last-day-of-month payroll on the last day", () => {
    const next = suggestNextPeriod([
      { periodType: "monthly", periodStart: "2027-01-01", periodEnd: "2027-01-31" },
    ]);
    expect(next?.periodStart).toBe("2027-02-01");
    // 31 Jan + 1 month is 28 Feb, not 3 March.
    expect(next?.periodEnd).toBe("2027-02-28");
  });

  it("follows the uploads, not the declaration, when they disagree", () => {
    // A company that says "monthly" and uploads fortnights is paying
    // fortnightly, and the next file will be a fortnight.
    const next = suggestNextPeriod(
      [{ periodType: "bi_weekly", periodStart: "2026-06-14", periodEnd: "2026-06-27" }],
      "monthly",
    );
    expect(next?.periodType).toBe("bi_weekly");
    expect(next?.basis).toContain("last upload");
  });

  it("falls back to the declared frequency with nothing uploaded", () => {
    const next = suggestNextPeriod([], "monthly");
    expect(next?.periodType).toBe("monthly");
    expect(next?.basis).toContain("pay frequency");
  });

  it("proposes nothing at all when it knows nothing", () => {
    // An invented date is worse than an empty box.
    expect(suggestNextPeriod([])).toBeNull();
    expect(suggestNextPeriod([], null)).toBeNull();
  });

  it("takes the latest upload, not the last one in the array", () => {
    const next = suggestNextPeriod([
      { periodType: "monthly", periodStart: "2027-02-01", periodEnd: "2027-02-28" },
      { periodType: "monthly", periodStart: "2027-01-01", periodEnd: "2027-01-31" },
    ]);
    expect(next?.periodStart).toBe("2027-03-01");
  });
});

describe("dates from a file name", () => {
  it("reads payroll_june_2026.csv", () => {
    expect(datesFromFilename("payroll_june_2026.csv")).toEqual({
      periodStart: "2026-06-01",
      periodEnd: "2026-06-30",
      periodType: "monthly",
    });
  });

  it("reads an explicit range", () => {
    expect(datesFromFilename("2026-02-22_to_2026-03-07.csv")).toEqual({
      periodStart: "2026-02-22",
      periodEnd: "2026-03-07",
    });
  });

  it("reads a short month name", () => {
    expect(datesFromFilename("jun-2026-payroll.xlsx")?.periodStart).toBe("2026-06-01");
  });

  it("reads a year and month with no day", () => {
    expect(datesFromFilename("payroll-2026-06.xlsx")).toEqual({
      periodStart: "2026-06-01",
      periodEnd: "2026-06-30",
      periodType: "monthly",
    });
  });

  it("handles February's length", () => {
    expect(datesFromFilename("payroll_february_2028.csv")?.periodEnd).toBe("2028-02-29");
    expect(datesFromFilename("payroll_february_2027.csv")?.periodEnd).toBe("2027-02-28");
  });

  it("returns nothing rather than half a pair", () => {
    // Half a date pair in the form is worse than none: the other half still has
    // to be noticed.
    expect(datesFromFilename("payroll_june.csv")).toBeNull();
    expect(datesFromFilename("final-export.csv")).toBeNull();
    expect(datesFromFilename("employees.xlsx")).toBeNull();
  });

  it("refuses a range that runs backwards", () => {
    expect(datesFromFilename("2026-03-07_to_2026-02-22.csv")).toBeNull();
  });

  it("refuses an impossible date", () => {
    expect(datesFromFilename("2026-02-30_to_2026-03-07.csv")).toBeNull();
  });

  it("is not fooled by a word that contains a month", () => {
    // "marchive" is not March. Nor is the "may" in "maybe".
    expect(datesFromFilename("marchive_2026.csv")).toBeNull();
  });
});
