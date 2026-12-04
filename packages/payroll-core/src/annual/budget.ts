import type { ExpectedSlot } from "./types";
import { roundMoney } from "./math";

/**
 * The budget, phased, with a to-date position that means something
 * (review PR 8.3).
 *
 * Three things were wrong, and the third is the one a reader notices.
 *
 * **The phasing was stored and never used.** `annual.setBudget` has written
 * `annual_budget_phasing` rows since step 25; the dialog never sent any and
 * the card never read any. So the only comparison on screen was a whole-year
 * budget against a whole-year forecast, which says nothing in March.
 *
 * **There was no to-date position at all.** A payroll owner's question in
 * month nine is "am I over or under *so far*", and the card could only answer
 * "the year will end 2% over". The two are different facts and can point
 * opposite ways.
 *
 * **"Used" and "elapsed" were measured on different populations.** `used` was
 * `bridge.actual`, the uploaded periods only; `elapsed` counted every row that
 * is not a forecast, which includes a past slot nobody uploaded and the engine
 * estimated. On US 2026 with a budget equal to the year's true cost that read
 * **85.0% used against 88.5% elapsed** — an apparent underspend of one whole
 * period, which is exactly the missing 22 August register at 152,681.76. The
 * bar invited a conclusion the data did not support. Both sides now count the
 * estimate: 88.6% against 88.5%.
 */
export type BudgetBasis = "gross" | "employer_cost" | "net";

/**
 * Where the monthly shape comes from.
 *
 * `pay_periods` is the default and the honest one: a month with three pay
 * dates costs more than a month with two, and that is arithmetic rather than a
 * judgement. `prior_year` uses last year's own cost by slot, which carries
 * real seasonality — a construction payroll is not flat across a year.
 * `custom` is whatever the company typed.
 */
export type BudgetPhasingMode = "pay_periods" | "prior_year" | "custom";

export interface BudgetBasisTotals {
  gross: number;
  net: number;
  totalEmploymentCost: number;
}

export interface BudgetComputeInput {
  amount: number;
  basis: BudgetBasis;
  /** Every slot of the year, in order. */
  expected: readonly ExpectedSlot[];
  /**
   * Slot indexes at or before the last covered slot — uploaded **or**
   * estimated. The population "used" is measured over, so the two sides of the
   * bar cannot disagree again.
   */
  elapsedSlotIndexes: readonly number[];
  /** Uploaded plus estimated, to the last elapsed slot. */
  elapsed: BudgetBasisTotals;
  fullYear: BudgetBasisTotals;
  /** Monthly phasing as stored (months 1-12). Absent or empty = the default. */
  phasing?: readonly { month: number; amount: number }[];
  /** Last year's total employment cost by slot index, for `prior_year`. */
  priorYearBySlot?: ReadonlyMap<number, number>;
  mode?: BudgetPhasingMode;
  decimals?: number;
}

export interface BudgetView {
  amount: number;
  basis: BudgetBasis;
  mode: BudgetPhasingMode;
  /** The twelve monthly figures actually used, whatever their source. */
  phasing: { month: number; amount: number }[];
  /** The phasing summed over the elapsed slots. */
  toDate: number;
  /** Uploaded plus estimated, on the basis. The numerator of `used`. */
  elapsedActual: number;
  /** `elapsedActual - toDate`: over budget is positive, as everywhere else. */
  varianceToDate: number;
  varianceToDatePct: number | null;
  /** Full-year forecast on the basis, minus the budget. */
  varianceFullYear: number;
  varianceFullYearPct: number | null;
  /** `elapsedActual / amount`, on the budget's own basis. */
  used: number | null;
  /** Elapsed slots over the year's slots. The other side of the bar. */
  elapsed: number;
}

function totalOn(totals: BudgetBasisTotals, basis: BudgetBasis): number {
  if (basis === "net") return totals.net;
  if (basis === "employer_cost") return totals.totalEmploymentCost;
  return totals.gross;
}

/** The calendar month a slot belongs to, taken from its end date. */
function monthOf(slot: ExpectedSlot): number {
  return Number(slot.end.slice(5, 7));
}

/**
 * **One weight per slot, whatever the shape.**
 *
 * Budget-to-date is the phasing summed over the slots that have elapsed, and
 * the slot is the only unit all three shapes share: a monthly figure is spread
 * across the slots of its month, a prior-year figure already is one, and the
 * default is simply 1 each. Expressing all three as slot weights is what makes
 * the default reduce **exactly** to `amount x elapsed / expected` — the figure
 * the review's acceptance asks for (4,200,000 at 23 of 26 slots is
 * 3,715,384.62) — rather than to a month-boundary approximation of it.
 *
 * A month boundary is the wrong unit for a fortnightly payroll in any case:
 * 23 elapsed slots of US 2026 end mid-November, and "summed to the last
 * covered month" would charge the whole of November, a period the company has
 * not run.
 */
function slotWeights(input: BudgetComputeInput): Map<number, number> {
  const weights = new Map<number, number>();
  const { expected, phasing, priorYearBySlot } = input;
  const mode = resolveMode(input);

  if (mode === "custom" && phasing && phasing.length > 0) {
    const byMonth = new Map(phasing.map((p) => [p.month, p.amount]));
    const slotsInMonth = new Map<number, number>();
    for (const slot of expected) {
      const m = monthOf(slot);
      slotsInMonth.set(m, (slotsInMonth.get(m) ?? 0) + 1);
    }
    for (const slot of expected) {
      const m = monthOf(slot);
      const monthAmount = byMonth.get(m);
      const count = slotsInMonth.get(m) ?? 1;
      // A month the company left out of its phasing falls back to a flat
      // slot, rather than to zero: an omission is not a statement that the
      // month costs nothing.
      weights.set(slot.index, monthAmount === undefined ? 1 : monthAmount / count);
    }
    return weights;
  }

  if (mode === "prior_year" && priorYearBySlot) {
    for (const slot of expected) weights.set(slot.index, priorYearBySlot.get(slot.index) ?? 0);
    // Last year may not cover every slot of this one. If it covers none, the
    // shape has no information in it and the default is the honest answer.
    const total = [...weights.values()].reduce((a, b) => a + b, 0);
    if (total > 0) return weights;
  }

  for (const slot of expected) weights.set(slot.index, 1);
  return weights;
}

function resolveMode(input: BudgetComputeInput): BudgetPhasingMode {
  if (input.mode) return input.mode;
  if (input.phasing && input.phasing.length > 0) return "custom";
  return "pay_periods";
}

export function computeBudgetView(input: BudgetComputeInput): BudgetView {
  const decimals = input.decimals ?? 2;
  const round = (n: number) => roundMoney(n, decimals);
  const { amount, basis, expected, elapsedSlotIndexes } = input;

  const weights = slotWeights(input);
  const totalWeight = [...weights.values()].reduce((a, b) => a + b, 0);
  const elapsedSet = new Set(elapsedSlotIndexes);
  const elapsedWeight = expected
    .filter((s) => elapsedSet.has(s.index))
    .reduce((a, s) => a + (weights.get(s.index) ?? 0), 0);

  const toDate = totalWeight > 0 ? round((amount * elapsedWeight) / totalWeight) : 0;

  /**
   * The monthly figures, for display and for the workbook. Derived from the
   * same weights, so what is shown is what was used.
   */
  const byMonth = new Map<number, number>();
  for (const slot of expected) {
    const m = monthOf(slot);
    byMonth.set(m, (byMonth.get(m) ?? 0) + (weights.get(slot.index) ?? 0));
  }
  const phasing = [...byMonth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([month, weight]) => ({
      month,
      amount: totalWeight > 0 ? round((amount * weight) / totalWeight) : 0,
    }));

  const elapsedActual = round(totalOn(input.elapsed, basis));
  const fullYearActual = round(totalOn(input.fullYear, basis));

  const varianceToDate = round(elapsedActual - toDate);
  const varianceFullYear = round(fullYearActual - amount);

  return {
    amount,
    basis,
    mode: resolveMode(input),
    phasing,
    toDate,
    elapsedActual,
    varianceToDate,
    varianceToDatePct: toDate > 0 ? (varianceToDate / toDate) * 100 : null,
    varianceFullYear,
    varianceFullYearPct: amount > 0 ? (varianceFullYear / amount) * 100 : null,
    used: amount > 0 ? elapsedActual / amount : null,
    elapsed: expected.length > 0 ? elapsedSet.size / expected.length : 0,
  };
}
