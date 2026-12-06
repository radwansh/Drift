"use client";

import type { DriverBridge } from "@saas/payroll-core";
import { Panel } from "@/components/cv";
import { formatMoney } from "@/components/annual/annual-utils";
import { DriverBridgeChart } from "@/components/annual/driver-bridge";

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
 * looked like an explanation and was not one: it plotted every money column on
 * one axis, so Australian February to March 2027 drew bars summing to
 * 141,940.71 against a gross change of +99,755.21 — PAYG withholding and
 * employer super counted alongside the pay they are levied on.
 *
 * This reads `summary.drivers`, whose lines sum to the change exactly and whose
 * endpoints are the same `totalEmploymentCost` the first KPI shows. The
 * reconciliation is stated under the chart rather than assumed, because a
 * bridge a reader checks once and finds 300.00 out costs the whole screen its
 * credibility.
 */
export function DriverBridgePanel({
  drivers,
  currency,
  previousLabel,
  currentLabel,
}: DriverBridgePanelProps) {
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
      <DriverBridgeChart
        drivers={drivers}
        currency={currency}
        startLabel={previousLabel || "Previous"}
        endLabel={currentLabel || "This period"}
      />
    </Panel>
  );
}
