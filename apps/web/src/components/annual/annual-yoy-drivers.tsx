"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { formatMoney } from "@/components/annual/annual-utils";
import { DriverBridgeChart } from "@/components/annual/driver-bridge";

interface AnnualYoYDriversProps {
  summary: AnnualSummary | null;
}

/**
 * **Why the year moved** (review PR 9.1).
 *
 * The year-on-year strip above shows five percentages and says nothing about
 * what produced them. This is the same comparison decomposed: the headcount
 * taken out first at last year's cost per head, then every category stated per
 * head, so a workforce 2% larger is not reported as a 2% pay rise.
 *
 * ## Why the headcount line is priced on the strip's own figure
 *
 * There are two defensible average headcounts in this product — the mean of the
 * period-end *employed* counts, and the mean of the registers' row counts — and
 * the bridge's divisor moves every line. On the US year they give −7,240.50 and
 * −18,139.15 for the same headcount step. The strip above prints the row-count
 * mean beside "Cost per head", so the bridge is priced on that one: a reader who
 * cannot reproduce the headcount line from the figures next to it has no way to
 * check any of the others.
 *
 * ## Comparable slots only
 *
 * Both sides cover the same slot positions, so a year missing a register is
 * compared against the matching gap rather than against a fuller year. That is
 * `comparablePeriods` on the strip, and it is why a `Calendar` line cannot
 * appear here — though `bridgeAggregates` raises one where it can, because a
 * 27-fortnight year is a real thing and reporting it as a pay rise is not.
 */
export function AnnualYoYDrivers({ summary }: AnnualYoYDriversProps) {
  if (!summary) {
    return <Skeleton className="h-64 w-full rounded-cv-lg" />;
  }

  const yoy = summary.yoy;
  /**
   * **No panel rather than an empty one.** `drivers` is null when a comparable
   * slot has no category totals, and a bridge missing one slot is wrong rather
   * than short — so nothing is drawn and the percentages above stand alone.
   */
  if (!yoy.available || yoy.drivers === null || yoy.drivers.lines.length === 0) return null;

  const currency = summary.currency;
  const previousLabel = String(summary.year - 1);
  const currentLabel = String(summary.year);

  return (
    <Panel
      headingId="annual-yoy-drivers-h"
      title="Why the year moved"
      description={`${previousLabel} to ${currentLabel}, like-for-like over ${
        yoy.comparablePeriods
      } periods: ${formatMoney(yoy.drivers.start, currency)} to ${formatMoney(
        yoy.drivers.end,
        currency,
      )}. Headcount comes out first at ${previousLabel}'s cost per head (${yoy.previous.headcount.toFixed(
        1,
      )} to ${yoy.current.headcount.toFixed(1)} heads); every other line is stated per head.`}
    >
      <DriverBridgeChart
        drivers={yoy.drivers}
        currency={currency}
        startLabel={previousLabel}
        endLabel={currentLabel}
      />
    </Panel>
  );
}
