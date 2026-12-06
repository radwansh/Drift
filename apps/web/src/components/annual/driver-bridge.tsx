"use client";

import { useMemo } from "react";
import type { DriverBridge } from "@saas/payroll-core";
import { Variance } from "@/components/cv";
import { formatMoney } from "@/components/annual/annual-utils";
import { Waterfall, type WaterfallRow } from "@/components/annual/waterfall";

interface DriverBridgeChartProps {
  drivers: DriverBridge;
  currency: string;
  /** What the opening total is, e.g. "February 2027" or "2025". */
  startLabel: string;
  endLabel: string;
  /** How many keys to name under each line before summarising the rest. */
  maxKeys?: number;
}

/**
 * **A driver bridge, drawn** (review PR 9.1): the waterfall, a line per driver
 * with the columns behind it, and the tie-out.
 *
 * Shared by the Dashboard panel and the year-on-year panel, because the two
 * read the same `DriverBridge` and a second copy of this is a second place for
 * the tie-out row to go missing. `components/annual/waterfall.tsx` and
 * `annual-utils.ts` are shared presentation primitives rather than part of the
 * gated annual dashboard, and this joins them.
 */
export function DriverBridgeChart({
  drivers,
  currency,
  startLabel,
  endLabel,
  maxKeys = 3,
}: DriverBridgeChartProps) {
  const rows = useMemo(
    () => buildDriverWaterfall(drivers, startLabel, endLabel),
    [drivers, startLabel, endLabel],
  );

  const named = drivers.lines.reduce((total, line) => total + line.amount, 0);

  return (
    <div className="flex flex-col gap-6">
      <Waterfall
        rows={rows}
        currency={currency}
        label={`Driver bridge from ${formatMoney(drivers.start, currency)} to ${formatMoney(
          drivers.end,
          currency,
        )}, a change of ${formatMoney(drivers.change, currency)}.`}
      />

      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 border-b border-cv-line pb-1 text-xs leading-4 text-cv-ink-subtle">
          <span>Driver</span>
          <span className="text-right">Change</span>
        </div>

        {drivers.lines.map((line) => (
          <div
            key={line.id}
            className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-1 text-sm leading-5"
          >
            <span className="flex min-w-0 flex-col">
              <span className="text-cv-ink">{line.label}</span>
              {line.keys.length > 0 && (
                <span className="text-xs leading-4 text-cv-ink-subtle">
                  {line.keys
                    .slice(0, maxKeys)
                    .map((k) => `${k.key} ${formatMoney(k.amount, currency)}`)
                    .join(" · ")}
                  {line.keys.length > maxKeys && ` · and ${line.keys.length - maxKeys} more`}
                </span>
              )}
            </span>
            <Variance value={line.amount} format={(absolute) => formatMoney(absolute, currency)} />
          </div>
        ))}

        {/*
          The tie-out, on the screen. `other` already absorbs the residual by
          construction, so this can only disagree if a line were dropped
          between the engine and here — which is exactly the mistake worth
          showing a reader rather than hiding.
        */}
        <div className="mt-1 grid grid-cols-[1fr_auto] items-baseline gap-x-4 border-t border-cv-line pt-2 text-sm leading-5">
          <span className="font-medium text-cv-ink">Total change</span>
          <Variance
            value={named}
            format={(absolute) => formatMoney(absolute, currency)}
            size="md"
          />
        </div>
      </div>
    </div>
  );
}

/**
 * A driver bridge as waterfall rows: the opening total, one step per line, the
 * closing total.
 *
 * A total starts at zero and only steps accumulate — the rule the annual
 * bridge's v1 broke. A step that reduces the cost sits *below* where the
 * running total lands, which is why its pedestal is computed after the
 * subtraction and the increase's before the addition.
 */
export function buildDriverWaterfall(
  drivers: DriverBridge,
  startLabel: string,
  endLabel: string,
): WaterfallRow[] {
  const rows: WaterfallRow[] = [
    { label: startLabel, kind: "total", base: 0, span: drivers.start, value: drivers.start },
  ];

  let running = drivers.start;
  for (const line of drivers.lines) {
    if (line.amount >= 0) {
      rows.push({
        label: line.label,
        kind: "increase",
        base: running,
        span: line.amount,
        value: line.amount,
      });
      running += line.amount;
    } else {
      running += line.amount;
      rows.push({
        label: line.label,
        kind: "decrease",
        base: running,
        span: -line.amount,
        value: line.amount,
      });
    }
  }

  rows.push({ label: endLabel, kind: "total", base: 0, span: drivers.end, value: drivers.end });

  return rows;
}
