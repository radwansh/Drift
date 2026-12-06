import { classifyComponent } from "./annual/classify";
import { EARNING_CATEGORIES, EMPLOYER_COST_CATEGORIES, type Category } from "./annual/types";
import { DEFAULT_MINOR_UNITS, roundToMinorUnits } from "./money";
import type { ComparisonOutput } from "./types";

/**
 * **Why the cost moved** (review PR 9.1).
 *
 * Nothing in the product answered that. `AggregatedSummary` had no driver
 * fields, the year-on-year panel showed two percentages, the budget card showed
 * one variance, and the Dashboard's "Variance by pay component" chart plotted
 * every column on one money axis — so Australian February to March 2027 drew
 * bars summing to 141,940.71 against a gross change of +99,755.21, because PAYG
 * withholding, employer super and overtime **hours** (as dollars) were all in
 * it.
 *
 * A bridge is the payroll answer to that question, and its one hard property is
 * that **the lines sum to the change exactly**. A bridge that nearly adds up is
 * worse than none: a reader who checks it once and finds it 300.00 out stops
 * believing the whole screen.
 *
 * ## Exact by construction, not by hope
 *
 * `other` is defined as the residual — the change less every line above it —
 * rather than computed and hoped to agree. Three things legitimately land in
 * it, and each is a real gap rather than an error:
 *
 *   - **Unmapped earnings.** Gross is the register's own column; the category
 *     lines are the mapped ones. A company with an earnings column Clarivo
 *     cannot place has the difference here, which is the same gap
 *     `other_earnings_balance` names in the annual bridge.
 *   - **`uncategorised` money**, which counts towards gross by design and has
 *     no line of its own.
 *   - **A sign flip inside one key.** Employer-cost and deduction keys are
 *     summed and then made absolute, exactly as `buildCategoryTotals` does, so
 *     a key that is positive for one group of employees and negative for
 *     another is not perfectly additive across those groups.
 *
 * On the period-to-period bridge, `other` is **0.00** in both sample years,
 * which is the assertion worth having: the engine does not need it, and when it
 * is not zero the register has a column nobody mapped.
 *
 * On the aggregate bridge there is a fourth, smaller thing: **rounding**. Every
 * line there is `(after/HC₁ − before/HC₀) × HC₁` and is rounded to the
 * currency's minor units on its own, so a bridge of seven lines can be up to
 * three or four cents away from the change before the residual is taken. The US
 * year lands one cent in `other` — the same cent the review's own figures show,
 * where "Bonus and retro 14,208.10" plus "Commission 6,277.47" comes to
 * 20,485.57 against a category total of 20,485.56. Putting that cent in the
 * largest line instead would make the bridge look tidier and the arithmetic
 * invisible, which is the wrong trade for a figure somebody checks.
 *
 * ## Two shapes, because the question changes
 *
 * Period to period, the lines are the categories plus joiners and leavers:
 * these are the same people a fortnight later, so a category's movement is a
 * movement in pay.
 *
 * Year on year or against a budget, they are not. 2026 is not 2025's workforce
 * with different numbers on it, so a raw category delta reads a headcount
 * change as a pay rise. `bridgeAggregates` takes the headcount out first and
 * states the rest per head — the review's own formulas — and the algebra
 * telescopes to the change exactly.
 */

export type DriverBasis = "gross" | "tec";

export type DriverLineId =
  | "joiners"
  | "leavers"
  | "headcount"
  | "calendar"
  | "base"
  | "allowances"
  | "overtime"
  | "bonus_commission"
  | "other_earnings"
  | "employer_costs"
  | "other";

export interface DriverKeyAmount {
  key: string;
  amount: number;
}

export interface DriverLine {
  id: DriverLineId;
  label: string;
  amount: number;
  /**
   * Which columns moved, largest movement first.
   *
   * Here because one category line is not always one answer. The classifier
   * reads "Bonus" and "Commission" under the same `bonus` rule and the same
   * `bonus_commission` category — correctly, since both are variable pay — so a
   * US year moving 9,946.90 of bonus and 6,277.47 of commission has one line
   * and two facts. Splitting the category would need a bonus-versus-commission
   * vocabulary the classifier deliberately does not keep; naming the keys
   * answers it without inventing one.
   *
   * Empty on `joiners`, `leavers`, `headcount`, `calendar` and `other`, which
   * are not about a column.
   */
  keys: DriverKeyAmount[];
}

export interface DriverBridge {
  basis: DriverBasis;
  /** The opening total on this basis. */
  start: number;
  /** The closing total. */
  end: number;
  /** `end - start`, and the sum of `lines`. */
  change: number;
  lines: DriverLine[];
}

const LABELS: Record<DriverLineId, string> = {
  joiners: "Joiners",
  leavers: "Leavers",
  headcount: "Headcount",
  calendar: "Calendar",
  base: "Base pay",
  allowances: "Allowances",
  overtime: "Overtime",
  bonus_commission: "Bonus and commission",
  other_earnings: "One-off and other earnings",
  employer_costs: "Employer costs",
  other: "Other",
};

/**
 * Which line a category reports under, or `null` for a category that is not a
 * line at all.
 *
 * **Employee deductions are not lines**, and that is the point the mixed
 * component chart got wrong: PAYG withholding is *inside* gross, so a line for
 * it would count the same money twice and make the bridge sum to nonsense.
 * Quantities are not money, and `ignore` is not either. `uncategorised` money
 * does count towards gross, and has no line — it falls into `other`, where the
 * reader can see there is a column nobody placed.
 */
function lineOf(category: Category, basis: DriverBasis): DriverLineId | null {
  if (category === "base_salary") return "base";
  if (category === "allowance") return "allowances";
  if (category === "overtime") return "overtime";
  if (category === "bonus_commission") return "bonus_commission";
  if (category === "other_earning") return "other_earnings";
  if (EMPLOYER_COST_CATEGORIES.includes(category)) {
    return basis === "tec" ? "employer_costs" : null;
  }
  return null;
}

/** The order the lines are reported and drawn in. */
const ORDER: DriverLineId[] = [
  "joiners",
  "leavers",
  "headcount",
  "calendar",
  "base",
  "allowances",
  "overtime",
  "bonus_commission",
  "other_earnings",
  "employer_costs",
  "other",
];

export interface DriverBridgeOptions {
  /** `"tec"` (default) is gross plus every employer cost; `"gross"` is gross. */
  basis?: DriverBasis;
  /** The company's own answer first, the built-in vocabulary second. */
  categoryOf?: (componentKey: string) => Category;
  decimals?: number;
}

/**
 * **Period to period**, from the comparison's own rows (review PR 9.1).
 *
 * Takes `ComparisonOutput[]` — the same input `aggregateResults` takes — so the
 * bridge's endpoints are the summary's `totalEmploymentCost` by construction
 * rather than by a second reading of the registers.
 *
 * Joiners and leavers come out first, whole. A joiner's first pay is not a rise
 * in anybody's base and a leaver's final pay is not a fall in it; folding them
 * into the category lines is what makes a bridge read as though continuing
 * employees had been given a pay cut in a month somebody retired.
 */
export function bridgeComparison(
  results: readonly ComparisonOutput[],
  options: DriverBridgeOptions = {},
): DriverBridge {
  const basis = options.basis ?? "tec";
  const categoryOf = options.categoryOf ?? classifyComponent;
  const decimals = options.decimals ?? DEFAULT_MINOR_UNITS;
  const round = (value: number) => roundToMinorUnits(value, decimals);

  const joiners = results.filter((r) => r.status === "new");
  const leavers = results.filter((r) => r.status === "departed");
  const continuing = results.filter((r) => r.status !== "new" && r.status !== "departed");

  const start = costOf(results, "previous", basis, categoryOf);
  const end = costOf(results, "current", basis, categoryOf);
  const change = end - start;

  const amounts = new Map<DriverLineId, number>();
  const keys = new Map<DriverLineId, Map<string, number>>();
  const add = (id: DriverLineId, amount: number, key?: string) => {
    amounts.set(id, (amounts.get(id) ?? 0) + amount);
    if (key === undefined) return;
    if (!keys.has(id)) keys.set(id, new Map());
    const m = keys.get(id)!;
    m.set(key, (m.get(key) ?? 0) + amount);
  };

  add("joiners", costOf(joiners, "current", basis, categoryOf));
  add("leavers", -costOf(leavers, "previous", basis, categoryOf));

  // Per key over the continuing employees, then per line. Absolute at the key
  // level for the categories `buildCategoryTotals` treats that way, so the
  // bridge and the annual engine mean the same thing by an employer cost.
  const previousKeys = keyTotals(continuing, "previous", categoryOf);
  const currentKeys = keyTotals(continuing, "current", categoryOf);
  for (const key of new Set([...previousKeys.keys(), ...currentKeys.keys()])) {
    const category = categoryOf(key);
    const id = lineOf(category, basis);
    if (id === null) continue;
    const before = previousKeys.get(key) ?? 0;
    const after = currentKeys.get(key) ?? 0;
    if (before === after) continue;
    add(id, after - before, key);
  }

  return assemble(basis, start, end, change, amounts, keys, round);
}

export interface DriverAggregateSide {
  /**
   * **The headcount the caller puts on the screen beside this bridge**, and
   * nothing else.
   *
   * There are two defensible figures — the mean of the period-end *employed*
   * counts (`employee/employment.ts`) and the mean of the registers' row counts
   * (`AnnualPeriodInput.headcount`) — and this is a **divisor**, so the choice
   * moves every line. On the US year the two give −7,240.50 and −18,139.15 for
   * the same headcount step.
   *
   * The rule is therefore agreement rather than a definition: the year-on-year
   * panel's own headcount metric is the row-count mean, so its bridge is priced
   * on that. A bridge that prices a 0.52% fall under a panel reporting 0.21% is
   * a bridge the reader cannot check, which is the one thing it exists to be.
   */
  headcount: number;
  /** Category totals for the window, as the annual engine computes them. */
  byCategory: Readonly<Partial<Record<Category, number>>>;
  /** Gross for the window, so the residual can be found. */
  gross: number;
  /**
   * Periods counted. Supply both sides or neither: a difference between them
   * raises the `calendar` line, and a year with 27 fortnights is not a year
   * that gave everybody a 3.8% rise.
   */
  periods?: number;
  /** Per key, for the line detail. Optional — the lines work without it. */
  byKey?: Readonly<Record<string, { category: Category; total: number }>>;
}

/**
 * **Year on year, or against a budget** (review PR 9.1).
 *
 * The headcount comes out first at the **old** cost per head, and every other
 * line is then stated per head: `(cat₁/HC₁ − cat₀/HC₀) × HC₁`. A raw category
 * delta across two years reads a workforce 10% larger as a 10% pay rise, which
 * is the one thing a driver bridge must not say.
 *
 * Where the two windows hold different numbers of periods, `calendar` comes out
 * before the headcount at the old cost per period and the rest are stated per
 * period per head. The US year-on-year comparator is slot-aligned, so both
 * sides hold 22 and the line is absent — but a 27-fortnight year is a real
 * thing, and the alternative is reporting it as a pay rise.
 *
 * The algebra telescopes: with `p = P₁/P₀`, the calendar line is `T₀(p − 1)`,
 * the headcount line `T₀p(HC₁/HC₀ − 1)`, and the category lines sum to
 * `T₁ − T₀·p·HC₁/HC₀` — so the three add to `T₁ − T₀` whatever the figures.
 */
export function bridgeAggregates(
  previous: DriverAggregateSide,
  current: DriverAggregateSide,
  options: DriverBridgeOptions = {},
): DriverBridge {
  const basis = options.basis ?? "tec";
  const decimals = options.decimals ?? DEFAULT_MINOR_UNITS;
  const round = (value: number) => roundToMinorUnits(value, decimals);

  const start = aggregateTotal(previous, basis);
  const end = aggregateTotal(current, basis);
  const change = end - start;

  const amounts = new Map<DriverLineId, number>();
  const keys = new Map<DriverLineId, Map<string, number>>();

  /**
   * **A side with no headcount cannot be stated per head**, so the whole
   * decomposition is skipped and the change is reported as one `other` line.
   * Dividing by zero would make every line `Infinity` and the chart unreadable;
   * saying "the change is 137,733.67 and nothing here explains it" is at least
   * true.
   */
  const p0 = previous.periods;
  const p1 = current.periods;
  const periodRatio = p0 !== undefined && p1 !== undefined && p0 > 0 && p1 > 0 ? p1 / p0 : 1;

  if (previous.headcount > 0 && current.headcount > 0) {
    if (periodRatio !== 1) {
      amounts.set("calendar", start * (periodRatio - 1));
    }
    amounts.set("headcount", start * periodRatio * (current.headcount / previous.headcount - 1));

    const categories = new Set<Category>([
      ...(Object.keys(previous.byCategory) as Category[]),
      ...(Object.keys(current.byCategory) as Category[]),
    ]);
    for (const category of categories) {
      const id = lineOf(category, basis);
      if (id === null) continue;
      const before = previous.byCategory[category] ?? 0;
      const after = current.byCategory[category] ?? 0;
      const amount = perHead(after, current, before, previous);
      if (amount === 0) continue;
      amounts.set(id, (amounts.get(id) ?? 0) + amount);
    }

    // Key detail, on the same per-head basis so the parts sum to the line.
    //
    // Magnitude per key, because `buildCategoryTotals` makes a deduction or
    // employer-cost **category** absolute but leaves its `byKey` entry signed.
    // A register that writes employer super as a negative column would
    // otherwise have a line and a key detail of opposite signs — the line
    // right and the detail under it wrong, which is worse than no detail.
    const magnitude = (entry: { category: Category; total: number } | undefined): number => {
      if (entry === undefined) return 0;
      return EARNING_CATEGORIES.includes(entry.category) ? entry.total : Math.abs(entry.total);
    };

    const keyNames = new Set([
      ...Object.keys(previous.byKey ?? {}),
      ...Object.keys(current.byKey ?? {}),
    ]);
    for (const key of keyNames) {
      const entry = current.byKey?.[key] ?? previous.byKey?.[key];
      if (entry === undefined) continue;
      const id = lineOf(entry.category, basis);
      if (id === null) continue;
      const amount = perHead(
        magnitude(current.byKey?.[key]),
        current,
        magnitude(previous.byKey?.[key]),
        previous,
      );
      if (amount === 0) continue;
      if (!keys.has(id)) keys.set(id, new Map());
      keys.get(id)!.set(key, amount);
    }
  }

  return assemble(basis, start, end, change, amounts, keys, round);
}

/** `(after/HC₁ − before/HC₀) × HC₁`, the review's own formula, per period. */
function perHead(
  after: number,
  current: DriverAggregateSide,
  before: number,
  previous: DriverAggregateSide,
): number {
  const p0 = previous.periods;
  const p1 = current.periods;
  const usePeriods = p0 !== undefined && p1 !== undefined && p0 > 0 && p1 > 0;
  const d0 = previous.headcount * (usePeriods ? p0 : 1);
  const d1 = current.headcount * (usePeriods ? p1 : 1);
  if (d0 === 0 || d1 === 0) return 0;
  return (after / d1 - before / d0) * d1;
}

function aggregateTotal(side: DriverAggregateSide, basis: DriverBasis): number {
  let total = side.gross;
  if (basis === "tec") {
    for (const category of EMPLOYER_COST_CATEGORIES) {
      total += side.byCategory[category] ?? 0;
    }
  }
  return total;
}

/**
 * The cost of one side of a set of comparison rows, on the given basis.
 *
 * Gross off the employee rows, never summed from components — components are
 * every mapped column that is not id, name, department, gross or net, so with
 * positive deduction columns their total comes to gross plus deductions. That
 * was the original `totalPayrollVariance` bug and it must not come back through
 * a bridge.
 */
function costOf(
  results: readonly ComparisonOutput[],
  side: "current" | "previous",
  basis: DriverBasis,
  categoryOf: (key: string) => Category,
): number {
  const absent = side === "current" ? "departed" : "new";
  let gross = 0;
  for (const r of results) {
    if (r.status === absent) continue;
    const value = side === "current" ? r.currentGross : r.previousGross;
    if (value !== null) gross += value;
  }
  if (basis === "gross") return gross;

  let employer = 0;
  for (const [key, total] of keyTotals(results, side, categoryOf)) {
    if (EMPLOYER_COST_CATEGORIES.includes(categoryOf(key))) employer += total;
  }
  return gross + employer;
}

/**
 * Per-key totals for one side, absolute at the key level for the categories
 * `buildCategoryTotals` treats that way.
 */
function keyTotals(
  results: readonly ComparisonOutput[],
  side: "current" | "previous",
  categoryOf: (key: string) => Category,
): Map<string, number> {
  const absent = side === "current" ? "departed" : "new";
  const raw = new Map<string, number>();
  for (const r of results) {
    if (r.status === absent) continue;
    const components = side === "current" ? r.currentComponents : r.previousComponents;
    for (const [key, value] of Object.entries(components)) {
      if (value === null || value === undefined) continue;
      raw.set(key, (raw.get(key) ?? 0) + value);
    }
  }
  const out = new Map<string, number>();
  for (const [key, total] of raw) {
    const category = categoryOf(key);
    const magnitude = EARNING_CATEGORIES.includes(category) ? total : Math.abs(total);
    out.set(key, magnitude);
  }
  return out;
}

/**
 * Rounds every line, then sets `other` to whatever is left of the change.
 *
 * The rounding happens **before** the residual is taken, so the lines a reader
 * adds up are the lines that sum to the change — rounding afterwards leaves a
 * bridge that is exact in the floats and a cent out on the screen, which is
 * indistinguishable from a bridge that is wrong.
 */
function assemble(
  basis: DriverBasis,
  start: number,
  end: number,
  change: number,
  amounts: Map<DriverLineId, number>,
  keys: Map<DriverLineId, Map<string, number>>,
  round: (value: number) => number,
): DriverBridge {
  const lines: DriverLine[] = [];
  let named = 0;

  for (const id of ORDER) {
    if (id === "other") continue;
    const amount = round(amounts.get(id) ?? 0);
    if (amount === 0) continue;
    named += amount;
    lines.push({
      id,
      label: LABELS[id],
      amount,
      keys: [...(keys.get(id) ?? new Map<string, number>())]
        .map(([key, value]) => ({ key, amount: round(value) }))
        .filter((k) => k.amount !== 0)
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
    });
  }

  const other = round(round(change) - named);
  if (other !== 0) {
    lines.push({ id: "other", label: LABELS.other, amount: other, keys: [] });
  }

  return {
    basis,
    start: round(start),
    end: round(end),
    change: round(change),
    lines,
  };
}
