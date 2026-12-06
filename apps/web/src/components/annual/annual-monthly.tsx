"use client";

import { useMemo, useState } from "react";
import type { AnnualSummary, MonthlyBasis } from "@saas/payroll-core";
import { Panel, SegmentedControl, Notice, Badge } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ComposedChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
} from "recharts";
import { formatAxisMoney, formatMoney, formatCount } from "@/components/annual/annual-utils";
import { ChartFrame } from "@/components/annual/chart-frame";
import {
  BAR_RADIUS_VERTICAL,
  CHART,
  axisProps,
  categoryAxisProps,
  gridProps,
  tooltipProps,
} from "@/lib/chart-palette";

const KIND_LABELS = {
  actual: "Actual",
  estimated: "Part estimated",
  forecast: "Part forecast",
  missing: "Incomplete",
} as const;

type Kind = keyof typeof KIND_LABELS;

const BASIS_LABELS: Record<MonthlyBasis, string> = {
  accrual: "What it cost",
  cash: "What was paid",
};

interface AnnualMonthlyProps {
  summary: AnnualSummary | null;
}

/**
 * **Calendar months for a payroll that does not run in them** (review PR 10
 * item 1).
 *
 * Every figure in the product was "the periods whose end date falls in this
 * month". On a fortnightly payroll that is three periods in some months and two
 * in others: the US year reads 388,535.10 for May 2026 against 260,786.19 for
 * April, a 49% rise that is the number of pay days and nothing else. There was
 * no calendar-month figure anywhere to compare against, so the only month a
 * reader could see was the one the calendar invented.
 *
 * ## Two bases, named in plain words
 *
 * The toggle says "What it cost" and "What was paid" rather than "accrual" and
 * "cash", because the two questions are what a reader has and the accounting
 * words are what they would have to translate into. They are genuinely
 * different figures and the difference is the point: May cost 268,357.43 and
 * paid 388,535.10, and a reader quoting one while meaning the other is the
 * failure this panel exists to prevent.
 *
 * Both come down from `getSummary` already computed, so the toggle is a local
 * switch and costs no request — and neither view can drift from the period
 * table beside it, because both are derived from the same rows.
 *
 * ## Accrued at month end, and uncovered weekdays
 *
 * On the cost basis each month also says how much of itself had not been paid
 * by the month end — the journal an accountant posts. And a month short of its
 * own weekdays is marked rather than quietly low: by a year's own rows,
 * December stops at the last period end, because the fortnight straddling the
 * 31st ends in the next year.
 */
export function AnnualMonthly({ summary }: AnnualMonthlyProps) {
  const [basis, setBasis] = useState<MonthlyBasis>("accrual");

  const currency = summary?.currency ?? "USD";
  const view = summary ? summary.monthly[basis] : null;

  const data = useMemo(() => {
    if (!view) return [];
    return view.months.map((m) => ({
      label: m.month.slice(5) === "01" ? m.label : (m.label.split(" ")[0] ?? m.label),
      fullLabel: m.label,
      value: m.gross,
      accrued: m.grossAccrued,
      kind: m.kind as Kind,
      uncovered: m.uncoveredWeekdays,
      contributions: m.contributions.length,
    }));
  }, [view]);

  /**
   * The same money, the other way round — so the panel can state the gap rather
   * than leaving a reader to switch the toggle and remember.
   */
  const contrast = useMemo(() => {
    if (!summary) return null;
    const other: MonthlyBasis = basis === "accrual" ? "cash" : "accrual";
    const mine = summary.monthly[basis].months;
    const theirs = new Map(summary.monthly[other].months.map((m) => [m.month, m.gross]));
    let widest: { label: string; here: number; there: number } | null = null;
    for (const m of mine) {
      const there = theirs.get(m.month);
      if (there === undefined) continue;
      const gap = Math.abs(m.gross - there);
      if (widest === null || gap > Math.abs(widest.here - widest.there)) {
        widest = { label: m.label, here: m.gross, there };
      }
    }
    if (widest === null || Math.abs(widest.here - widest.there) < 1) return null;
    return { ...widest, other };
  }, [summary, basis]);

  const accruedTotal = useMemo(
    () => (view ? view.months.reduce((a, m) => a + m.grossAccrued, 0) : 0),
    [view],
  );

  return (
    <Panel
      headingId="annual-monthly-h"
      title="By calendar month"
      description={
        basis === "accrual"
          ? "Each period's cost split across the months it covers, by weekdays."
          : view?.payDatesKnown
            ? "Each period whole, in the month it was paid in."
            : "Each period whole, in the month it ended — no pay-date column is mapped."
      }
      actions={
        <>
          <SegmentedControl
            size="sm"
            label="Basis"
            options={(Object.keys(BASIS_LABELS) as MonthlyBasis[]).map((b) => ({
              value: b,
              label: BASIS_LABELS[b],
            }))}
            value={basis}
            onChange={(v) => setBasis(v as MonthlyBasis)}
          />
          {basis === "accrual" && accruedTotal > 0 && (
            <Badge tone="neutral">{formatMoney(accruedTotal, currency)} accrued</Badge>
          )}
        </>
      }
    >
      {!summary || !view ? (
        <Skeleton className="h-[300px] w-full" />
      ) : data.length === 0 ? (
        <p className="m-0 flex h-[300px] items-center justify-center text-sm leading-5 text-cv-ink-subtle">
          No periods to put into months
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <ChartFrame
            label={`Gross by calendar month for ${summary.year}, ${
              basis === "accrual" ? "apportioned by weekdays" : "by the month each period was paid in"
            }.`}
            rowHeader="Month"
            columns={
              basis === "accrual"
                ? ["Gross", "Accrued at month end", "Status", "Weekdays uncovered"]
                : ["Gross", "Status"]
            }
            rows={data.map((d) => ({
              name: d.fullLabel,
              values:
                basis === "accrual"
                  ? [
                      formatMoney(d.value, currency),
                      formatMoney(d.accrued, currency),
                      KIND_LABELS[d.kind],
                      formatCount(d.uncovered),
                    ]
                  : [formatMoney(d.value, currency), KIND_LABELS[d.kind]],
            }))}
            className="h-[300px]"
          >
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 8 }}>
                <CartesianGrid {...gridProps} />
                <XAxis
                  dataKey="label"
                  {...categoryAxisProps}
                  tickMargin={8}
                  interval="preserveStartEnd"
                />
                <YAxis width={64} {...axisProps} tickMargin={8} tickFormatter={formatAxisMoney} />
                <Tooltip
                  {...tooltipProps}
                  formatter={(value: number | string | Array<number | string>) => [
                    formatMoney(Array.isArray(value) ? Number(value[0]) : Number(value), currency),
                    "Gross",
                  ]}
                  labelFormatter={(_label, payload) => {
                    const entry = payload?.[0]?.payload as
                      | { fullLabel?: string; kind?: Kind; contributions?: number }
                      | undefined;
                    if (!entry?.fullLabel) return String(_label ?? "");
                    const periods = entry.contributions ?? 0;
                    return `${entry.fullLabel} · ${periods === 1 ? "1 period" : `${periods} periods`} · ${
                      KIND_LABELS[entry.kind ?? "actual"]
                    }`;
                  }}
                />
                <Bar
                  dataKey="value"
                  radius={BAR_RADIUS_VERTICAL}
                  maxBarSize={48}
                  isAnimationActive={false}
                >
                  {data.map((d, i) => (
                    <Cell
                      key={i}
                      // A month fed by anything other than real uploads is the
                      // "previous" grey, outlined — the same vocabulary the
                      // period chart uses, so a reader does not learn two.
                      fill={d.kind === "actual" ? CHART.current : CHART.previous}
                      stroke={d.kind === "missing" ? CHART.axis : undefined}
                      strokeWidth={d.kind === "missing" ? 1.5 : 0}
                      strokeDasharray={d.kind === "missing" ? "3 2" : undefined}
                    />
                  ))}
                </Bar>
              </ComposedChart>
            </ResponsiveContainer>
          </ChartFrame>

          {contrast !== null && (
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              {contrast.label} {basis === "accrual" ? "cost" : "paid"}{" "}
              {formatMoney(contrast.here, currency)} and{" "}
              {basis === "accrual" ? "paid" : "cost"} {formatMoney(contrast.there, currency)} — the
              widest gap in the year. The difference is which question is being asked, not a figure
              being wrong.
            </p>
          )}

          {basis === "accrual" && view.partialMonths.length > 0 && (
            <Notice tone="info" title="Some months are short of their own weekdays">
              {view.partialMonths.length === 1
                ? "1 month of this year"
                : `${view.partialMonths.length} months of this year`}{" "}
              have weekdays that no period in the range covers, so their figure is a floor:{" "}
              {view.partialMonths
                .map((key) => view.months.find((m) => m.month === key)?.label ?? key)
                .join(", ")}
              . A period straddling the year boundary belongs to the other year and is not in these
              rows. Nothing is estimated to fill the gap.
            </Notice>
          )}

          {basis === "cash" && !view.payDatesKnown && (
            <Notice tone="info" title="No pay date is mapped">
              This is by period end, which is the only date the uploads carry. Map a pay-date column
              on the next upload and this becomes the month the money actually moved — a payroll
              paid in arrears lands in the following month more often than not.
            </Notice>
          )}
        </div>
      )}
    </Panel>
  );
}

