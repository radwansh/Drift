/**
 * ISO dates as a payroll admin reads them.
 *
 * A leaf module with no imports, because three different layers need the same
 * sentence fragment: the Employee File's spell dates ("18 Sep 2026"), the
 * termination-pay finding's period window ("14–27 Jun 2026") and the flags the
 * comparison raises. Two implementations of "18 Sep 2026" would drift, and a
 * date inside a flag is the half of the message a reader checks against their
 * own payroll system.
 *
 * Deliberately not `toLocaleDateString`: `payroll-core` is pure and its output
 * is asserted on, and a Node build with a different ICU would change what the
 * tests see.
 */

export const MONTH_ABBREVIATIONS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

interface Parts {
  year: string;
  month: string;
  day: number;
}

function partsOf(iso: string): Parts | null {
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return null;
  const name = MONTH_ABBREVIATIONS[Number(month) - 1];
  if (!name) return null;
  const dayNumber = Number(day);
  if (!Number.isFinite(dayNumber) || dayNumber < 1) return null;
  return { year, month: name, day: dayNumber };
}

/** "2026-09-18" as "18 Sep 2026". The input itself, when it is not a date. */
export function formatDayMonthYear(iso: string | null | undefined): string | null {
  if (iso === null || iso === undefined) return null;
  const parts = partsOf(iso);
  return parts === null ? iso : `${parts.day} ${parts.month} ${parts.year}`;
}

/**
 * A period window: "14–27 Jun 2026", "28 Jun – 11 Jul 2026", "28 Dec 2026 – 10
 * Jan 2027".
 *
 * The month and year are printed once where both ends share them, which is the
 * common case for a monthly payroll and most fortnights. Either end failing to
 * parse falls back to the two ISO dates, because a half-formatted range is
 * worse than a raw one.
 */
export function formatDateRange(start: string, end: string): string {
  const from = partsOf(start);
  const to = partsOf(end);
  if (from === null || to === null) return `${start} to ${end}`;

  if (from.year === to.year && from.month === to.month) {
    return `${from.day}–${to.day} ${to.month} ${to.year}`;
  }
  if (from.year === to.year) {
    return `${from.day} ${from.month} – ${to.day} ${to.month} ${to.year}`;
  }
  return `${from.day} ${from.month} ${from.year} – ${to.day} ${to.month} ${to.year}`;
}
