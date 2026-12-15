import { addDays, generateExpectedPeriods, type PeriodType } from "@saas/payroll-core";

/**
 * **What to propose as the next period, and what a file name says about it**
 * (review PR 12.4).
 *
 * The wizard opened on four empty date boxes every time, on a company that has
 * uploaded 47 consecutive fortnights. Four empty boxes are four chances to type
 * the wrong one, and the dates are the field that decides which slot a register
 * lands on.
 */

export interface SuggestedPeriod {
  periodType: PeriodType;
  periodStart: string;
  periodEnd: string;
  /**
   * Where the proposal came from, in words, for the hint beside it. A proposal
   * with no provenance is a number the admin has to check anyway.
   */
  basis: string;
}

interface UploadedPeriod {
  periodType: string;
  periodStart: string;
  periodEnd: string;
}

/**
 * The period after the company's most recent one.
 *
 * **From the last register, not from the declared frequency**, when there is
 * one: a company that says "monthly" and uploads fortnights is paying
 * fortnightly, and the proposal has to match the thing the next file will
 * actually be. `payFrequency` is the fallback for a company with no uploads at
 * all — which is exactly when a proposal helps most and when nothing can be
 * inferred.
 *
 * The step comes from the last period's own length rather than from a table, so
 * a 26th-to-25th monthly payroll proposes 26 Jan – 25 Feb and not 1–28 Feb.
 */
export function suggestNextPeriod(
  periods: readonly UploadedPeriod[],
  payFrequency?: string | null,
): SuggestedPeriod | null {
  const sorted = [...periods].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  const last = sorted[sorted.length - 1];

  if (!last) {
    // Nothing uploaded. The declaration is all there is, and with none of that
    // either there is nothing to propose — an invented date would be worse than
    // an empty box.
    if (!payFrequency) return null;
    const cadence = payFrequency as PeriodType;
    const now = new Date();
    const slots = generateExpectedPeriods(cadence, now.getUTCFullYear());
    const today = now.toISOString().slice(0, 10);
    // The most recent slot that has already ended: the run a company setting up
    // today is most likely to be loading first.
    const ended = slots.filter((s) => s.end < today);
    const slot = ended[ended.length - 1] ?? slots[0];
    if (!slot) return null;
    return {
      periodType: cadence,
      periodStart: slot.start,
      periodEnd: slot.end,
      basis: "your pay frequency",
    };
  }

  const cadence = last.periodType as PeriodType;

  const basis = "the period after your last upload";

  if (cadence === "monthly") {
    /**
     * **A whole calendar month on each end**, not the span in days.
     *
     * A monthly period running 26 Dec – 25 Jan spans 31 days, and the next is
     * 26 Jan – 25 Feb, which is 31 days again only by accident; February's is
     * 28. Adding a month to each end is right for both the 1st-to-last-day and
     * the 26th-to-25th shapes, where adding the span is right for neither.
     */
    return {
      periodType: cadence,
      periodStart: addMonthsIso(last.periodStart, 1),
      periodEnd: addMonthsIso(last.periodEnd, 1),
      basis,
    };
  }

  /**
   * Weekly, bi-weekly and half-monthly all step by their own length.
   *
   * For the first two that is exactly the grid. For a half-month it is the
   * right answer too — two halves of a month are not a month apart, and the
   * next half follows the last one — though it drifts over a long run, which
   * the admin sees and corrects because the basis is printed beside it.
   */
  const span = daysBetween(last.periodStart, last.periodEnd) + 1;
  return {
    periodType: cadence,
    periodStart: addDays(last.periodEnd, 1),
    periodEnd: addDays(last.periodEnd, span),
    basis,
  };
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  );
}

/**
 * Add whole calendar months, clamping to the month's length.
 *
 * 31 Jan + 1 month is 28 Feb, not 3 March. A payroll that ends on the last day
 * of the month ends on the last day of the next one too.
 */
function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * **Dates read out of a file name** (review PR 12.4).
 *
 * Payroll exports are named after their period — `payroll_june_2026.csv`,
 * `2026-02-22_to_2026-03-07.csv`, `payroll-2026-06.xlsx` — and the admin was
 * retyping into date boxes what the file already said. A guess the admin can
 * see and correct beats four empty boxes; a guess they cannot see would be
 * worse than either, which is why the caller shows the basis.
 *
 * Returns `null` rather than a partial answer: half a date pair in the form is
 * worse than none, because the other half still has to be noticed.
 */
export function datesFromFilename(
  filename: string,
): { periodStart: string; periodEnd: string; periodType?: PeriodType } | null {
  const name = filename.replace(/\.[^.]+$/, "").toLowerCase();

  /** `2026-02-22_to_2026-03-07`, and the same with dots, slashes or spaces. */
  const explicit = name.match(
    /(\d{4})[-_/.]?(\d{2})[-_/.]?(\d{2})\s*(?:_|-|to|–|until|\.{2,})+\s*(\d{4})[-_/.]?(\d{2})[-_/.]?(\d{2})/,
  );
  if (explicit) {
    const start = `${explicit[1]}-${explicit[2]}-${explicit[3]}`;
    const end = `${explicit[4]}-${explicit[5]}-${explicit[6]}`;
    if (isIsoDate(start) && isIsoDate(end) && start < end) {
      return { periodStart: start, periodEnd: end };
    }
    return null;
  }

  const MONTHS = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];

  /** `payroll_june_2026` or `jun-2026`, in either order. */
  for (let i = 0; i < MONTHS.length; i += 1) {
    const full = MONTHS[i]!;
    const short = full.slice(0, 3);
    const pattern = new RegExp(`(?:^|[^a-z])(${full}|${short})(?:[^a-z]|$)`);
    if (!pattern.test(name)) continue;
    const year = name.match(/(?:^|[^0-9])(20\d{2})(?:[^0-9]|$)/);
    if (!year) return null;
    return monthRange(Number(year[1]), i + 1);
  }

  /** `payroll-2026-06` or `2026_06`: a year and a month with no day. */
  const yearMonth = name.match(/(?:^|[^0-9])(20\d{2})[-_/.](0[1-9]|1[0-2])(?:[^0-9]|$)/);
  if (yearMonth) {
    return monthRange(Number(yearMonth[1]), Number(yearMonth[2]));
  }

  return null;
}

function monthRange(year: number, month: number) {
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { periodStart: start, periodEnd: end, periodType: "monthly" as PeriodType };
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
