import { describe, it, expect } from "vitest";
import {
  addBusinessDays,
  superDueDate,
  USUAL_PERIOD_BUSINESS_DAYS,
  EXTENDED_PERIOD_BUSINESS_DAYS,
} from "./due-date";

/**
 * **Review PR 5.8: with no pay date stored there is no due date either.**
 *
 * `docs/AU_PAYROLL_SPEC.md` section 4.2 starts the clock on the day the
 * employee is paid, counts seven **business** days, and defines a business day
 * as excluding weekends and whole-of-State public holidays. Clarivo has no
 * holiday calendar, so every date here is the earliest the window can close and
 * every sentence says so.
 */

describe("addBusinessDays", () => {
  /** Friday 31 July 2026 + 7 business days = Tuesday 11 August. */
  it("steps over both weekends", () => {
    expect(addBusinessDays("2026-07-31", 7)).toBe("2026-08-11");
  });

  it("counts from a Monday without skipping the first day", () => {
    // Mon 3 Aug: Tue 4, Wed 5, Thu 6, Fri 7, Mon 10, Tue 11, Wed 12.
    expect(addBusinessDays("2026-08-03", 7)).toBe("2026-08-12");
  });

  /**
   * A Saturday pay date is unusual but real, and the count still starts the
   * day after: the Act says business days **after** the QE day, so the QE day
   * itself is never counted whatever day it falls on.
   */
  it("starts the day after a weekend pay date", () => {
    expect(addBusinessDays("2026-08-01", 1)).toBe("2026-08-03");
    expect(addBusinessDays("2026-08-02", 1)).toBe("2026-08-03");
  });

  it("crosses a month and a year end", () => {
    expect(addBusinessDays("2026-12-24", 7)).toBe("2027-01-04");
  });

  it("returns the date itself for no days, and null for a date it cannot read", () => {
    expect(addBusinessDays("2026-08-03", 0)).toBe("2026-08-03");
    expect(addBusinessDays("3 August 2026", 7)).toBeNull();
    expect(addBusinessDays("2026-8-3", 7)).toBeNull();
  });

  /**
   * **UTC throughout.** Stepping a calendar date through a local-time `Date`
   * is how a date lands a day out for half the year, and this repo runs its
   * tests in whatever zone the machine is in.
   */
  it("does not drift with the local time zone", () => {
    expect(addBusinessDays("2026-10-04", 1)).toBe("2026-10-05");
    expect(addBusinessDays("2027-04-04", 1)).toBe("2027-04-05");
  });
});

describe("superDueDate", () => {
  it("reports the usual and the extended period from the pay date", () => {
    const due = superDueDate("2026-07-31");

    expect(due?.payDate).toBe("2026-07-31");
    expect(due?.dueDate).toBe("2026-08-11");
    expect(due?.extendedDueDate).toBe("2026-08-28");
  });

  /**
   * **The qualification is not optional.** A date computed without holidays is
   * the earliest the window can close, and a reader who takes it as the
   * deadline has three fewer days than they think in a week containing a
   * whole-of-State holiday.
   */
  it("says the date is the earliest, and why", () => {
    const due = superDueDate("2026-07-31");

    expect(due?.message).toContain("2026-08-11 at the earliest");
    expect(due?.message).toContain("no public-holiday calendar");
    expect(due?.message).toContain("received by the fund");
  });

  /** It never writes the sentence section 8 forbids. */
  it("does not say anything was paid late", () => {
    // Not `/late/`: the message says a holiday moves the date **later**, which
    // is the qualification rather than a verdict.
    expect(superDueDate("2026-07-31")?.message).not.toMatch(
      /paid late|was late|overdue|breach|penalty/i,
    );
  });

  /**
   * No pay date is the normal case for every period uploaded before 5.8, and
   * it has to read as "not known" rather than as a date.
   */
  it("returns null without a pay date", () => {
    expect(superDueDate(null)).toBeNull();
    expect(superDueDate(undefined)).toBeNull();
    expect(superDueDate("")).toBeNull();
    expect(superDueDate("not a date")).toBeNull();
  });

  it("uses the periods the Act defines", () => {
    expect(USUAL_PERIOD_BUSINESS_DAYS).toBe(7);
    expect(EXTENDED_PERIOD_BUSINESS_DAYS).toBe(20);
  });
});
