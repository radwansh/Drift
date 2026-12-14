import { describe, it, expect } from "vitest";
import { comparisonAdjacency } from "@/lib/period-gaps";
import { spanNoteOf, parsePairSpan } from "@/lib/pair-span-note";

/**
 * **Review PR 7.5: say when a comparison spans a gap, and refuse a reversed
 * pair.**
 *
 * The US year is 22 of 23 elapsed fortnights, with 9–22 Aug 2026 never
 * uploaded. The comparison from 26 Jul–8 Aug to 23 Aug–5 Sep 2026 spans it and
 * read like any other.
 */

const BW = (periodStart: string, periodEnd: string) => ({
  periodType: "bi_weekly",
  periodStart,
  periodEnd,
});

describe("comparisonAdjacency", () => {
  it("names the fortnight the US pair spans", () => {
    const span = comparisonAdjacency(BW("2026-07-26", "2026-08-08"), BW("2026-08-23", "2026-09-05"));

    expect(span.reversed).toBe(false);
    expect(span.sameCadence).toBe(true);
    expect(span.skipped).toHaveLength(1);
    expect(span.skipped[0]?.start).toBe("2026-08-09");
    expect(span.skipped[0]?.end).toBe("2026-08-22");
  });

  it("reports nothing for an adjacent pair", () => {
    // 46 of the 47 US pairs and all 11 AU pairs, so silence is the normal case.
    const span = comparisonAdjacency(BW("2026-07-12", "2026-07-25"), BW("2026-07-26", "2026-08-08"));
    expect(span.skipped).toEqual([]);
    expect(spanNoteOf({ sameCadence: span.sameCadence, skipped: span.skipped })).toBe("");
  });

  it("reports a reversed pair", () => {
    const span = comparisonAdjacency(BW("2026-08-23", "2026-09-05"), BW("2026-07-26", "2026-08-08"));
    expect(span.reversed).toBe(true);
    // Nothing is measured across a reversed pair: it is refused before any
    // label is read.
    expect(span.skipped).toEqual([]);
  });

  it("treats two registers for the same dates as reversed", () => {
    // A re-upload or a supplementary run (review PR 12.7). Neither is a
    // period-on-period comparison.
    const span = comparisonAdjacency(BW("2026-07-26", "2026-08-08"), BW("2026-07-26", "2026-08-08"));
    expect(span.reversed).toBe(true);
  });

  it("reports mixed cadences without counting slots", () => {
    const span = comparisonAdjacency(
      { periodType: "monthly", periodStart: "2026-07-01", periodEnd: "2026-07-31" },
      BW("2026-08-23", "2026-09-05"),
    );
    expect(span.sameCadence).toBe(false);
    // No shared calendar to count on, so "0 skipped" would be a claim rather
    // than a measurement.
    expect(span.skipped).toEqual([]);
  });

  it("anchors the slot calendar on the company's fiscal start", () => {
    // An Australian July-start year. A monthly gap counted against a January
    // calendar would name the wrong month.
    const span = comparisonAdjacency(
      { periodType: "monthly", periodStart: "2026-07-01", periodEnd: "2026-07-31" },
      { periodType: "monthly", periodStart: "2026-09-01", periodEnd: "2026-09-30" },
      7,
    );
    expect(span.skipped).toHaveLength(1);
    expect(span.skipped[0]?.start).toBe("2026-08-01");
    expect(span.skipped[0]?.end).toBe("2026-08-31");
  });
});

describe("spanNoteOf", () => {
  it("names one missing period", () => {
    const span = comparisonAdjacency(BW("2026-07-26", "2026-08-08"), BW("2026-08-23", "2026-09-05"));
    const note = spanNoteOf({ sameCadence: true, skipped: span.skipped });
    expect(note).toContain("Spans");
    expect(note).toContain("has not been uploaded");
    // The dated label, not a code: "BW17" does not tell a reader which two
    // weeks are missing.
    expect(note).toMatch(/Aug 2026/);
  });

  it("counts several", () => {
    const span = comparisonAdjacency(BW("2026-07-26", "2026-08-08"), BW("2026-09-20", "2026-10-03"));
    const note = spanNoteOf({ sameCadence: true, skipped: span.skipped });
    expect(span.skipped.length).toBeGreaterThan(1);
    expect(note).toContain(`Spans ${span.skipped.length} periods`);
  });

  it("says nothing it has not measured", () => {
    // `null` is a comparison stored before migration 0019. It is never
    // "adjacent", which would be a guess about a pair nobody checked.
    expect(spanNoteOf(null)).toBe("");
    expect(spanNoteOf(undefined)).toBe("");
    expect(spanNoteOf({ nonsense: true })).toBe("");
    expect(parsePairSpan(null)).toBeNull();
  });

  it("warns about mixed cadences", () => {
    expect(spanNoteOf({ sameCadence: false, skipped: [] })).toContain("different cadences");
  });
});
