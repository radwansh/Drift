import type { ExpectedSlot, PeriodType } from "./types";
import { formatDateRange } from "../date-text";
import { addDays, endOfMonth, parseISO } from "./dates";
import {
  DEFAULT_FISCAL_START_MONTH,
  fiscalMonths,
  fiscalYearInterval,
  withinFiscalYear,
} from "./fiscal";
import { assignSlot } from "./slots";

export const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/**
 * Keep the most recent upload per (period_type, period_start, period_end).
 * Later createdAt wins; returns the deduplicated set sorted by periodStart.
 *
 * This handles re-uploads of the *same* period. An off-cycle run with different
 * dates that belongs to the same calendar slot is a separate concern, merged by
 * groupBySlot in slots.ts.
 *
 * **A supplementary run is never superseded, and never supersedes**
 * (review PR 12.7). Keeping the newest upload per date range is right for a
 * corrected re-upload and silently wrong for a second pay run carrying the same
 * dates: the US March 2026 bonus was paid as its own run over 22 Feb–7 Mar 2026,
 * so this kept the 80,090.00 bonus and dropped **129,502.95** of regular gross,
 * leaving one info line reading "1 superseded upload ignored" as the only
 * trace. `groupBySlot` then sums both runs into the slot, which is what makes
 * the slot's gross 209,592.95 again.
 *
 * `runKind` absent or NULL keeps the pre-0017 rule, because a period uploaded
 * before the column existed recorded no kind and reporting it as regular would
 * be a guess.
 */
export function dedupePeriods<T extends { periodType: string; periodStart: string; periodEnd: string; createdAt: string; runKind?: string | null; id?: string }>(
  periods: readonly T[],
): T[] {
  const newest = new Map<string, T>();
  for (const p of periods) {
    // A supplementary run is keyed to itself, so it shares a bucket with
    // nothing: it cannot lose to a later regular upload, and a later regular
    // upload cannot lose to it.
    const key =
      p.runKind === "supplementary"
        ? `supplementary|${p.id ?? `${p.periodStart}|${p.createdAt}`}`
        : `${p.periodType}|${p.periodStart}|${p.periodEnd}`;
    const existing = newest.get(key);
    if (!existing || p.createdAt > existing.createdAt) newest.set(key, p);
  }
  return [...newest.values()].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
}

/** How many uploads were superseded by de-duplication (for DUPLICATES_IGNORED). */
export function countSupersededUploads<T extends { periodType: string; periodStart: string; periodEnd: string; createdAt: string; runKind?: string | null; id?: string }>(
  periods: readonly T[],
): number {
  return periods.length - dedupePeriods(periods).length;
}

/**
 * The calendar of slots a full year should contain for a cadence (spec 4.5).
 * Weekly/bi-weekly grids are seeded by the anchor (first actual period of the
 * year, defaulting to Jan 1) and count only slots whose END date is in `year`,
 * so the count is generated (52/53, 26/27) — never hard-coded.
 */
export function generateExpectedPeriods(
  periodType: PeriodType,
  year: number,
  anchor?: string,
  /** 1 = calendar year (default). See fiscal.ts (step 45). */
  fiscalStartMonth: number = DEFAULT_FISCAL_START_MONTH,
): ExpectedSlot[] {
  const interval = fiscalYearInterval(year, fiscalStartMonth);

  if (periodType === "monthly" || periodType === "bi_monthly") {
    const slots: ExpectedSlot[] = [];
    // Months come from the fiscal calendar, so an April-start year runs
    // Apr, May … Mar rather than Jan … Dec.
    for (const { year: y, month: m } of fiscalMonths(year, fiscalStartMonth)) {
      const mm = m < 10 ? `0${m}` : String(m);
      const start = `${y}-${mm}-01`;
      const end = endOfMonth(y, m);
      const month = MONTH_NAMES[m - 1];
      if (periodType === "monthly") {
        // A month names itself. `code` drops the year, which a chart axis
        // inside one year has no reason to repeat twelve times.
        slots.push({ label: `${month} ${y}`, code: `${month}`, start, end, index: slots.length + 1 });
      } else {
        slots.push({
          label: `B1 ${month} ${y}`,
          code: `B1 ${month}`,
          start,
          end: `${y}-${mm}-15`,
          index: slots.length + 1,
        });
        slots.push({
          label: `B2 ${month} ${y}`,
          code: `B2 ${month}`,
          start: `${y}-${mm}-16`,
          end,
          index: slots.length + 1,
        });
      }
    }
    return slots;
  }

  const step = periodType === "weekly" ? 7 : 14;
  const gridStart: string = anchor ?? interval.start;
  const ys = interval.start;
  const ye = interval.end;

  const candidates: string[] = [];
  // Back-fill so a slot that starts in the prior year but ends in `year` counts (weekly crossing 31 Dec).
  for (let d = gridStart; addDays(d, step - 1).localeCompare(ys) >= 0; d = addDays(d, -step)) {
    candidates.push(d);
  }
  // Forward-fill while each slot's END still lies within the year.
  for (let d = addDays(gridStart, step); addDays(d, step - 1).localeCompare(ye) <= 0; d = addDays(d, step)) {
    candidates.push(d);
  }

  const prefix = periodType === "weekly" ? "W" : "BW";
  return [...new Set(candidates)]
    .map((start) => ({ start, end: addDays(start, step - 1) }))
    .filter((s) => withinFiscalYear(s.end, year, fiscalStartMonth))
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((s, i) => ({
      // Review PR 10 item 2: the dates are the label and `BW17` is the code.
      label: formatDateRange(s.start, s.end),
      code: `${prefix}${i + 1}`,
      start: s.start,
      end: s.end,
      index: i + 1,
    }));
}

/** Slot indexes that have at least one uploaded period, via the shared slot model. */
export function coveredSlotIndexes(
  actual: readonly { periodEnd: string }[],
  expected: readonly ExpectedSlot[],
  cadence: PeriodType,
): Set<number> {
  const covered = new Set<number>();
  for (const p of actual) {
    const slot = assignSlot(p, cadence, expected);
    if (slot) covered.add(slot.index);
  }
  return covered;
}

/**
 * Missing periods: expected slots with no uploaded period at or before the newest
 * covered slot.
 *
 * Leading gaps ARE flagged — a year whose first upload is March is missing
 * January and February. (The old comment here claimed they never were, which
 * contradicted the code and its own test; finding C17/P19.) Only the future,
 * after the last upload, is excluded.
 */
export function detectMissingPeriods(
  actual: readonly { periodEnd: string }[],
  expected: readonly ExpectedSlot[],
  cadence: PeriodType = "monthly",
): ExpectedSlot[] {
  const covered = coveredSlotIndexes(actual, expected, cadence);
  if (covered.size === 0) return [];
  const lastCovered = Math.max(...covered);
  return expected.filter((s) => s.index <= lastCovered && !covered.has(s.index));
}

/** Expected slots that still lie in the future after the last upload. */
export function futureExpectedPeriods(
  actual: readonly { periodEnd: string }[],
  expected: readonly ExpectedSlot[],
  cadence: PeriodType = "monthly",
): ExpectedSlot[] {
  const covered = coveredSlotIndexes(actual, expected, cadence);
  if (covered.size === 0) return [...expected];
  const lastCovered = Math.max(...covered);
  return expected.filter((s) => s.index > lastCovered);
}

/**
 * **The label a period carries on the slot calendar** (review PR 12.5).
 *
 * The periods list wrote its own label from the period's **start** month, so a
 * 26 Dec 2026 – 25 Jan 2027 monthly payroll read "December 2026" there and
 * "Jan 2027" on the annual view — the same register named after two different
 * months on two screens. `assignSlot` places a period on the slot its **end**
 * date falls in, and this names it by the same rule, so the two cannot
 * disagree.
 *
 * It takes no calendar, which is the point: naming a period does not require
 * generating a year of slots, and a label function that needed the fiscal
 * start month to render a row would be a worse trade than this. Where a
 * calendar does exist, prefer `assignSlot(...).label` and `.code` directly.
 */
export function periodSlotLabel(
  cadence: string,
  start: string,
  end: string,
): { label: string; code: string } {
  const endDate = parseISO(end);
  const year = endDate.getUTCFullYear();
  const month = MONTH_NAMES[endDate.getUTCMonth()] ?? "";

  switch (cadence) {
    case "monthly":
      return { label: `${month} ${year}`, code: month };
    case "bi_monthly": {
      // The half is the half the period *ends* in, for the same reason.
      const half = endDate.getUTCDate() <= 15 ? "B1" : "B2";
      return { label: `${half} ${month} ${year}`, code: `${half} ${month}` };
    }
    default:
      // Weekly and bi-weekly are dated, and the year is part of the date — a
      // weekly label read "Week of Mar 02" with no year anywhere on the row.
      return { label: formatDateRange(start, end), code: formatDateRange(start, end) };
  }
}
