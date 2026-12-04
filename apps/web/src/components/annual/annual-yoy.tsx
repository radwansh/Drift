"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { Variance } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCompact, formatPct } from "@/components/annual/annual-utils";

interface AnnualYoYProps {
  summary: AnnualSummary | null;
}

/**
 * A change, with an arrow, a sign and a colour (review PR 8.4).
 *
 * The panel printed `formatPct`, which is **unsigned**: a 4.4% rise and a 4.4%
 * fall rendered identically, on the one card whose whole job is direction.
 * `<Variance>` carries the arrow and the sign, rust for up and cobalt for
 * down, with the word in the label rather than in the colour.
 */
function Change({ label, pct, sub }: { label: string; pct: number | null; sub?: string }) {
  return (
    <div className="min-w-0">
      <p className="m-0 text-xs leading-4 text-cv-ink-subtle">{label}</p>
      <span className="mt-0.5 block">
        {pct === null ? (
          <span className="text-lg font-semibold leading-6 text-cv-ink-muted">—</span>
        ) : (
          <Variance value={pct} size="lg" format={(n) => formatPct(Math.abs(n))} />
        )}
      </span>
      {sub && <p className="m-0 mt-0.5 text-xs leading-4 text-cv-ink-subtle">{sub}</p>}
    </div>
  );
}

/**
 * Year-on-year, like for like (step 43), on Ink & Signal.
 *
 * Review PR 8.4: the panel showed gross and net only, through an unsigned
 * percentage. Total employment cost, employer cost and cost per head were all
 * computed in `yoy.ts` and shown nowhere — and cost per head is the one a board
 * asks about, because it separates "we are paying more people" from "people are
 * costing more". US 2026 is +4.38% gross and +4.19% cost per head on 0.21%
 * fewer people: the rise is not headcount.
 */
export function AnnualYoY({ summary }: AnnualYoYProps) {
  if (!summary) {
    return <Skeleton className="h-16 w-full rounded-cv-lg" />;
  }

  if (!summary.yoy.available) return null;

  const yoy = summary.yoy;
  const currency = summary.currency;
  return (
    <section
      data-slot="card"
      aria-label="Year-on-year"
      className="flex min-w-0 flex-wrap items-center gap-x-8 gap-y-3 rounded-cv-lg border border-cv-line bg-cv-surface p-4"
    >
      <div className="min-w-0">
        <p className="m-0 text-base font-semibold leading-6 text-cv-ink">Year-on-year</p>
        <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
          Like-for-like, {yoy.comparablePeriods} periods
        </p>
      </div>
      <Change
        label="Total employment cost"
        pct={yoy.changePct.totalEmploymentCost}
        sub={`${formatCompact(yoy.current.totalEmploymentCost, currency)} vs ${formatCompact(
          yoy.previous.totalEmploymentCost,
          currency,
        )}`}
      />
      <Change
        label="Gross"
        pct={yoy.changePct.gross}
        sub={`${formatCompact(yoy.currentGross, currency)} vs ${formatCompact(
          yoy.previousGross,
          currency,
        )}`}
      />
      <Change label="Net" pct={yoy.changePct.net} />
      <Change
        label="Employer cost"
        pct={yoy.changePct.employerCost}
        sub={`${formatCompact(yoy.current.employerCost, currency)} vs ${formatCompact(
          yoy.previous.employerCost,
          currency,
        )}`}
      />
      {/* The figure that separates "more people" from "people cost more". */}
      <Change
        label="Cost per head"
        pct={yoy.changePct.costPerHead}
        sub={`${formatCompact(yoy.current.costPerHead, currency)} on ${yoy.current.headcount.toFixed(
          1,
        )} heads`}
      />
      {yoy.forecastVsLastYearPct !== null && (
        <Change label="Forecast year vs last full year" pct={yoy.forecastVsLastYearPct} />
      )}
    </section>
  );
}
