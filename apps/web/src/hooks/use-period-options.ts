"use client";

import { useMemo } from "react";
import { trpc } from "@/lib/trpc";
import { formatPeriodLabel } from "@/lib/date";

export interface PeriodOption {
  id: string;
  label: string;
  periodType: string;
  periodStart: string;
  periodEnd: string;
}

/**
 * The company's ready periods, oldest first, for the comparison pickers
 * (step 3.4 of docs/ANNUAL_PAGE_FIX_PLAN.md).
 *
 * Both the dashboard and the detailed view used to read `usePayrollStore`,
 * which held whatever had been uploaded in the current tab and nothing else —
 * so a reload emptied them and a period loaded from the server could not be
 * compared at all. They now share this query.
 *
 * Only `ready` periods are offered: a period is marked ready after its
 * snapshots and aggregates are written, so anything else has nothing to
 * compare.
 */
/**
 * **The cadences a company actually has, most recent first** (review PR 12.2).
 *
 * Pure, and exported so it can be tested without a renderer: `[0]` is the
 * cadence of the most recent period, which is what the Dashboard and the
 * Detailed View default their control to.
 *
 * Takes the periods in the chronological order `usePeriodOptions` sorts them
 * into (oldest first) and walks backwards, so "most recent" is the newest
 * period's cadence rather than the newest *first appearance* of one.
 */
export function cadencesOf(periods: readonly { periodType: string }[]): string[] {
  const seen: string[] = [];
  for (let i = periods.length - 1; i >= 0; i -= 1) {
    const type = periods[i]!.periodType;
    if (!seen.includes(type)) seen.push(type);
  }
  return seen;
}

export function usePeriodOptions(periodType?: string) {
  /**
   * **One query, unfiltered** (review PR 12.2).
   *
   * This used to pass `periodType` to the server, which meant the caller had
   * to know the company's cadence before it could ask what cadences the
   * company has. Fetching the ready periods once and filtering below answers
   * both from the same request: which cadences exist, and which periods are in
   * the chosen one.
   */
  const query = trpc.payrollPeriods.list.useQuery({
    page: 1,
    pageSize: 100,
    status: "ready",
  });

  const allPeriods = useMemo<PeriodOption[]>(() => {
    const rows = query.data?.data ?? [];
    return rows
      .map((row) => ({
        id: row.id,
        label: formatPeriodLabel(row.periodType, row.periodStart, row.periodEnd),
        periodType: row.periodType,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
      }))
      // `list` orders by createdAt desc; chronological order is what the
      // "previous -> current" pickers need.
      .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  }, [query.data]);

  /**
   * **The cadences this company actually has, newest first** (review PR 12.2).
   *
   * `cadences[0]` is the cadence of the company's most recent ready period,
   * which is what the control defaults to. The company's *declared* pay
   * frequency is a settings key review PR 12.4 adds; until it exists, the
   * register the company last uploaded is the better evidence than a
   * hard-coded "monthly" — which is what the Dashboard defaulted to, so a
   * bi-weekly company read "Monthly" above pickers listing its fortnights.
   *
   * One entry means there is nothing to choose, and the control hides itself.
   */
  const cadences = useMemo<string[]>(() => cadencesOf(allPeriods), [allPeriods]);

  /**
   * Filtered to the chosen cadence. Two periods of different cadences cannot
   * be compared meaningfully — a fortnight against a month is a 2x variance
   * that is nothing but the calendar — so the pickers must not offer the mix.
   */
  const periods = useMemo<PeriodOption[]>(
    () => (periodType ? allPeriods.filter((p) => p.periodType === periodType) : allPeriods),
    [allPeriods, periodType],
  );

  return {
    periods,
    allPeriods,
    cadences,
    isLoading: query.isLoading,
    error: query.error,
  };
}
