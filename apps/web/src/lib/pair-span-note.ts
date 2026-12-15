/**
 * **What to say about the space between a comparison's two periods**
 * (review PR 7.5).
 *
 * One sentence, written once, because the Dashboard and the Detailed View both
 * show it and two wordings of the same fact invite the reader to think they are
 * two different facts.
 *
 * The US comparison from 26 Jul–8 Aug to 23 Aug–5 Sep 2026 spans the one
 * fortnight nobody uploaded and read like any other: a variance covering four
 * weeks, presented as a fortnight's movement, with the missing register nowhere
 * on screen.
 */

import { z } from "zod";

const PairSpanSchema = z.object({
  sameCadence: z.boolean(),
  skipped: z.array(
    z.object({
      start: z.string(),
      end: z.string(),
      label: z.string(),
      code: z.string(),
      periodType: z.string(),
    }),
  ),
});

export type PairSpanView = z.infer<typeof PairSpanSchema>;

/**
 * `null` for a comparison stored before migration 0019, and for anything that
 * does not parse. `comparison_runs.pair_span` is a bare `jsonb`, so a stored row
 * arrives as `unknown` and is parsed rather than cast — CLAUDE.md's rule for raw
 * SQL, and the same reason `suppressComparisonDepartments` takes `unknown`.
 */
export function parsePairSpan(value: unknown): PairSpanView | null {
  const parsed = PairSpanSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The sentence, or `""` for an adjacent same-cadence pair — which is every pair
 * in the Australian year and 46 of the 47 in the US one, so silence is the
 * normal case and has to cost nothing.
 *
 * Not measured (`null`) also reads as `""`. It is never "adjacent", which would
 * be a guess about a comparison nobody checked.
 */
export function spanNoteOf(value: unknown): string {
  const span = parsePairSpan(value);
  if (!span) return "";

  if (!span.sameCadence) {
    // No shared slot calendar, so there is nothing to count: the warning says
    // what is wrong instead of reporting a measurement it cannot make.
    return "These two periods are different cadences, so the movement is not a like-for-like comparison.";
  }

  if (span.skipped.length === 0) return "";

  const names = span.skipped.map((slot) => slot.label).join(", ");
  return span.skipped.length === 1
    ? `Spans ${names}, which has not been uploaded.`
    : `Spans ${span.skipped.length} periods that have not been uploaded: ${names}.`;
}
