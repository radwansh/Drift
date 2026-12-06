"use client";

import { useEffect, useState } from "react";
import {
  BarChart,
  Bar,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
} from "recharts";
import { formatAxisMoney, formatMoney } from "@/components/annual/annual-utils";
import { ChartFrame } from "@/components/annual/chart-frame";
import { CHART, axisProps, categoryAxisProps, gridProps } from "@/lib/chart-palette";

/**
 * **One waterfall, two bridges** (review PR 9.1).
 *
 * The chart body was inside `annual-bridge.tsx`, drawing the gross-to-net
 * composition. The driver bridge is a different question — why a total *moved*,
 * not what a total is *made of* — but the drawing is the same drawing, and the
 * parts of it that are easy to get wrong are the parts worth having once: the
 * invisible pedestal, the narrow layout, the labels on the bars, and the hidden
 * data table that makes a chart readable without sight.
 *
 * A shared presentation primitive, beside `chart-frame.tsx` and
 * `annual-utils.ts`, which CLAUDE.md already records as shared rather than part
 * of the gated annual dashboard.
 *
 * **The pedestal is the whole trick.** Each row is two stacked bars: `base` is
 * drawn transparent and `span` is the visible one, so a step that starts at
 * 502,740.66 and rises 72,000.00 is a bar floating at the right height rather
 * than a bar from zero. v1 of the annual bridge ran one running total across
 * the totals as well as the steps, so Net was drawn on top of the accumulated
 * deductions and the axis went to 8M for a 3.09M gross — the one chart whose
 * job was to explain where gross goes was the most wrong thing on the page.
 */

export type StepKind = "total" | "decrease" | "increase";

export interface WaterfallRow {
  label: string;
  kind: StepKind;
  /** Invisible pedestal the visible bar sits on. */
  base: number;
  /** Height of the visible bar. */
  span: number;
  /** The signed amount this row represents, for labels and the data table. */
  value: number;
}

/**
 * Subtotals in ink, amounts that reduce in cobalt, amounts that add in rust —
 * and never a third hue. Colour means change, and a total is not a change.
 */
const STEP_FILL: Record<StepKind, string> = {
  decrease: CHART.down,
  increase: CHART.up,
  total: CHART.current,
};

/** Below 640px the chart turns horizontal, where the labels have room. */
export function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const apply = () => setNarrow(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return narrow;
}

interface WaterfallProps {
  rows: WaterfallRow[];
  currency: string;
  /** Sentence describing the chart, read by screen readers. */
  label: string;
  /** Header of the row-name column in the hidden table. */
  rowHeader?: string;
  className?: string;
}

export function Waterfall({
  rows,
  currency,
  label,
  rowHeader = "Line",
  className = "h-[340px]",
}: WaterfallProps) {
  const narrow = useIsNarrow();

  /**
   * **The axis has to hold the pedestals, not just the bars.** A driver bridge
   * whose steps go down passes below its own opening total, so the floor is the
   * lowest pedestal rather than zero — clamped at zero when nothing goes below
   * it, because a cost axis starting below zero reads as a loss.
   */
  const top = Math.max(...rows.map((r) => r.base + r.span), 0);
  const floor = Math.min(...rows.map((r) => r.base), 0);

  return (
    <ChartFrame
      label={label}
      rowHeader={rowHeader}
      rows={rows.map((r) => ({ name: r.label, values: [formatMoney(r.value, currency)] }))}
      columns={["Amount"]}
      className={className}
    >
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={rows}
          layout={narrow ? "vertical" : "horizontal"}
          margin={
            narrow
              ? { top: 4, right: 56, left: 8, bottom: 4 }
              : { top: 20, right: 8, left: 8, bottom: 8 }
          }
        >
          <CartesianGrid {...gridProps} vertical={narrow} horizontal={!narrow} />
          {narrow ? (
            <>
              <XAxis
                type="number"
                domain={[floor, top]}
                {...axisProps}
                tickFormatter={formatAxisMoney}
              />
              <YAxis
                type="category"
                dataKey="label"
                width={132}
                {...categoryAxisProps}
                interval={0}
              />
            </>
          ) : (
            <>
              <XAxis
                dataKey="label"
                {...categoryAxisProps}
                tickMargin={8}
                interval={0}
                angle={-30}
                textAnchor="end"
                height={72}
              />
              <YAxis
                width={64}
                domain={[floor, top]}
                {...axisProps}
                tickMargin={8}
                tickFormatter={formatAxisMoney}
              />
            </>
          )}
          {/* The pedestal is invisible; only `span` is drawn. */}
          <Bar dataKey="base" stackId="bridge" fill="transparent" isAnimationActive={false} />
          <Bar dataKey="span" stackId="bridge" isAnimationActive={false} radius={2}>
            {rows.map((row) => (
              <Cell key={row.label} fill={STEP_FILL[row.kind]} />
            ))}
            {/* Values on the bars, so the chart is readable without an axis. */}
            <LabelList
              dataKey="value"
              position={narrow ? "right" : "top"}
              className="fill-cv-ink"
              style={{ fontSize: 11, fontFamily: "var(--cv-font-mono)" }}
              formatter={(v: number) => formatAxisMoney(Math.abs(v))}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}
