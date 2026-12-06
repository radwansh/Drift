"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { EARNING_CATEGORIES, type Category } from "@saas/payroll-core";
import { Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/annual/chart-frame";
import { formatAxisMoney } from "@/components/annual/annual-utils";
import { formatComponentName, formatCurrency } from "@/lib/utils";
import {
  BAR_RADIUS_HORIZONTAL,
  CHART,
  axisProps,
  categoryAxisProps,
  deltaColor,
  tooltipProps,
} from "@/lib/chart-palette";

interface ComponentItem {
  component: string;
  totalChange: number;
  employeeCount: number;
  category: Category;
}

interface ComponentBreakdownProps {
  components?: ComponentItem[];
  currency: string;
  /** "July 2026 vs June 2026", for the description. */
  comparisonLabel?: string;
}

const MINUS = "−";

const EARNINGS = new Set<Category>(EARNING_CATEGORIES);

function signed(amount: number, currency: string): string {
  if (amount === 0) return formatCurrency(0, currency);
  return `${amount > 0 ? "+" : MINUS}${formatCurrency(Math.abs(amount), currency)}`;
}

/**
 * The total change in each **earnings** component (redesign canvas: Dashboard,
 * "Variance by pay component").
 *
 * A variance chart diverges from a zero baseline: increases rust, decreases cobalt, the
 * baseline in chart-axis. It replaces seven hard-coded hex colours keyed on component
 * names, which gave "deduction" red and "commission" green: a hue per component is the
 * categorical palette's job, and this chart is about direction.
 *
 * ## Earnings only, and that is the fix (review PR 9.1)
 *
 * It used to plot every money column, so one axis carried pay, the tax withheld
 * from it and the employer's cost on top of it. Australian February to March
 * 2027 drew bars summing to 141,940.71 against a gross change of +99,755.21,
 * and a reader adding them up got a number that is not any figure on the page —
 * PAYG withholding moves *with* gross, so counting both counts the same pay
 * twice.
 *
 * Deductions and employer costs did not become invisible: they are lines on
 * "Why the cost moved", whose own total is the pay run's cost and whose lines
 * add to its change. So this chart answers the narrower question it can answer
 * honestly — which earnings columns moved — and the bridge answers the wide
 * one.
 */
export function ComponentBreakdown({
  components,
  currency,
  comparisonLabel,
}: ComponentBreakdownProps) {
  const rows = (components ?? [])
    .filter((c) => EARNINGS.has(c.category))
    .map((c) => ({ ...c, name: formatComponentName(c.component) }))
    .sort((a, b) => b.totalChange - a.totalChange);

  return (
    <Panel
      headingId="comp-h"
      title="Variance by earnings component"
      description={`Change in each earnings column${comparisonLabel ? `, ${comparisonLabel}` : ""}. Deductions and employer costs are on "Why the cost moved".`}
    >
      {!components ? (
        <div className="space-y-3" aria-busy="true">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-6 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="m-0 py-10 text-center text-sm leading-5 text-cv-ink-subtle">
          No earnings component changed.
        </p>
      ) : (
        <>
          <ChartFrame
            label={`Variance by earnings component: ${rows.map((r) => `${r.name} ${signed(r.totalChange, currency)}`).join(", ")}`}
            rowHeader="Component"
            columns={["Total change", "Employees"]}
            rows={rows.map((r) => ({
              name: r.name,
              values: [signed(r.totalChange, currency), String(r.employeeCount)],
            }))}
          >
            <ResponsiveContainer width="100%" height={Math.max(160, rows.length * 34 + 40)}>
              <BarChart
                data={rows}
                layout="vertical"
                margin={{ top: 4, right: 16, left: 0, bottom: 4 }}
              >
                <CartesianGrid stroke={CHART.grid} horizontal={false} vertical />
                <XAxis
                  type="number"
                  tickFormatter={(v: number) => formatAxisMoney(v)}
                  {...axisProps}
                />
                <YAxis type="category" dataKey="name" width={150} {...categoryAxisProps} />
                <ReferenceLine x={0} stroke={CHART.axis} />
                <Tooltip
                  {...tooltipProps}
                  formatter={(value: number) => [signed(value, currency), "Total change"]}
                />
                <Bar
                  dataKey="totalChange"
                  radius={BAR_RADIUS_HORIZONTAL}
                  maxBarSize={22}
                  isAnimationActive={false}
                >
                  {rows.map((entry) => (
                    <Cell key={entry.component} fill={deltaColor(entry.totalChange)} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </ChartFrame>
          <ul className="m-0 mt-4 flex list-none flex-wrap gap-4 p-0 text-xs leading-4 text-cv-ink-muted">
            <li className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-cv-xs bg-cv-delta-down" />
              Decrease
            </li>
            <li className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-cv-xs bg-cv-delta-up" />
              Increase
            </li>
          </ul>
        </>
      )}
    </Panel>
  );
}
