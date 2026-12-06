"use client";

import { useMemo } from "react";
import type { AnnualSummary } from "@saas/payroll-core";
import { Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ComposedChart,
  Bar,
  Line,
  ReferenceLine,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import { formatCount, formatPct } from "@/components/annual/annual-utils";
import { ChartFrame } from "@/components/annual/chart-frame";
import { CHART, axisProps, categoryAxisProps, gridProps, tooltipProps } from "@/lib/chart-palette";

interface AnnualHeadcountChartProps {
  summary: AnnualSummary | null;
}

/** The line is the roster; joiners are an increase, leavers a decrease. */
const JOINER_FILL = CHART.up;
const LEAVER_FILL = CHART.down;
const HEADCOUNT_STROKE = CHART.current;

/**
 * Headcount with joiners and leavers (step 35, finding U4), on Ink & Signal.
 *
 * Three fixes. The flows were plotted on the headcount axis, so four joiners
 * against a 0–140 scale were a sliver one pixel tall; they now sit in their own
 * panel on their own scale, joiners above a zero line and leavers below it. The
 * legend swatches were set with a Tailwind `className`, which Recharts does not
 * apply to its legend marks, so both rendered black and vanished in dark mode —
 * fills are now explicit and the legend is plain text. And the x axis used the
 * month of the period end date, so a weekly payroll read "Jan Jan Jan Jan"; it
 * uses the engine's slot labels — `code` on the axis (W1…W52) and the dated
 * `label` in the tooltip and the accessible data table (review PR 10).
 */
export function AnnualHeadcountChart({ summary }: AnnualHeadcountChartProps) {
  const data = useMemo(() => {
    if (!summary) return [];
    const actualRows = summary.periods.filter((p) => p.kind === "actual");
    return summary.headcount.perPeriod.map((p, i) => {
      const row = actualRows[i];
      return {
        // `p.code` and `p.label` are the slot's own now — `computeHeadcountFlows`
        // is given `labelOf` — so the row lookup is only a fallback for a
        // caller that supplied no slot indexes.
        label: p.code || row?.code || p.periodEnd,
        fullLabel: p.label || row?.label || p.periodEnd,
        headcount: p.headcount,
        paid: p.paid,
        joiners: p.joiners,
        // Leavers are drawn downward from zero, **in the period the
        // termination date falls in** rather than the one after it (PR 6.2).
        leaversNegative: p.leavers === null ? null : -p.leavers,
        leavers: p.leavers,
        leaverBasis: p.leaverBasis,
        spansGap: p.spansGap,
      };
    });
  }, [summary]);

  const flowMax = useMemo(() => {
    const values = data.flatMap((d) => [d.joiners ?? 0, d.leavers ?? 0]);
    return Math.max(1, ...values);
  }, [data]);

  const turnover = summary?.headcount.turnoverRate ?? null;
  const annualised = summary?.headcount.annualisedTurnoverRate ?? null;
  /**
   * **One figure for a complete year** (PR 6.2). A full twelve months printed
   * "10.5% · 10.5% annualised", which reads as two measurements and is one.
   */
  const showAnnualised = summary !== null && !summary.headcount.complete && annualised !== null;

  return (
    <Panel
      headingId="annual-headcount-h"
      title="Headcount, joiners and leavers"
      /* Turnover in the subtitle, per KPI 9 — it was computed but never shown. */
      description={`Turnover ${formatPct(turnover)}${
        showAnnualised ? ` · ${formatPct(annualised)} annualised` : ""
      }`}
    >
      {!summary ? (
        <Skeleton className="h-[320px] w-full" />
      ) : data.length === 0 ? (
        <p className="m-0 flex h-[320px] items-center justify-center text-sm leading-5 text-cv-ink-subtle">
          No headcount data
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <ChartFrame
            label={`Employed at each period end for ${summary.year}, with the number paid, joiners and leavers.`}
            columns={["Employed", "Paid", "Joiners", "Leavers"]}
            rows={data.map((d) => ({
              name: d.fullLabel,
              values: [
                formatCount(d.headcount),
                formatCount(d.paid),
                d.joiners === null ? "not known" : formatCount(d.joiners),
                // "not yet known" is a third answer, and never 0.
                d.leavers === null ? "not yet known" : formatCount(d.leavers),
              ],
            }))}
            className="h-[200px]"
          >
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="label" tick={false} axisLine={false} tickLine={false} height={0} />
                <YAxis width={44} {...axisProps} tickMargin={8} allowDecimals={false} />
                <Tooltip
                  {...tooltipProps}
                  formatter={(v: number) => [formatCount(Number(v)), "Headcount"]}
                  labelFormatter={(_l, payload) =>
                    (payload?.[0]?.payload as { fullLabel?: string } | undefined)?.fullLabel ?? ""
                  }
                />
                <Line
                  type="monotone"
                  dataKey="headcount"
                  stroke={HEADCOUNT_STROKE}
                  strokeWidth={2}
                  dot={{ r: 2 }}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </ChartFrame>

          {/* Flows in their own panel, on their own scale. The figures are in the
              hidden data table above, which carries all three series. */}
          <div className="h-[120px] w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={data}
                margin={{ top: 0, right: 8, left: 8, bottom: 8 }}
                stackOffset="sign"
              >
                <CartesianGrid {...gridProps} />
                <XAxis
                  dataKey="label"
                  {...categoryAxisProps}
                  tickMargin={8}
                  interval="preserveStartEnd"
                />
                <YAxis
                  width={44}
                  domain={[-flowMax, flowMax]}
                  {...axisProps}
                  tickMargin={8}
                  allowDecimals={false}
                  tickFormatter={(v: number) => formatCount(Math.abs(v))}
                />
                <ReferenceLine y={0} stroke={CHART.axis} />
                <Tooltip
                  {...tooltipProps}
                  formatter={(v: number, name) => [
                    formatCount(Math.abs(Number(v))),
                    name === "leaversNegative" ? "Leavers" : "Joiners",
                  ]}
                  labelFormatter={(_l, payload) =>
                    (payload?.[0]?.payload as { fullLabel?: string } | undefined)?.fullLabel ?? ""
                  }
                />
                <Bar
                  dataKey="joiners"
                  fill={JOINER_FILL}
                  maxBarSize={18}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="leaversNegative"
                  fill={LEAVER_FILL}
                  maxBarSize={18}
                  isAnimationActive={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          {/* A text legend, rather than relying on swatch colour alone. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-cv-line pt-3 text-xs leading-4 text-cv-ink-muted">
            <span className="inline-flex items-center gap-1.5">
              <svg
                width={12}
                height={10}
                viewBox="0 0 12 10"
                aria-hidden="true"
                className="flex-none"
              >
                <line x1={0} y1={5} x2={12} y2={5} stroke={HEADCOUNT_STROKE} strokeWidth={2} />
              </svg>
              Headcount
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 flex-none rounded-cv-xs"
                style={{ background: JOINER_FILL }}
              />
              Joiners (above the line)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 flex-none rounded-cv-xs"
                style={{ background: LEAVER_FILL }}
              />
              Leavers (below the line)
            </span>
            {/* How the leaver bars were reached, stated rather than implied
                (PR 6.2). A bar drawn from a termination date and one inferred
                from an absence are different kinds of claim. */}
            {data.some((d) => d.leaverBasis === "termination_date") && (
              <span>Leavers by termination date.</span>
            )}
            {data.some((d) => d.leaverBasis === "inferred_from_absence") && (
              <span>Some leavers inferred from absence, with no termination date mapped.</span>
            )}
            {data.some((d) => d.leaverBasis === "not_yet_known") && (
              <span>
                Recent leavers are not yet known: an absence needs two later periods to confirm.
              </span>
            )}
            {data.some((d) => d.joiners === null) && (
              <span>First period has no hire dates or prior roster, so its flows are unknown.</span>
            )}
            {data.some((d) => d.spansGap) && (
              <span>Some flows span a period that was not uploaded.</span>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}
