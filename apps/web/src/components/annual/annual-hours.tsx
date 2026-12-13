"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { Button, EmptyState, Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatHours,
  formatMoney,
  formatPct,
  formatRatio,
} from "@/components/annual/annual-utils";

interface AnnualHoursProps {
  summary: AnnualSummary | null;
  onCategorise?: () => void;
}

/**
 * Hours and overtime (review PR 11.2).
 *
 * Every figure here is a **count**, so none of it goes through `formatMoney` —
 * only cost per FTE does. A register that maps no hours column shows the empty
 * state rather than a row of zeros: "no overtime hours mapped" and "no overtime
 * worked" are different statements, and the summary distinguishes them with
 * `null`.
 *
 * The Australian year is the case to keep in mind. It maps an overtime-hours
 * column and an FTE column but no regular-hours *count* — `Ordinary Hours` on
 * that register is money, the pay for ordinary time — so the panel shows
 * overtime hours and average FTE and omits the share, because the denominator
 * genuinely does not exist.
 */
export function AnnualHours({ summary, onCategorise }: AnnualHoursProps) {
  if (!summary) {
    return (
      <Panel compact headingId="annual-hours-h" title="Hours and overtime">
        <Skeleton className="h-40 w-full" />
      </Panel>
    );
  }

  const { hours, currency } = summary;
  const anyMapped =
    hours.worked !== null ||
    hours.overtime !== null ||
    hours.avgFte !== null ||
    summary.departments.some((d) => d.overtimeHours !== null || d.hoursWorked !== null);

  const byDepartment = [...summary.departments]
    .filter((d) => (d.overtimeHours ?? 0) > 0)
    .sort((a, b) => (b.overtimeHours ?? 0) - (a.overtimeHours ?? 0))
    .slice(0, 5);

  const rows: { label: string; value: string; note?: string }[] = [];
  if (hours.worked !== null) {
    rows.push({ label: "Regular hours", value: formatHours(hours.worked) });
  }
  if (hours.overtime !== null) {
    rows.push({
      label: "Overtime hours",
      value: formatHours(hours.overtime),
      // Stated only where regular hours are mapped: the share is overtime over
      // hours attended, and without a regular figure there is no denominator.
      note:
        hours.overtimeShare !== null ? `${formatPct(hours.overtimeShare)} of hours attended` : "",
    });
  }
  if (hours.overtimePerHead !== null) {
    rows.push({
      label: "Overtime per head",
      value: formatHours(hours.overtimePerHead),
      note:
        hours.overtimePerFte !== null ? `${formatHours(hours.overtimePerFte)} per FTE` : "",
    });
  }
  if (hours.avgFte !== null) {
    rows.push({
      label: "Average FTE",
      value: formatRatio(hours.avgFte),
      note:
        hours.costPerFte !== null ? `${formatMoney(hours.costPerFte, currency)} per FTE` : "",
    });
  }

  return (
    <Panel compact headingId="annual-hours-h" title="Hours and overtime">
      {!anyMapped ? (
        <EmptyState
          bare
          title="No hours columns are mapped"
          description={
            'Categorise a component such as "Regular Hours" or "Overtime Hours" as a quantity to see hours and the overtime share here.'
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
        <div className="flex flex-col gap-4">
          {rows.map((row) => (
            <div key={row.label} className="flex items-center justify-between gap-4">
              <span className="text-sm leading-5 text-cv-ink-muted">{row.label}</span>
              <span className="whitespace-nowrap text-right">
                <span className="cv-num text-cv-ink">{row.value}</span>
                {row.note ? (
                  <span className="ml-2 text-xs leading-4 text-cv-ink-subtle">{row.note}</span>
                ) : null}
              </span>
            </div>
          ))}
          {byDepartment.length > 0 && (
            <div>
              <p className="m-0 mb-2 text-xs leading-4 text-cv-ink-subtle">
                Overtime by department
              </p>
              <div className="flex flex-col gap-2">
                {byDepartment.map((d) => (
                  <div
                    key={d.department}
                    className="flex items-center justify-between gap-4 text-sm leading-5"
                  >
                    <span className="truncate text-cv-ink-muted">{d.department}</span>
                    <span className="cv-num text-cv-ink">{formatHours(d.overtimeHours)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
