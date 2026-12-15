import { format, parseISO, startOfMonth, endOfMonth, startOfWeek, endOfWeek } from "date-fns";
import { periodSlotLabel } from "@saas/payroll-core";

export function formatDate(dateStr: string): string {
  return format(parseISO(dateStr), "MMM dd, yyyy");
}

export function formatDateRange(start: string, end: string): string {
  return `${format(parseISO(start), "MMM dd")} – ${format(parseISO(end), "MMM dd, yyyy")}`;
}

/**
 * **The slot label, from the one place that defines it** (review PR 12.5).
 *
 * This used to name a monthly period by its **start** month, so a
 * 26 Dec 2026 – 25 Jan 2027 payroll read "December 2026" on the periods list
 * and "Jan 2027" on the annual view — one register named after two different
 * months on two screens, because `assignSlot` places a period on the slot its
 * **end** date falls in. The weekly label had no year in it at all ("Week of
 * Mar 02"), so two years of weeks were indistinguishable.
 *
 * `periodSlotLabel` in `@saas/payroll-core` is now the single definition, and
 * it applies `assignSlot`'s own rule. Nothing is re-derived here.
 */
export function formatPeriodLabel(periodType: string, start: string, end: string): string {
  return periodSlotLabel(periodType, start, end).label;
}
