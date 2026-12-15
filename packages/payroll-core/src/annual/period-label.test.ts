import { describe, expect, it } from "vitest";
import { generateExpectedPeriods } from "./periods";
import { periodSlotLabel } from "./periods";
import { assignSlot } from "./slots";

describe("a period is named after the slot it lands on", () => {
  /**
   * Review PR 12.5. The periods list named a monthly period by its **start**
   * month, so a 26 Dec 2026 – 25 Jan 2027 payroll read "December 2026" there
   * and "Jan 2027" on the annual view.
   */
  it("names a 26 Dec – 25 Jan monthly period Jan 2027", () => {
    // **"Jan 2027", not "January 2027".** The old label was the long form, and
    // matching the annual view is the point of this change: its monthly slot
    // label is `${MONTH_NAMES[m]} ${year}`, so the two screens now read the
    // same words as well as the same month.
    expect(periodSlotLabel("monthly", "2026-12-26", "2027-01-25").label).toBe("Jan 2027");
  });

  it("agrees with assignSlot, which is the rule it applies", () => {
    const expected = generateExpectedPeriods("monthly", 2027);
    const slot = assignSlot({ periodEnd: "2027-01-25" }, "monthly", expected);

    // The slot calendar's own code for January, and the label this derives.
    expect(slot?.code).toBe("Jan");
    expect(periodSlotLabel("monthly", "2026-12-26", "2027-01-25").code).toBe("Jan");
    expect(periodSlotLabel("monthly", "2026-12-26", "2027-01-25").label).toContain("2027");
  });

  it("puts the year on a weekly label", () => {
    // "Week of Mar 02" had no year anywhere on the row, so two years of weeks
    // were indistinguishable.
    const weekly = periodSlotLabel("weekly", "2027-03-02", "2027-03-08").label;
    expect(weekly).toContain("2027");
  });

  it("takes the half-month from the half the period ends in", () => {
    expect(periodSlotLabel("bi_monthly", "2026-12-26", "2027-01-10").label).toBe("B1 Jan 2027");
    expect(periodSlotLabel("bi_monthly", "2027-01-11", "2027-01-25").label).toBe("B2 Jan 2027");
  });
});
