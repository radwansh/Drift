import { describe, it, expect } from "vitest";
import {
  selectSmallGroups,
  normaliseMinGroupSize,
  DEFAULT_MIN_GROUP_SIZE,
  SMALL_TEAMS_LABEL,
} from "./small-groups";

/**
 * The two years in `samples/`, by the figures the real pipeline produces. They
 * are the acceptance for review PR 13, and they are deliberately different
 * cases: Australia's small departments reach the minimum between themselves,
 * where the US has to borrow its next smallest.
 */
const AU = [
  { department: "Management", headcount: 1 },
  { department: "Safety & Quality", headcount: 2 },
  { department: "Finance & Admin", headcount: 3 },
  { department: "Plant & Equipment", headcount: 6.17 },
  { department: "Project Delivery", headcount: 10.75 },
  { department: "Site Operations", headcount: 25.17 },
];

const US = [
  { department: "Executive", headcount: 1 },
  { department: "Operations", headcount: 3 },
  { department: "Finance & HR", headcount: 3.86 },
  { department: "Customer Service", headcount: 5.45 },
  { department: "Transport", headcount: 5.86 },
  { department: "Sales", headcount: 6 },
  { department: "Warehouse", headcount: 18.23 },
];

describe("selectSmallGroups", () => {
  it("merges the Australian year's two smallest and stops there", () => {
    const sel = selectSmallGroups(AU, 3);
    // Management 1 + Safety & Quality 2 = 3, which reaches the minimum, so
    // Finance & Admin stays its own row at exactly 3.
    expect(sel?.departments).toEqual(["Management", "Safety & Quality"]);
    expect(sel?.headcount).toBe(3);
    expect(sel?.belowMinimum).toBe(false);
  });

  it("borrows the next smallest for the US year", () => {
    const sel = selectSmallGroups(US, 3);
    // Executive is the only department under 3, and a group of one person
    // labelled "several" is the thing this exists to prevent. Operations is the
    // next smallest, so the group is the two of them.
    expect(sel?.departments).toEqual(["Executive", "Operations"]);
    expect(sel?.headcount).toBe(4);
    expect(sel?.belowMinimum).toBe(false);
  });

  it("leaves a company with no small department alone", () => {
    expect(selectSmallGroups(US.filter((d) => d.headcount >= 3), 3)).toBeNull();
    // And the same list under a minimum of 1 — "no suppression".
    expect(selectSmallGroups(AU, 1)).toBeNull();
  });

  it("treats the minimum itself as big enough", () => {
    // A minimum of 3 says three people are enough; it does not say four are.
    const sel = selectSmallGroups(
      [
        { department: "A", headcount: 3 },
        { department: "B", headcount: 3 },
      ],
      3,
    );
    expect(sel).toBeNull();
  });

  it("never returns a group of one", () => {
    // One department, one person. The row *is* the company total, so merging
    // cannot hide it and relabelling it would only mislead.
    expect(selectSmallGroups([{ department: "Everyone", headcount: 1 }], 3)).toBeNull();
  });

  it("publishes a group that cannot reach the minimum, and says so", () => {
    // Two one-person departments and nothing else. The merged group is 2, under
    // the minimum — but it is still better than stating each person's pay as a
    // department figure, and dropping it would stop the table summing to the
    // company total.
    const sel = selectSmallGroups(
      [
        { department: "Admin", headcount: 1 },
        { department: "Workshop", headcount: 1 },
      ],
      3,
    );
    expect(sel?.departments).toEqual(["Admin", "Workshop"]);
    expect(sel?.headcount).toBe(2);
    expect(sel?.belowMinimum).toBe(true);
  });

  it("keeps adding until the minimum is reached", () => {
    const sel = selectSmallGroups(
      [
        { department: "A", headcount: 1 },
        { department: "B", headcount: 2 },
        { department: "C", headcount: 2 },
        { department: "D", headcount: 40 },
      ],
      10,
    );
    // 1 + 2 + 2 = 5, still under 10, so D joins and the whole company is one
    // row. That is a legitimate consequence of asking for ten.
    expect(sel?.departments).toEqual(["A", "B", "C", "D"]);
    expect(sel?.headcount).toBe(45);
    expect(sel?.belowMinimum).toBe(false);
  });

  it("breaks ties by name, so the same page renders the same twice", () => {
    const groups = [
      { department: "Zulu", headcount: 1 },
      { department: "Alpha", headcount: 1 },
      { department: "Mike", headcount: 1 },
    ];
    expect(selectSmallGroups(groups, 3)?.departments).toEqual(["Alpha", "Mike", "Zulu"]);
    expect(selectSmallGroups([...groups].reverse(), 3)?.departments).toEqual([
      "Alpha",
      "Mike",
      "Zulu",
    ]);
  });

  it("rounds the averaged headcount it reports", () => {
    const sel = selectSmallGroups(
      [
        { department: "A", headcount: 1.08 },
        { department: "B", headcount: 1.92 },
      ],
      3,
    );
    // 1.08 + 1.92 is 3.0000000000000004 in float.
    expect(sel?.headcount).toBe(3);
  });

  it("takes an empty list", () => {
    expect(selectSmallGroups([], 3)).toBeNull();
  });
});

describe("normaliseMinGroupSize", () => {
  it("clamps what a direct SQL edit could store", () => {
    // The nearest sensible minimum, never a crash and never a silent fall back
    // to "no suppression".
    expect(normaliseMinGroupSize(0)).toBe(1);
    expect(normaliseMinGroupSize(-4)).toBe(1);
    expect(normaliseMinGroupSize(1000)).toBe(100);
    expect(normaliseMinGroupSize(3.7)).toBe(3);
    expect(normaliseMinGroupSize(Number.NaN)).toBe(DEFAULT_MIN_GROUP_SIZE);
    expect(normaliseMinGroupSize(Number.POSITIVE_INFINITY)).toBe(DEFAULT_MIN_GROUP_SIZE);
  });
});

describe("the label", () => {
  it("is one string, so three callers cannot write three of them", () => {
    expect(SMALL_TEAMS_LABEL).toBe("Other (small teams)");
  });
});
