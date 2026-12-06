"use client";

import { useMemo } from "react";
import type { AnnualSummary } from "@saas/payroll-core";
import { Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import { formatMoney, formatCompact } from "@/components/annual/annual-utils";
import { Waterfall, type StepKind, type WaterfallRow } from "@/components/annual/waterfall";

export type { StepKind, WaterfallRow };

interface AnnualBridgeProps {
  summary: AnnualSummary | null;
}

/**
 * A true waterfall (step 32, finding U1).
 *
 * v1 ran a single running total across every row, including the totals, so Net
 * was drawn *on top of* the accumulated deductions — from 2.67M up to 5.3M — and
 * Employer cost floated above that, pushing the axis to 8M for a 3.09M gross.
 * The one chart whose job is to explain where gross goes was the most wrong
 * thing on the page.
 *
 * The rule: a total starts at zero; only steps accumulate. Two runs are drawn —
 * gross down to net, then gross up to total employment cost — because they share
 * a starting point but move in opposite directions.
 */
export function buildWaterfall(summary: AnnualSummary): WaterfallRow[] {
  const cat = summary.categories.byCategory;
  const line = summary.bridge.actual;

  const rows: WaterfallRow[] = [];
  const total = (label: string, value: number): WaterfallRow => ({
    label,
    kind: "total",
    base: 0,
    span: value,
    value,
  });

  // ---- run 1: gross -> net ----
  rows.push(total("Gross", line.gross));

  let running = line.gross;
  const down = (label: string, amount: number) => {
    if (amount === 0) return;
    running -= amount;
    rows.push({ label, kind: "decrease", base: running, span: amount, value: -amount });
  };

  down("Income tax", cat.income_tax ?? 0);
  down("Employee SS", cat.social_security_employee ?? 0);
  down("Other deductions", cat.other_deduction ?? 0);
  down("Absences", cat.absence_deduction ?? 0);
  down("Unreconciled", line.balance);

  rows.push(total("Net", line.net));

  // ---- run 2: gross -> total employment cost ----
  running = line.gross;
  const up = (label: string, amount: number) => {
    if (amount === 0) return;
    rows.push({ label, kind: "increase", base: running, span: amount, value: amount });
    running += amount;
  };

  up("Employer SS", cat.social_security_employer ?? 0);
  up("Other employer costs", cat.other_employer_cost ?? 0);

  rows.push(total("Total employment cost", line.totalEmploymentCost));

  return rows;
}

/*
 * The two balancing lines ("Unreconciled" in the chart, "Earnings balance" in
 * the table below) are steps like any other: they exist because real uploads
 * have unmapped columns, and folding them into "other" would put the gap back
 * where nobody can see it.
 */

const TABLE_ROWS: { label: string; get: (line: AnnualSummary["bridge"]["actual"]) => number }[] = [
  { label: "Gross", get: (l) => l.gross },
  { label: "Earnings balance", get: (l) => l.earningsBalance },
  { label: "Employee deductions", get: (l) => l.employeeDeductions },
  { label: "Unreconciled balance", get: (l) => l.balance },
  { label: "Net", get: (l) => l.net },
  { label: "Employer costs", get: (l) => l.employerCosts },
  { label: "Total employment cost", get: (l) => l.totalEmploymentCost },
];

export function AnnualBridge({ summary }: AnnualBridgeProps) {
  const waterfall = useMemo(() => (summary ? buildWaterfall(summary) : []), [summary]);

  if (!summary) {
    return (
      <Panel headingId="annual-bridge-h" title="Gross to net">
        <div className="space-y-3">
          <Skeleton className="h-[320px] w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      </Panel>
    );
  }

  const currency = summary.currency;

  return (
    <Panel
      headingId="annual-bridge-h"
      title="Gross to net"
      description="Where gross pay goes, to date. Totals start at zero; deductions step down from gross and employer costs step up."
    >
      <div className="flex flex-col gap-6">
        <Waterfall
          rows={waterfall}
          currency={currency}
          label={`Gross-to-net waterfall for ${summary.year}. Gross ${formatMoney(
            summary.bridge.actual.gross,
            currency,
          )}, net ${formatMoney(summary.bridge.actual.net, currency)}, total employment cost ${formatMoney(
            summary.bridge.actual.totalEmploymentCost,
            currency,
          )}.`}
        />

        <div className="overflow-x-auto rounded-cv-lg border border-cv-line">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {/* Sticky, so the line name survives a sideways scroll on a phone. */}
                <TableHead className="sticky left-0 z-10 bg-cv-surface-sunken">Line</TableHead>
                <TableHead className="text-right">To date</TableHead>
                <TableHead className="text-right">Forecast</TableHead>
                <TableHead className="text-right">Full year</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {TABLE_ROWS.map((row) => (
                <TableRow key={row.label}>
                  <TableCell className="sticky left-0 z-10 whitespace-nowrap bg-cv-surface font-medium text-cv-ink">
                    {row.label}
                  </TableCell>
                  {/* Full values, as the spec asks — not compact ones (finding U9). */}
                  <TableCell className="cv-num">
                    {formatMoney(row.get(summary.bridge.actual), currency)}
                  </TableCell>
                  <TableCell className="cv-num">
                    {formatMoney(row.get(summary.bridge.forecast), currency)}
                  </TableCell>
                  <TableCell className="cv-num">
                    {formatMoney(row.get(summary.bridge.fullYear), currency)}
                  </TableCell>
                </TableRow>
              ))}
              {/*
                Step 6. The forecast projects a recurring floor and holds
                one-offs back, so the bridge names what was held back rather
                than leaving a reader to wonder why the forecast column is below
                the to-date column. It is a memo line: the amount is already
                inside "To date" above, which is why the other two cells are
                dashes and why it sits below the totals rather than among them.
              */}
              {summary.oneOffsExcluded.total !== 0 && (
                <TableRow className="text-cv-ink-muted">
                  <TableCell className="sticky left-0 z-10 whitespace-nowrap bg-cv-surface font-medium">
                    One-offs excluded from forecast
                  </TableCell>
                  <TableCell className="cv-num">
                    {formatMoney(summary.oneOffsExcluded.total, currency)}
                  </TableCell>
                  <TableCell className="cv-num">—</TableCell>
                  <TableCell className="cv-num">—</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
          Gross {formatCompact(summary.bridge.actual.gross, currency)} → net{" "}
          {formatCompact(summary.bridge.actual.net, currency)} → total employment cost{" "}
          {formatCompact(summary.bridge.actual.totalEmploymentCost, currency)}.
        </p>
      </div>
    </Panel>
  );
}
