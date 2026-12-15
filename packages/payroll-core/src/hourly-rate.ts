import { EARNING_CATEGORIES } from "./annual/types";
import type { Category } from "./annual/types";

/**
 * **The hourly rate, from the hours column and the earnings column that pairs
 * with it** (review PR 5.7).
 *
 * `checkBaseRateChange` compared base **pay**, not the rate. For hourly staff
 * base pay moves with the hours worked, so an hours change and a mistyped rate
 * looked identical — and the two real Australian mistakes it does catch were
 * described exactly like noise: "Base pay rose 38.7%, from 7656.999999999999
 * to 10621."
 *
 * **Why not base ÷ regular hours.** Base also contains holiday and PTO pay,
 * whose hours are not in `Regular Hours`. Measured that way, 780 US
 * employee-pairs show a rate move above 10%; measured against the earnings
 * column that pairs with those hours, none do. PO-0313's final period would
 * otherwise read as a 66.7% rise: (2,275.20 + 1,516.80) ÷ 72 = 52.67 an hour,
 * against a real 31.60.
 *
 * **Paired by name, not by a hard-coded heading.** `Regular Hours` pairs with
 * `Regular Earnings`, `Ordinary Hours` with `Ordinary Earnings`, `Normal Hrs`
 * with `Normal Pay`: the stem is what is left after the hours or earnings word
 * is removed, and two columns pair when their stems match. A register whose
 * headings do not pair gets no rate — which is the Australian case, where the
 * only quantities are `Overtime Hours` and `FTE`, and the base-pay rule still
 * applies.
 */

/** The quantity side of a pair. */
const HOURS_WORDS = new Set(["hours", "hour", "hrs", "hr"]);

/** The money side. `total` is included because `Regular Total` is a real heading. */
const EARNINGS_WORDS = new Set([
  "earnings",
  "earning",
  "earned",
  "pay",
  "wages",
  "wage",
  "salary",
  "amount",
  "total",
  "paid",
]);

/**
 * Hours that are **not** time worked at the ordinary rate.
 *
 * Overtime is excluded on purpose: its money is paid at a different multiple,
 * so dividing one by the other measures the multiple rather than the rate.
 */
const NOT_WORKED = /overtime|double\s*time|absence|leave|sick|annual|holiday|pto|vacation|unpaid/;

function words(key: string): string[] {
  return key
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** The key with its hours or earnings word removed, as a comparable string. */
function stemOf(key: string, drop: ReadonlySet<string>): string | null {
  const parts = words(key);
  if (!parts.some((w) => drop.has(w))) return null;
  return parts.filter((w) => !drop.has(w)).join(" ");
}

export interface HourlyRatePairing {
  /** The quantity column, e.g. `Regular Hours`. */
  hoursKey: string;
  /** The money column paid for those hours, e.g. `Regular Earnings`. */
  earningsKey: string;
}

/**
 * The hours column and the earnings column that pairs with it, or `null`.
 *
 * `null` is the answer for most registers, and it is not a failure: it means
 * the rate cannot be computed from this file and the base-pay rule is what
 * applies. Guessing a pairing is how a rate gets reported from two columns
 * that have nothing to do with each other.
 */
export function findHourlyPairing(
  components: Readonly<Record<string, number | null | undefined>>,
  categoryOf: (key: string) => Category,
): HourlyRatePairing | null {
  const keys = Object.keys(components);

  const earningsStems = new Map<string, string>();
  for (const key of keys) {
    if (!EARNING_CATEGORIES.includes(categoryOf(key))) continue;
    const stem = stemOf(key, EARNINGS_WORDS);
    if (stem === null) continue;
    // First wins, so the answer does not depend on how many synonyms a
    // register happens to carry.
    if (!earningsStems.has(stem)) earningsStems.set(stem, key);
  }

  for (const key of keys) {
    // `hours_worked` is the category this rule has always wanted (review PR
    // 11.2). `other_quantity` stays accepted because every register uploaded
    // before migration 0016 put its hours there, and `NOT_WORKED` below is
    // what sorted them then — so a pre-0016 period still pairs. `overtime_hours`
    // is never accepted: pay over overtime hours is an overtime rate, and this
    // rule is about the base one.
    const quantity = categoryOf(key);
    if (quantity !== "hours_worked" && quantity !== "other_quantity") continue;
    if (NOT_WORKED.test(key.toLowerCase())) continue;
    const stem = stemOf(key, HOURS_WORDS);
    if (stem === null) continue;
    const earningsKey = earningsStems.get(stem);
    if (earningsKey === undefined) continue;
    return { hoursKey: key, earningsKey };
  }

  return null;
}

/**
 * The rate one period implies, or `null` when it cannot be stated.
 *
 * Null for zero hours — a period somebody was paid with no hours on it has no
 * rate, and dividing by it would produce an infinity that reads as a rate rise.
 */
export function hourlyRateOf(
  components: Readonly<Record<string, number | null | undefined>>,
  pairing: HourlyRatePairing,
): number | null {
  const hours = components[pairing.hoursKey];
  const earnings = components[pairing.earningsKey];
  if (hours === null || hours === undefined || earnings === null || earnings === undefined) {
    return null;
  }
  if (hours <= 0) return null;
  return earnings / hours;
}

export interface HourlyRateMovement extends HourlyRatePairing {
  previousRate: number;
  currentRate: number;
  previousHours: number;
  currentHours: number;
  /** Signed, as a percentage of the previous rate. */
  changePct: number;
  /** Whether the hours either side are within 2% of each other. */
  similarHours: boolean;
}

/**
 * The rate either side of a pair, or `null` when either side has no rate.
 *
 * One pairing for both sides: taken from the current period's columns, falling
 * back to the previous period's, so a column that only appears on one side
 * cannot pair with a different one on the other.
 */
export function hourlyRateMovement(
  currentComponents: Readonly<Record<string, number | null | undefined>>,
  previousComponents: Readonly<Record<string, number | null | undefined>>,
  categoryOf: (key: string) => Category,
): HourlyRateMovement | null {
  const pairing =
    findHourlyPairing(currentComponents, categoryOf) ??
    findHourlyPairing(previousComponents, categoryOf);
  if (pairing === null) return null;

  const currentRate = hourlyRateOf(currentComponents, pairing);
  const previousRate = hourlyRateOf(previousComponents, pairing);
  if (currentRate === null || previousRate === null || previousRate === 0) return null;

  const currentHours = currentComponents[pairing.hoursKey] ?? 0;
  const previousHours = previousComponents[pairing.hoursKey] ?? 0;

  return {
    ...pairing,
    previousRate,
    currentRate,
    previousHours,
    currentHours,
    changePct: ((currentRate - previousRate) / previousRate) * 100,
    similarHours:
      previousHours > 0 && Math.abs(currentHours - previousHours) / previousHours <= 0.02,
  };
}
