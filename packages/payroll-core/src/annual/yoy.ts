import type { AnnualPeriodInput, Category, ExpectedSlot, PeriodType } from "./types";
import { bridgeAggregates, type DriverAggregateSide, type DriverBridge } from "../driver-bridge";
import { generateExpectedPeriods } from "./periods";
import { fiscalYearOf } from "./fiscal";
import { groupBySlot } from "./slots";
import { pctChange, roundMoney } from "./math";
import { DEFAULT_MINOR_UNITS } from "../money";

export interface YoYMetrics {
  gross: number;
  net: number;
  employerCost: number;
  headcount: number;
  /**
   * Gross plus employer costs — what the payroll actually costs, which is the
   * figure a board asks about and the one review PR 8.4 puts on the panel.
   * Derived rather than stored, so it cannot disagree with its two parts.
   */
  totalEmploymentCost: number;
  costPerHead: number;
}

export interface YoYSlotPair {
  slotIndex: number;
  label: string;
  currentGross: number | null;
  previousGross: number | null;
}

export interface YoYResult {
  available: boolean;
  comparablePeriods: number;
  /** Like-for-like totals over slots present in both years. */
  current: YoYMetrics;
  previous: YoYMetrics;
  changePct: {
    gross: number | null;
    net: number | null;
    employerCost: number | null;
    headcount: number | null;
    totalEmploymentCost: number | null;
    costPerHead: number | null;
  };
  /** True when last year covered every slot in its calendar. */
  previousYearComplete: boolean;
  /**
   * Signed change from last year's full-year total to this year's forecast, in
   * percent. Null unless last year is complete — comparing a forecast against a
   * part-year total is meaningless.
   */
  forecastVsLastYearPct: number | null;
  /** Per-slot gross pairs for the chart's last-year reference line. */
  slotPairs: YoYSlotPair[];
  /**
   * **Why the cost moved, over the comparable slots** (review PR 9.1).
   *
   * Null when the caller supplies no category totals — the two percentages are
   * still right without it, and inventing lines from gross alone would mean
   * drawing a bridge whose only line is "everything".
   *
   * Priced per head on `current.headcount`/`previous.headcount` above, which
   * are the means of the registers' row counts. Those are the figures this
   * panel shows, and a bridge priced on a headcount the panel does not show is
   * one the reader cannot check. See `DriverAggregateSide.headcount`.
   */
  drivers: DriverBridge | null;

  // Retained for the existing UI, which reads these four directly.
  currentGross: number;
  previousGross: number;
  currentNet: number;
  previousNet: number;
}

interface SlotSnapshot {
  gross: number;
  net: number;
  employerCost: number;
  headcount: number;
  label: string;
  /** Present only when the caller supplies `categoryTotalsFor`. */
  categories?: PeriodCategoryTotals;
}

/**
 * A period's categories and keys, in the shape `buildCategoryTotals` returns
 * them. Passed in rather than computed here, because the company's own saved
 * categories live with the caller and this module must not reach for the
 * built-in classifier behind its back.
 */
export interface PeriodCategoryTotals {
  byCategory: Readonly<Partial<Record<Category, number>>>;
  byKey: Readonly<Record<string, { category: Category; total: number }>>;
}

const EMPTY_METRICS: YoYMetrics = {
  gross: 0,
  net: 0,
  employerCost: 0,
  totalEmploymentCost: 0,
  headcount: 0,
  costPerHead: 0,
};

function unavailable(): YoYResult {
  return {
    available: false,
    comparablePeriods: 0,
    current: { ...EMPTY_METRICS },
    previous: { ...EMPTY_METRICS },
    changePct: {
      gross: null,
      net: null,
      employerCost: null,
      totalEmploymentCost: null,
      headcount: null,
      costPerHead: null,
    },
    previousYearComplete: false,
    forecastVsLastYearPct: null,
    slotPairs: [],
    drivers: null,
    currentGross: 0,
    previousGross: 0,
    currentNet: 0,
    previousNet: 0,
  };
}

/**
 * Index a year's periods by slot position, using the shared slot model so a
 * payroll that does not end on a month boundary still aligns (finding C8).
 */
function snapshotBySlot(
  periods: readonly AnnualPeriodInput[],
  employerCostFor: (p: AnnualPeriodInput) => number,
  fiscalStartMonth = 1,
  categoryTotalsFor?: (p: AnnualPeriodInput) => PeriodCategoryTotals,
): { map: Map<number, SlotSnapshot>; expected: ExpectedSlot[] } {
  if (periods.length === 0) return { map: new Map(), expected: [] };

  const first = periods[0]!;
  const cadence = first.periodType as PeriodType;
  const year = fiscalYearOf(first.periodEnd, fiscalStartMonth);
  const expected = generateExpectedPeriods(cadence, year, first.periodStart, fiscalStartMonth);
  const slotted = groupBySlot(periods, cadence, expected);

  const map = new Map<number, SlotSnapshot>();
  for (const { slot, period } of slotted) {
    map.set(slot.index, {
      gross: period.gross,
      net: period.net,
      employerCost: employerCostFor(period),
      headcount: period.headcount,
      label: slot.label,
      categories: categoryTotalsFor?.(period),
    });
  }
  return { map, expected };
}

export interface YoYOptions {
  current: readonly AnnualPeriodInput[];
  previous: readonly AnnualPeriodInput[];
  /** Full-year forecast gross for this year, when one exists. */
  forecastFullYearGross?: number;
  /** Per-period employer cost, so YoY can compare employer cost too. */
  employerCostFor?: (p: AnnualPeriodInput) => number;
  /**
   * Per-period category and key totals, for the driver bridge (review PR 9.1).
   * Omitted, `drivers` is null and everything else is unchanged.
   */
  categoryTotalsFor?: (p: AnnualPeriodInput) => PeriodCategoryTotals;
  /** First month of the fiscal year (step 45); 1 = calendar year. */
  fiscalStartMonth?: number;
  /**
   * The currency's minor units (step 8a-ii). Defaults to 2. The like-for-like
   * totals are sums of period figures, so at a coarser quantum than the
   * currency's own they report a smaller year than the periods they add up.
   */
  decimals?: number;
}

/**
 * Like-for-like year-over-year, aligned by slot index.
 *
 * The headline fix (finding C10): v1 divided this year's forecast by last year's
 * total and multiplied by 100, so an unchanged payroll printed "200%" (P15) and a
 * 4.7% fall printed "95.3%". That is a ratio, not a change. It also compared
 * against a possibly incomplete last year, which flatters or punishes the number
 * depending on how much of last year was uploaded.
 */
export function computeYoY(opts: YoYOptions): YoYResult {
  const { current, previous, forecastFullYearGross } = opts;
  const decimals = opts.decimals ?? DEFAULT_MINOR_UNITS;
  const round = (value: number) => roundMoney(value, decimals);
  const employerCostFor = opts.employerCostFor ?? (() => 0);

  if (current.length === 0 || previous.length === 0) return unavailable();

  const fiscalStartMonth = opts.fiscalStartMonth ?? 1;
  const cur = snapshotBySlot(current, employerCostFor, fiscalStartMonth, opts.categoryTotalsFor);
  const prev = snapshotBySlot(previous, employerCostFor, fiscalStartMonth, opts.categoryTotalsFor);

  let comparablePeriods = 0;
  const currentTotals = { gross: 0, net: 0, employerCost: 0, headcounts: [] as number[] };
  const previousTotals = { gross: 0, net: 0, employerCost: 0, headcounts: [] as number[] };
  const currentCats = emptyCategoryAccumulator();
  const previousCats = emptyCategoryAccumulator();
  let categoriesComplete = opts.categoryTotalsFor !== undefined;

  for (const [slotIndex, c] of cur.map) {
    const p = prev.map.get(slotIndex);
    if (!p) continue;
    comparablePeriods += 1;
    currentTotals.gross += c.gross;
    currentTotals.net += c.net;
    currentTotals.employerCost += c.employerCost;
    currentTotals.headcounts.push(c.headcount);
    previousTotals.gross += p.gross;
    previousTotals.net += p.net;
    previousTotals.employerCost += p.employerCost;
    previousTotals.headcounts.push(p.headcount);
    // A slot missing its categories makes the whole bridge wrong rather than
    // short by one slot, so the bridge is withheld instead.
    if (c.categories && p.categories) {
      accumulate(currentCats, c.categories);
      accumulate(previousCats, p.categories);
    } else {
      categoriesComplete = false;
    }
  }

  const avg = (xs: number[]) => (xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

  const currentHeadcount = avg(currentTotals.headcounts);
  const previousHeadcount = avg(previousTotals.headcounts);

  const currentMetrics: YoYMetrics = {
    gross: round(currentTotals.gross),
    net: round(currentTotals.net),
    employerCost: round(currentTotals.employerCost),
    totalEmploymentCost: round(currentTotals.gross + currentTotals.employerCost),
    headcount: Math.round(currentHeadcount * 100) / 100,
    costPerHead:
      currentHeadcount > 0
        ? round((currentTotals.gross + currentTotals.employerCost) / currentHeadcount)
        : 0,
  };
  const previousMetrics: YoYMetrics = {
    gross: round(previousTotals.gross),
    net: round(previousTotals.net),
    employerCost: round(previousTotals.employerCost),
    totalEmploymentCost: round(previousTotals.gross + previousTotals.employerCost),
    headcount: Math.round(previousHeadcount * 100) / 100,
    costPerHead:
      previousHeadcount > 0
        ? round((previousTotals.gross + previousTotals.employerCost) / previousHeadcount)
        : 0,
  };

  // Complete means every slot of last year's own calendar carried data.
  const previousYearComplete = prev.expected.length > 0 && prev.map.size >= prev.expected.length;

  const lastYearFullGross = previous.reduce((a, p) => a + p.gross, 0);
  const forecastVsLastYearPct =
    typeof forecastFullYearGross === "number" && previousYearComplete
      ? pctChange(forecastFullYearGross, lastYearFullGross)
      : null;

  /**
   * **The driver bridge**, priced on the same two headcount means the panel
   * prints and over exactly the comparable slots. Both sides hold
   * `comparablePeriods` periods by construction, so the `calendar` line never
   * appears here — but a 27-fortnight year is a real thing, and
   * `bridgeAggregates` raises it rather than reporting it as a pay rise.
   */
  const drivers =
    categoriesComplete && comparablePeriods > 0
      ? bridgeAggregates(
          sideOf(previousCats, previousTotals.gross, previousHeadcount, comparablePeriods),
          sideOf(currentCats, currentTotals.gross, currentHeadcount, comparablePeriods),
          { basis: "tec", decimals },
        )
      : null;

  const slotIndexes = [...new Set([...cur.map.keys(), ...prev.map.keys()])].sort((a, b) => a - b);
  const slotPairs: YoYSlotPair[] = slotIndexes.map((slotIndex) => {
    const c = cur.map.get(slotIndex);
    const p = prev.map.get(slotIndex);
    return {
      slotIndex,
      label: c?.label ?? p?.label ?? `#${slotIndex}`,
      currentGross: c ? round(c.gross) : null,
      previousGross: p ? round(p.gross) : null,
    };
  });

  return {
    available: comparablePeriods > 0,
    comparablePeriods,
    current: currentMetrics,
    previous: previousMetrics,
    changePct: {
      gross: pctChange(currentTotals.gross, previousTotals.gross),
      net: pctChange(currentTotals.net, previousTotals.net),
      employerCost: pctChange(currentTotals.employerCost, previousTotals.employerCost),
      headcount: pctChange(currentHeadcount, previousHeadcount),
      totalEmploymentCost: pctChange(
        currentMetrics.totalEmploymentCost,
        previousMetrics.totalEmploymentCost,
      ),
      costPerHead: pctChange(currentMetrics.costPerHead, previousMetrics.costPerHead),
    },
    previousYearComplete,
    forecastVsLastYearPct,
    slotPairs,
    drivers,
    currentGross: currentMetrics.gross,
    previousGross: previousMetrics.gross,
    currentNet: currentMetrics.net,
    previousNet: previousMetrics.net,
  };
}

/* ------------------------- driver-bridge accumulation ------------------------ */

interface CategoryAccumulator {
  byCategory: Partial<Record<Category, number>>;
  byKey: Record<string, { category: Category; total: number }>;
}

function emptyCategoryAccumulator(): CategoryAccumulator {
  return { byCategory: {}, byKey: {} };
}

/**
 * Sum one period's categories into a window's.
 *
 * Addition only, with no sign handling: `buildCategoryTotals` has already made
 * each deduction and employer-cost category positive per period, so summing
 * them keeps that meaning. Taking an absolute here instead would make a window
 * holding a correction period disagree with the periods it is made of.
 */
function accumulate(into: CategoryAccumulator, period: PeriodCategoryTotals): void {
  for (const [key, value] of Object.entries(period.byCategory)) {
    if (typeof value !== "number") continue;
    const category = key as Category;
    into.byCategory[category] = (into.byCategory[category] ?? 0) + value;
  }
  for (const [key, entry] of Object.entries(period.byKey)) {
    const existing = into.byKey[key];
    into.byKey[key] = {
      category: entry.category,
      total: (existing?.total ?? 0) + entry.total,
    };
  }
}

function sideOf(
  cats: CategoryAccumulator,
  gross: number,
  headcount: number,
  periods: number,
): DriverAggregateSide {
  return { headcount, byCategory: cats.byCategory, byKey: cats.byKey, gross, periods };
}
