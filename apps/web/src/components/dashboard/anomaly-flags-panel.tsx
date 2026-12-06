"use client";

import {
  Badge,
  EmptyState,
  Panel,
  SEVERITY_ORDER,
  SeverityBadge,
  type Severity,
} from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { formatMoney } from "@/components/annual/annual-utils";

interface AnomalyFlag {
  employeeId: string;
  employeeName: string;
  type: string;
  severity: Severity;
  description: string;
  /**
   * Review PR 9.3. Null where no amount is defensible. `counted` says whether
   * the amount is in the "To check before approval" total beside this panel —
   * false for a base movement, which is the size of a step rather than money
   * anybody owes. Printed either way, and said so when it is not counted, so
   * the two panels cannot appear to contradict each other.
   */
  exposure?: { amount: number; basis: string; counted?: boolean } | null;
}

interface AnomalyFlagsPanelProps {
  anomalies?: AnomalyFlag[];
  /** Needed to print an amount; the panel renders without one if omitted. */
  currency?: string;
}

/** "net_change_beyond_tolerance" -> "Net change beyond tolerance". Sentence case, no caps. */
function typeLabel(type: string): string {
  const words = type.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Anomaly flags for a comparison (redesign canvas: Dashboard, right of the summary).
 *
 * Severity by meaning (see components/cv/severity-badge.tsx): an impossible figure is
 * danger, a change over a threshold is signal ("Review"), a new or removed component is
 * neutral information. Critical first.
 *
 * The rows are not buttons any more: the old ones logged to the console and went
 * nowhere, which is a control that lies. Linking a row to the Employee File is a product
 * decision (that page is limited to admins and managers), so it is left for later.
 */
export function AnomalyFlagsPanel({ anomalies, currency }: AnomalyFlagsPanelProps) {
  const sorted = anomalies
    ? [...anomalies].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    : null;

  return (
    <Panel
      headingId="flags-h"
      compact
      title="Anomaly flags"
      actions={
        sorted ? (
          <Badge tone={sorted.length > 0 ? "signal" : "neutral"}>
            {sorted.length} {sorted.length === 1 ? "flag" : "flags"}
          </Badge>
        ) : undefined
      }
      className="flex flex-col"
    >
      {!sorted ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-3/4" />
        </div>
      ) : sorted.length === 0 ? (
        <EmptyState
          bare
          title="No changes above your thresholds"
          description="Nothing in this comparison crossed a threshold or produced an impossible figure."
        />
      ) : (
        <ul className="m-0 flex max-h-[420px] list-none flex-col overflow-y-auto p-0">
          {sorted.map((flag, index) => (
            <li
              key={`${flag.employeeId}-${flag.type}-${index}`}
              className="flex flex-col gap-1 border-b border-cv-line py-3 first:pt-0 last:border-b-0 last:pb-0"
            >
              <div className="flex flex-wrap items-center gap-2">
                <SeverityBadge severity={flag.severity} />
                <span className="text-sm font-semibold leading-5 text-cv-ink">
                  {flag.employeeName}
                </span>
                <span className="text-xs leading-4 text-cv-ink-subtle">{typeLabel(flag.type)}</span>
              </div>
              <p className="m-0 text-sm leading-5 text-cv-ink-muted">{flag.description}</p>
              {/*
                Review PR 9.3: the amount, with the basis beside it rather than
                alone. "USD 13,173.33" on a flag means nothing until the reader
                knows it is base pay above this employee's own median.
              */}
              {flag.exposure && currency && (
                <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
                  <span className="cv-num text-cv-ink">
                    {formatMoney(Math.abs(flag.exposure.amount), currency)}
                  </span>{" "}
                  &middot; {flag.exposure.basis}
                  {flag.exposure.counted === false
                    ? " · a movement to look at, not in the total to check"
                    : ""}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
