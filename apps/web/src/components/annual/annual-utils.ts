import { formatComponentName, formatCurrency } from "@/lib/utils";

/**
 * One money formatter for the whole annual dashboard (step 34, finding U5).
 *
 * The page used to mix two conventions in the same card — a compact "USD 2.67M"
 * headline over a subtitle reading "$3,089,200.00" — because the headline used a
 * hand-rolled formatter and the subtitle used Intl's symbol style. Everything
 * here uses `currencyDisplay: "code"`, so it is always "USD 1,234.56" and never
 * "$1,234.56".
 */

/**
 * Full value, e.g. "USD 3,089,200.00". Use in tables and tooltips.
 *
 * One implementation, in `lib/utils.ts`, since step 8b took the comparison side
 * to the same convention. This was that implementation and is unchanged in
 * behaviour; only its home moved, so the two features cannot drift apart again.
 */
export const formatMoney = formatCurrency;

/**
 * Compact value, e.g. "USD 2.67M". Includes a billions step, which the old
 * formatter lacked — an LBP company saw a clipped "600000.0M" (finding U11).
 */
export function formatCompact(amount: number, currency: string): string {
  if (!Number.isFinite(amount)) return "—";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      currencyDisplay: "code",
      notation: "compact",
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return formatMoney(amount, currency);
  }
}

/** Axis label, e.g. "2.7M" or "1.2B". No currency, to keep axes narrow. */
export function formatAxisMoney(value: number): string {
  if (!Number.isFinite(value)) return "";
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

/** Plain integer count, e.g. "1,240". */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

/**
 * Day counts, at most one decimal (finding U3).
 *
 * Absence days are summed from floats, so the raw value prints as
 * "44.540000000000006 days".
 */
export function formatDays(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  const text = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(rounded);
  return `${text} ${rounded === 1 ? "day" : "days"}`;
}

/**
 * Hours, which are **not money** (review PR 11.2).
 *
 * The same shape as `formatDays`: one decimal, a thousands separator, and the
 * unit named so a reader cannot take 4,214.9 for an amount. Overtime hours are
 * summed from per-row figures and print as "4214.900000000001" raw, which is
 * the same fault `formatDays` exists to fix for absence days.
 */
export function formatHours(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = Math.round(value * 10) / 10;
  const text = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(rounded);
  return `${text} ${rounded === 1 ? "hour" : "hours"}`;
}

/**
 * An **average** headcount, which is a count that is not whole: the mean of
 * each period's employed figure, so a year of 44 to 50 people averages 47.67.
 *
 * Two decimals rather than `formatCount`'s none, because rounding the
 * denominator of the turnover rate to 48 makes the rate printed beside it
 * impossible to reproduce; and not `formatMoney`, because a headcount is not
 * money — `formatRatio`'s three decimals read as an FTE rather than a count.
 */
export function formatHeadcountAverage(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/**
 * A ratio that is **not money** — an FTE, a headcount equivalent.
 *
 * It exists so the change log and the list stop reaching for `formatMoney` on
 * an FTE, which printed a part-time conversion as
 * `USD 1.00 → USD 0.50 (USD -0.50)`. Up to three decimals, because an FTE is
 * written as 0.5, 0.75 or 0.875 and never with a currency's minor units.
 */
export function formatRatio(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 }).format(value);
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}%`;
}

/** Signed percentage, for year-on-year and budget variance. */
export function formatSignedPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

/**
 * What scope a figure covers (step 34, finding U5).
 *
 * "Total Employer Cost" was a full-year forecast displayed with no indication
 * that it was not an actual, next to cards that were year-to-date.
 */
export type Scope = "to_date" | "full_year_forecast" | "full_year_actual" | "annualised";

export const SCOPE_LABELS: Record<Scope, string> = {
  to_date: "To date",
  full_year_forecast: "Full-year forecast",
  full_year_actual: "Full year",
  annualised: "Annualised",
};

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function monthShort(dateStr: string): string {
  const m = Number(dateStr.slice(5, 7));
  return MONTH_SHORT[(m - 1) % 12] ?? dateStr;
}

/**
 * A human period name for an ISO end date, so cards say "Mar 2026" rather than
 * "up to 2026-03-31" (finding U5).
 */
export function periodNameFor(isoDate: string | null | undefined): string {
  if (!isoDate || isoDate.length < 7) return "—";
  const year = isoDate.slice(0, 4);
  return `${monthShort(isoDate)} ${year}`;
}

/*
 * `shortPeriodLabel` is **gone**, and this note is why (review PR 10 item 2).
 *
 * It took a period's label and shortened it by **parsing the prose**: split
 * "Jan 2026" on a space and keep the first word, keep two words for "B1 Jan
 * 2026", and pass a weekly label through because "BW13" was already short.
 * That worked only while every label was generated to a shape this function
 * knew, which is a contract nothing enforced — and it stopped being true the
 * moment a bi-weekly slot started naming its own dates.
 *
 * `ExpectedSlot.code` carries the short form now, beside the label, and it is
 * built where the slot is built. Charts read `row.code` and nothing parses a
 * label again.
 */

export { formatComponentName };
