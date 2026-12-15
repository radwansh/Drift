"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { Badge, Button, EmptyState, Panel, SeverityBadge, type Severity } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { formatMoney } from "@/components/annual/annual-utils";
import {
  groupAnomalies,
  withReviews,
  type AnomalyReviewRow,
  type ReviewStatus,
} from "./anomaly-groups";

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
  /**
   * **Review PR 12.3.** The recorded judgements for this period pair, from
   * `anomalyReviews.listForPair`. A flag with no row is open.
   */
  reviews?: AnomalyReviewRow[];
  /**
   * Record a judgement. Omitted for a viewer, whose panel shows the statuses
   * and offers no control — `anomalyReviews.set` is an `editorProcedure`, and
   * a button that would be refused is a control that lies.
   */
  onSetReview?: (input: {
    employeeExternalId: string;
    flagType: string;
    status: ReviewStatus;
    note?: string;
  }) => void;
  /**
   * **Review PR 12.3: the Employee File link, for pay-detail roles only.**
   *
   * That page is `payDetailProcedure`, so linking a viewer to it would send
   * them to a refusal. The panel's own doc used to record this as "left for
   * later"; this is the decision.
   */
  canReadPayDetail?: boolean;
  /** The department of an employee, for the department filter. */
  departmentOf?: (employeeId: string) => string | null;
}

/**
 * The key a note draft is held under (review PR 12.3) — the review's own
 * natural key minus the pair, which the panel has already narrowed to.
 * `JSON.stringify` so no separator can collide with an employee id.
 */
function noteKey(flag: { employeeId: string; type: string }): string {
  return JSON.stringify([flag.employeeId, flag.type]);
}

/** "net_change_beyond_tolerance" -> "Net change beyond tolerance". Sentence case, no caps. */
function typeLabel(type: string): string {
  const words = type.replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Anomaly flags for a comparison (redesign canvas: Dashboard, right of the
 * summary).
 *
 * **Grouped by type since review PR 12.3.** A flat list presented the US year's
 * 345 `net_change_beyond_tolerance` warnings as 345 separate things to read.
 * They are one thing — a commission cycle — so the panel says it once, with the
 * count and the money at stake, and lets somebody open it. Criticals are
 * expanded on arrival; nothing else is.
 *
 * Severity by meaning (see components/cv/severity-badge.tsx): an impossible
 * figure is danger, a change over a threshold is signal ("Review"), a new or
 * removed component is neutral information. Critical first.
 */
export function AnomalyFlagsPanel({
  anomalies,
  currency,
  reviews,
  onSetReview,
  canReadPayDetail = false,
  departmentOf,
}: AnomalyFlagsPanelProps) {
  const [unreviewedOnly, setUnreviewedOnly] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<string[]>([]);
  const [departmentFilter, setDepartmentFilter] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /**
   * **The note being typed, per flag** (review PR 12.3).
   *
   * Keyed on (employee, type) like the review itself, so two flags on one
   * person do not share a box. Held here rather than in each row so the text
   * survives the group collapsing and reopening — losing a half-written "we
   * checked with the agency and" because somebody clicked the wrong chevron is
   * the kind of thing that stops people writing notes at all.
   */
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  const reviewed = useMemo(
    () => (anomalies ? withReviews(anomalies, reviews ?? []) : null),
    [anomalies, reviews],
  );

  const groups = useMemo(
    () =>
      reviewed
        ? groupAnomalies(
            reviewed,
            { unreviewedOnly, severity: severityFilter, department: departmentFilter },
            departmentOf,
          )
        : null,
    [reviewed, unreviewedOnly, severityFilter, departmentFilter, departmentOf],
  );

  /** Every department present, for the filter, from the flags themselves. */
  const departments = useMemo(() => {
    if (!reviewed || !departmentOf) return [];
    const seen = new Set<string>();
    for (const flag of reviewed) {
      const department = departmentOf(flag.employeeId);
      if (department) seen.add(department);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [reviewed, departmentOf]);

  const totalShown = groups?.reduce((n, g) => n + g.count, 0) ?? 0;
  const totalOpen = groups?.reduce((n, g) => n + g.openCount, 0) ?? 0;

  const severities: Severity[] = ["critical", "warning", "info"];

  return (
    <Panel
      headingId="flags-h"
      compact
      title="Anomaly flags"
      actions={
        groups ? (
          <Badge tone={totalOpen > 0 ? "signal" : "neutral"}>
            {/* Open rather than total: the count a reader acts on. */}
            {totalOpen} open
          </Badge>
        ) : undefined
      }
      className="flex flex-col"
    >
      {!groups ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-3/4" />
        </div>
      ) : (
        <>
          {/* The filters. Hidden entirely when there is nothing to filter. */}
          {(reviewed?.length ?? 0) > 0 && (
            <div
              role="group"
              aria-label="Filter flags"
              className="mb-3 flex flex-wrap items-center gap-1.5 border-b border-cv-line pb-3"
            >
              <Button
                size="sm"
                variant={unreviewedOnly ? "primary" : "ghost"}
                aria-pressed={unreviewedOnly}
                onClick={() => setUnreviewedOnly((on) => !on)}
              >
                Unreviewed
              </Button>
              {severities.map((severity) => (
                <Button
                  key={severity}
                  size="sm"
                  variant={severityFilter.includes(severity) ? "primary" : "ghost"}
                  aria-pressed={severityFilter.includes(severity)}
                  onClick={() =>
                    setSeverityFilter((held) =>
                      held.includes(severity)
                        ? held.filter((s) => s !== severity)
                        : [...held, severity],
                    )
                  }
                >
                  {typeLabel(severity)}
                </Button>
              ))}
              {departments.map((department) => (
                <Button
                  key={department}
                  size="sm"
                  variant={departmentFilter.includes(department) ? "primary" : "ghost"}
                  aria-pressed={departmentFilter.includes(department)}
                  onClick={() =>
                    setDepartmentFilter((held) =>
                      held.includes(department)
                        ? held.filter((d) => d !== department)
                        : [...held, department],
                    )
                  }
                >
                  {department}
                </Button>
              ))}
            </div>
          )}

          {groups.length === 0 ? (
            <EmptyState
              bare
              title={
                totalShown === 0 && (reviewed?.length ?? 0) > 0
                  ? "Nothing matches these filters"
                  : "No changes above your thresholds"
              }
              description={
                totalShown === 0 && (reviewed?.length ?? 0) > 0
                  ? "Every flag in this comparison is filtered out. Clear a filter to see them."
                  : "Nothing in this comparison crossed a threshold or produced an impossible figure."
              }
            />
          ) : (
            <ul className="m-0 flex max-h-[420px] list-none flex-col overflow-y-auto p-0">
              {groups.map((group) => {
                const open = expanded[group.type] ?? group.defaultOpen;
                return (
                  <li
                    key={group.type}
                    className="border-b border-cv-line py-2 first:pt-0 last:border-b-0 last:pb-0"
                  >
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() =>
                        setExpanded((held) => ({ ...held, [group.type]: !open }))
                      }
                      className="flex w-full items-center gap-2 bg-transparent py-1 text-left"
                    >
                      {open ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-cv-ink-subtle" aria-hidden />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-cv-ink-subtle" aria-hidden />
                      )}
                      <SeverityBadge severity={group.severity} />
                      <span className="text-sm font-semibold leading-5 text-cv-ink">
                        {typeLabel(group.type)}
                      </span>
                      <span className="text-xs leading-4 text-cv-ink-subtle">
                        {group.count} {group.count === 1 ? "person" : "people"}
                        {group.openCount < group.count && ` · ${group.openCount} open`}
                      </span>
                      {/*
                        The money at stake, counted exposures only: a base
                        movement is the size of a step and review PR 9.3 marks
                        it uncounted so no total absorbs it.
                      */}
                      {group.hasCountedExposure && currency && (
                        <span className="cv-num ml-auto text-xs leading-4 text-cv-ink">
                          {formatMoney(group.openExposure, currency)}
                        </span>
                      )}
                    </button>

                    {open && (
                      <ul className="m-0 list-none p-0 pl-6">
                        {group.items.map((flag, index) => (
                          <li
                            key={`${flag.employeeId}-${index}`}
                            className="flex flex-col gap-1 border-t border-cv-line py-2.5"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              {canReadPayDetail ? (
                                <Link
                                  href={`/employees/${encodeURIComponent(flag.employeeId)}`}
                                  className="inline-flex items-center gap-1 text-sm font-semibold leading-5 text-cv-ink underline underline-offset-2"
                                >
                                  {flag.employeeName}
                                  <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
                                </Link>
                              ) : (
                                <span className="text-sm font-semibold leading-5 text-cv-ink">
                                  {flag.employeeName}
                                </span>
                              )}
                              {flag.review !== "open" && (
                                <Badge tone="neutral">
                                  {flag.review === "reviewed" ? "Reviewed" : "Accepted"}
                                </Badge>
                              )}
                            </div>
                            <p className="m-0 text-sm leading-5 text-cv-ink-muted">
                              {flag.description}
                            </p>
                            {/*
                              Review PR 9.3: the amount with its basis beside
                              it. "USD 13,173.33" on a flag means nothing until
                              the reader knows it is base pay above this
                              employee's own median.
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
                            {flag.note && (
                              <p className="m-0 text-xs leading-4 text-cv-ink-muted">
                                &ldquo;{flag.note}&rdquo;
                              </p>
                            )}
                            {onSetReview && (
                              <div className="mt-1 flex flex-col gap-1.5">
                                {flag.review === "open" ? (
                                  <>
                                    {/*
                                      Optional, and that is deliberate: making a
                                      note compulsory turns "checked, it is the
                                      commission cycle" into 339 pieces of
                                      typing and nobody marks anything.
                                    */}
                                    <textarea
                                      aria-label={`Note on ${flag.employeeName}, ${typeLabel(flag.type)}`}
                                      placeholder="Why is this fine? (optional)"
                                      rows={2}
                                      value={noteDrafts[noteKey(flag)] ?? ""}
                                      onChange={(e) =>
                                        setNoteDrafts((held) => ({
                                          ...held,
                                          [noteKey(flag)]: e.target.value,
                                        }))
                                      }
                                      className="w-full resize-y rounded-cv-sm border border-cv-line bg-cv-surface px-2 py-1.5 text-[13px] leading-5 text-cv-ink placeholder:text-cv-ink-subtle"
                                    />
                                    <div className="flex flex-wrap gap-1.5">
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      onClick={() =>
                                        onSetReview({
                                          employeeExternalId: flag.employeeId,
                                          flagType: flag.type,
                                          status: "reviewed",
                                          note: noteDrafts[noteKey(flag)],
                                        })
                                      }
                                    >
                                      Mark reviewed
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() =>
                                        onSetReview({
                                          employeeExternalId: flag.employeeId,
                                          flagType: flag.type,
                                          status: "accepted",
                                          note: noteDrafts[noteKey(flag)],
                                        })
                                      }
                                    >
                                      Real, being handled
                                    </Button>
                                    </div>
                                  </>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() =>
                                      onSetReview({
                                        employeeExternalId: flag.employeeId,
                                        flagType: flag.type,
                                        status: "open",
                                      })
                                    }
                                  >
                                    Reopen
                                  </Button>
                                )}
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </Panel>
  );
}
