"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { LEAVE_TAG_LABELS } from "@saas/payroll-core";
import { Button, EmptyState, Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDays, formatMoney, formatPct } from "@/components/annual/annual-utils";

interface AnnualLeaveProps {
  summary: AnnualSummary | null;
  onCategorise?: () => void;
}

/**
 * Leave and absence (review PR 11.1).
 *
 * **This panel used to read `absence_deduction` and `absence_days` only**, and
 * so told both sample companies "No absence columns are mapped" — then offered
 * the categoriser, which is an invitation to move paid leave out of base pay
 * and break the gross-to-net bridge. Meanwhile AUD 216,209.12 of annual leave,
 * 56,143.54 of personal leave and USD 91,046.88 of PTO were sitting in the
 * register, correctly classified and entirely invisible.
 *
 * Two blocks, because they are two different facts:
 *
 * 1. **Paid leave**, which is base pay. Reported by tag, never reclassified.
 * 2. **Unpaid absence**, which is a deduction.
 *
 * The empty state is now only shown when *neither* exists — and it no longer
 * appears for a company whose leave is mapped perfectly well.
 */
export function AnnualLeave({ summary, onCategorise }: AnnualLeaveProps) {
  if (!summary) {
    return (
      <Panel compact headingId="annual-leave-h" title="Leave and absence">
        <Skeleton className="h-40 w-full" />
      </Panel>
    );
  }

  const { leave, currency } = summary;
  const absenceAmount = summary.categories.byCategory.absence_deduction ?? 0;
  const absenceDays = summary.quantities.absence_days ?? null;
  const gross = summary.bridge.actual.gross;
  const absenceShare = gross !== 0 ? (absenceAmount / gross) * 100 : null;

  const hasLeave = leave.total !== 0 || leave.components.length > 0;
  const hasAbsence =
    absenceAmount !== 0 ||
    absenceDays !== null ||
    summary.departments.some((d) => d.absencesDays > 0 || d.absencesAmount !== 0);

  const tags = Object.entries(leave.byTag)
    .filter(([, value]) => value !== 0)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));

  const leaveByDepartment = [...summary.departments]
    .filter((d) => d.leaveTotal !== 0)
    .sort((a, b) => Math.abs(b.leaveTotal) - Math.abs(a.leaveTotal))
    .slice(0, 5);

  return (
    <Panel compact headingId="annual-leave-h" title="Leave and absence">
      {!hasLeave && !hasAbsence ? (
        <EmptyState
          bare
          title="No leave or absence columns are mapped"
          description={
            'Categorise a component such as "Annual Leave", "Sick Leave" or "Unpaid Leave" to see leave and absence here.'
          }
          action={
            onCategorise ? (
              <Button size="sm" variant="secondary" onClick={onCategorise}>
                Categorise components
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="flex flex-col gap-5">
          {hasLeave && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink">Paid leave</span>
                <span className="whitespace-nowrap text-right">
                  <span className="cv-num text-cv-ink">
                    {formatMoney(leave.total, currency)}
                  </span>
                  <span className="ml-2 text-xs leading-4 text-cv-ink-subtle">
                    {formatPct(leave.shareOfBase)} of base
                  </span>
                </span>
              </div>

              {tags.map(([tag, value]) => (
                <div key={tag} className="flex items-center justify-between gap-4 pl-3">
                  <span className="truncate text-sm leading-5 text-cv-ink-muted">
                    {LEAVE_TAG_LABELS[tag as keyof typeof LEAVE_TAG_LABELS]}
                  </span>
                  <span className="cv-num text-sm text-cv-ink">
                    {formatMoney(value, currency)}
                  </span>
                </div>
              ))}

              <div className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink-muted">
                  Personal and sick leave
                </span>
                <span className="whitespace-nowrap text-right">
                  <span className="cv-num text-cv-ink">
                    {formatMoney(leave.personal, currency)}
                  </span>
                  {leave.personalOccurrences !== null && (
                    <span className="ml-2 text-xs leading-4 text-cv-ink-subtle">
                      {/* Employee-periods, not people: a component paid to 12
                          people in 11 months is 132 occurrences. */}
                      {leave.personalOccurrences} occurrences
                    </span>
                  )}
                </span>
              </div>

              {/* Days only where a days or hours column is mapped. With none,
                  the panel says "amount only" — printing 0 days beside a
                  six-figure amount would read as paying for no time off. */}
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink-muted">Leave days</span>
                <span className="cv-num text-cv-ink">
                  {leave.days !== null ? formatDays(leave.days) : "Amount only"}
                </span>
              </div>

              {leaveByDepartment.length > 0 && (
                <div>
                  <p className="m-0 mb-2 text-xs leading-4 text-cv-ink-subtle">
                    Leave by department
                  </p>
                  <div className="flex flex-col gap-2">
                    {leaveByDepartment.map((d) => (
                      <div
                        key={d.department}
                        className="flex items-center justify-between gap-4 text-sm leading-5"
                      >
                        <span className="truncate text-cv-ink-muted">{d.department}</span>
                        <span className="cv-num text-cv-ink">
                          {formatMoney(d.leaveTotal, currency)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {hasAbsence && (
            <div className="flex flex-col gap-3 border-t border-cv-border pt-4">
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink">Unpaid absence</span>
                <span className="whitespace-nowrap text-right">
                  <span className="cv-num text-cv-ink">
                    {formatMoney(absenceAmount, currency)}
                  </span>
                  <span className="ml-2 text-xs leading-4 text-cv-ink-subtle">
                    {formatPct(absenceShare)} of gross
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink-muted">Absence days mapped</span>
                {/* One shared formatter, at most one decimal: the raw sum
                    printed as "44.540000000000006 days" (finding U3). Days are
                    not money, so they never go through formatMoney. */}
                <span className="cv-num text-cv-ink">
                  {absenceDays !== null ? formatDays(absenceDays) : "Not mapped"}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
