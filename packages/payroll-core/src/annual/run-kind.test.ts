import { describe, expect, it } from "vitest";
import { countSupersededUploads, dedupePeriods } from "./periods";

/**
 * Review PR 12.7. The figures are the US year's 22 Feb–7 Mar 2026 slot: a
 * regular run of 129,502.95 and a March bonus of 80,090.00 paid as its own run
 * carrying the regular period's dates, 209,592.95 together.
 */
const BASE = { periodType: "bi_weekly", periodStart: "2026-02-22", periodEnd: "2026-03-07" };

const regular = {
  ...BASE,
  id: "regular",
  createdAt: "2026-03-08T09:00:00.000Z",
  runKind: "regular",
};
const bonus = {
  ...BASE,
  id: "bonus",
  createdAt: "2026-03-09T09:00:00.000Z",
  runKind: "supplementary",
};

describe("a supplementary run carrying the regular period's dates", () => {
  it("is not superseded by it, and does not supersede it", () => {
    const kept = dedupePeriods([regular, bonus]);

    expect(kept.map((p) => p.id).sort()).toEqual(["bonus", "regular"]);
    // And no info line claiming an upload was ignored, which was the only
    // trace the dropped 129,502.95 ever left.
    expect(countSupersededUploads([regular, bonus])).toBe(0);
  });

  it("survives a later regular upload of the same dates", () => {
    const corrected = { ...regular, id: "corrected", createdAt: "2026-03-10T09:00:00.000Z" };
    const kept = dedupePeriods([regular, bonus, corrected]);

    // The correction replaces the regular run, as it always did. The bonus is
    // untouched: it is a different pay run, not an older copy of this one.
    expect(kept.map((p) => p.id).sort()).toEqual(["bonus", "corrected"]);
    expect(countSupersededUploads([regular, bonus, corrected])).toBe(1);
  });

  it("keeps two supplementary runs of the same dates", () => {
    // Two off-cycle runs in one fortnight is a real thing — a bonus and a
    // correction payment — and neither is a copy of the other.
    const second = { ...bonus, id: "bonus-2", createdAt: "2026-03-11T09:00:00.000Z" };
    expect(dedupePeriods([bonus, second]).map((p) => p.id).sort()).toEqual([
      "bonus",
      "bonus-2",
    ]);
  });
});

describe("what a replacement and a pre-0017 period do", () => {
  it("supersedes on a replacement, which is what a corrected re-upload is", () => {
    const replacement = {
      ...BASE,
      id: "replacement",
      createdAt: "2026-03-12T09:00:00.000Z",
      runKind: "replacement",
    };
    expect(dedupePeriods([regular, replacement]).map((p) => p.id)).toEqual(["replacement"]);
  });

  /**
   * **A null kind keeps the pre-0017 rule.** Every period uploaded before the
   * column existed has one, and reporting it as "regular" would be a guess —
   * but more to the point, changing how those behave would silently alter what
   * an existing year reports.
   */
  it("keeps the old newest-wins rule where no kind was recorded", () => {
    const older = { ...BASE, id: "older", createdAt: "2026-03-08T09:00:00.000Z", runKind: null };
    const newer = { ...BASE, id: "newer", createdAt: "2026-03-09T09:00:00.000Z" };

    expect(dedupePeriods([older, newer]).map((p) => p.id)).toEqual(["newer"]);
    expect(countSupersededUploads([older, newer])).toBe(1);
  });
});
