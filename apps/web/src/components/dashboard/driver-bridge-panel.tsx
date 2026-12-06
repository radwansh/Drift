"use client";

import { useMemo } from "react";
import type { DriverBridge } from "@saas/payroll-core";
import { Panel, Variance } from "@/components/cv";
import { formatMoney } from "@/components/annual/annual-utils";
import { Waterfall, type WaterfallRow } from "@/components/annual/waterfall";

interface DriverBridgePanelProps {
  drivers: DriverBridge;
  currency: string;
  /** The period compared against, e.g. "February 2027". */
  previousLabel?: string;
  currentLabel?: string;
}

/**
 * **Why the pay run cost what it did** (review PR 9.1).
 *
 * The Dashboard had no answer to that. It showed a net variance, a
 * distribution, a department table and a "Variance by pay component" chart that
 * looked like an explanation and was not one: it plotted every column on one
 * money axis, so Australian February to March 2027 drew bars summing to
 * 141,940.71 against a gross change of +99,755.21 — PAYG withholding, employer
 * super and overtime **hours** as dollars, all on the same axis.
 *
 * This reads `summary.drivers`, whose lines sum to the change exactly and whose
 * endpoints are the same `totalEmploymentCost` the first KPI shows. The
 * reconciliation is stated under the chart rather than assumed, because a
 * bridge a reader checks once and finds 300.00 out costs the whole screen its
 * credibility.
 *
 * Each line names the columns behind it, since one category is not always one
 * answer: the classifier reads "Bonus" and "Commission" under one
 * `bonus_commission` category — correctly, both being variable pay — so a year
 * that moved 9,946.90 of bonus and 6,277.47 of commission has one line and two
 * facts.
 */
export function DriverBridgePanel({
  drivers,
  currency,
  previousLabel,
  currentLabel,
}: DriverBridgePanelProps) {
  const rows = useMemo(
    () => buildDriverWaterfall(drivers, previousLabel, currentLabel),
    [drivers, previousLabel, currentLabel],
  );

  /**
   * **Nothing moved, so there is nothing to explain.** A waterfall of two
   * identical totals and no steps is a chart that says "no change" in the most
   * expensive way available.
   */
  if (drivers.lines.length === 0) {
    return (
      <Panel
        headingId="dashboard-drivers-h"
        title="Why the cost moved"
        description={`The pay run cost ${formatMoney(drivers.end, currency)}, the same as ${
          previousLabel ?? "the previous period"
        }.`}
      >
        <p className="m-0 text-sm leading-5 text-cv-ink-muted">
          No component moved between these two registers.
        </p>
      </Panel>
    );
  }

  const named = drivers.lines.reduce((total, line) => total + line.amount, 0);

  return (
    <Panel
      headingId="dashboard-drivers-h"
      title="Why the cost moved"
      description={`From ${formatMoney(drivers.start, currency)}${
        previousLabel ? ` in ${previousLabel}` : ""
      } to ${formatMoney(drivers.end, currency)}${
        currentLabel ? ` in ${currentLabel}` : ""
      }. Every line is gross plus employer costs, and they add to the change.`}
    >
      <div className="flex flex-col gap-6">
        <Waterfall
          rows={rows}
          currency={currency}
          label={`Driver bridge from ${formatMoney(
            drivers.start,
            currency,
          )} to ${formatMoney(drivers.end, currency)}, a change of ${formatMoney(
            drivers.change,
            currency,
          )}.`}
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
                      .slice(0, 3)
                      .map((k) => `${k.key} ${formatMoney(k.amount, currency)}`)
                      .join(" · ")}
                    {line.keys.length > 3 && ` · and ${line.keys.length - 3} more`}
                  </span>
                )}
              </span>
              <Variance
                value={line.amount}
                format={(absolute) => formatMoney(absolute, currency)}
              />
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
    </Panel>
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
  previousLabel?: string,
  currentLabel?: string,
): WaterfallRow[] {
  const rows: WaterfallRow[] = [
    {
      label: previousLabel ?? "Previous",
      kind: "total",
      base: 0,
      span: drivers.start,
      value: drivers.start,
    },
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

  rows.push({
    label: currentLabel ?? "This period",
    kind: "total",
    base: 0,
    span: drivers.end,
    value: drivers.end,
  });

  return rows;
}
