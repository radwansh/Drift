/**
 * Reading a register column's cells: what it totals, what is in it, and whether
 * it is money at all.
 *
 * Review 3.2 needs this in two places that must not disagree. The upload wizard
 * asks about a column whose total is not zero, and `validateRows` reports the
 * same column as the same question — so the arithmetic that decides "not zero",
 * the three sample values beside the picker, and the test for a text column all
 * live here once. Two copies would be two tests for "is this column empty", and
 * the wizard would eventually ask about a column the gate did not.
 *
 * Pure, like the rest of this package: cells in, a reading out.
 */

import { DEFAULT_MINOR_UNITS, roundToMinorUnits } from "./money";

export interface ColumnValueReading {
  /** Signed total of every readable number, at the currency's minor units. */
  total: number;
  /** Up to three distinct non-blank values, as the file prints them. */
  samples: string[];
  /**
   * At least one non-blank cell, and not one of them a readable number.
   *
   * A wholly blank column is **not** text: it is a pay item that was empty this
   * period, which is ordinary on a register — a commission column on a
   * bi-weekly cadence is blank in half the periods. Asking about it, or warning
   * about it, would be noise; its zero total is what excludes it instead.
   */
  isText: boolean;
}

/** How many distinct values a reading carries, to keep a message short. */
const MAX_SAMPLES = 3;

/**
 * A cell as a number, or `null` when it is blank or unreadable.
 *
 * Thousands separators, a currency symbol and surrounding space are stripped,
 * because a register exported through Excel carries all three. Deliberately
 * **not** `Number(x) || 0`: that is what the upload does when it writes a
 * component, and it is why a text column became 0.00 against every employee.
 */
export function parseColumnNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (text === "") return null;
  const stripped = text.replace(/[,$\s]/g, "");
  if (stripped === "") return null;
  const num = Number(stripped);
  return Number.isNaN(num) ? null : num;
}

export function readColumnValues(
  cells: readonly unknown[],
  decimals: number = DEFAULT_MINOR_UNITS,
): ColumnValueReading {
  const samples: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let nonBlank = 0;
  let numeric = 0;

  for (const cell of cells) {
    if (cell === null || cell === undefined) continue;
    const text = String(cell).trim();
    if (text === "") continue;
    nonBlank += 1;
    if (samples.length < MAX_SAMPLES && !seen.has(text)) {
      seen.add(text);
      samples.push(text);
    }
    const value = parseColumnNumber(cell);
    if (value !== null) {
      numeric += 1;
      total += value;
    }
  }

  return {
    total: roundToMinorUnits(total, decimals),
    samples,
    isText: nonBlank > 0 && numeric === 0,
  };
}
