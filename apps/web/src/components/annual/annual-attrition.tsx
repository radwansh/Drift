"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { LEAVER_TYPE_LABELS } from "@saas/payroll-core";
import { EmptyState, Panel } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatMoney, formatPct, formatRatio } from "@/components/annual/annual-utils";

interface AnnualAttritionProps {
  summary: AnnualSummary | null;
}

function months(value: number | null): string {
  if (value === null) return "—";
  return `${formatRatio(value)} months`;
}

/**
 * Who left, why, and how long the people still here have been here
 * (review PR 11.3).
 *
 * **The leavers table appears only when the rows carry names.** That is not a
 * permission check in the browser: `annual.getSummary` strips the name, the id
 * and the final pay for a role without pay-detail access, so a viewer's
 * payload simply does not contain them and this renders the counts instead.
 * The component shows what it has.
 */
export function AnnualAttrition({ summary }: AnnualAttritionProps) {
  if (!summary) {
    return (
      <Panel compact headingId="annual-attrition-h" title="Who left">
        <Skeleton className="h-40 w-full" />
      </Panel>
    );
  }

  const { attrition, currency } = summary;
  const { tenure } = attrition;
  const named = attrition.leavers.filter((l) => l.employeeExternalId !== "");
  const types = Object.entries(attrition.byType).filter(([, n]) => n > 0);

  return (
    <Panel compact headingId="annual-attrition-h" title="Who left">
      {attrition.leavers.length === 0 ? (
        <EmptyState
          bare
          title="Nobody left in this year"
          description="A leaver is somebody whose termination date falls inside the year. With no termination date mapped, the answer is not yet known rather than none."
        />
      ) : (
        <div className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            {types.map(([type, count]) => (
              <div key={type} className="flex items-center justify-between gap-4">
                <span className="text-sm leading-5 text-cv-ink-muted">
                  {LEAVER_TYPE_LABELS[type as keyof typeof LEAVER_TYPE_LABELS]}
                </span>
                <span className="cv-num text-cv-ink">{count}</span>
              </div>
            ))}
            {/* "(inferred)" is in the label itself, and this says what it was
                inferred from — a final pay holding notice, redundancy or
                severance, not a reason anybody recorded. */}
            {attrition.byType.involuntary_inferred ? (
              <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
                Inferred from a final pay containing notice, redundancy or severance. A mapped
                termination-reason column would be used instead.
              </p>
            ) : null}
          </div>

          <div className="flex flex-col gap-2 border-t border-cv-border pt-4">
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">Workforce</p>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm leading-5 text-cv-ink-muted">Average tenure, current</span>
              <span className="cv-num text-cv-ink">{months(tenure.currentAverageMonths)}</span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm leading-5 text-cv-ink-muted">Average tenure at exit</span>
              <span className="cv-num text-cv-ink">{months(tenure.exitAverageMonths)}</span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm leading-5 text-cv-ink-muted">Under 12 months</span>
              <span className="cv-num text-cv-ink">
                {tenure.underTwelveMonths === null
                  ? "—"
                  : `${tenure.underTwelveMonths} of ${tenure.currentHeadcount}`}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm leading-5 text-cv-ink-muted">
                12-month retention of new hires
              </span>
              {/* Null where nobody was hired early enough for the question to
                  have an answer — which is not 0%. */}
              <span className="cv-num text-cv-ink">
                {tenure.newHireRetentionPct === null
                  ? "Not yet known"
                  : formatPct(tenure.newHireRetentionPct)}
              </span>
            </div>
          </div>

          {named.length > 0 && (
            <div className="border-t border-cv-border pt-4">
              <p className="m-0 mb-2 text-xs leading-4 text-cv-ink-subtle">Leavers</p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Department</TableHead>
                    <TableHead>Left</TableHead>
                    <TableHead className="text-right">Tenure</TableHead>
                    <TableHead className="text-right">Final pay</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {named.map((l) => (
                    <TableRow key={`${l.employeeExternalId}-${l.terminationDate}`}>
                      <TableCell className="whitespace-nowrap">
                        {l.employeeName ?? l.employeeExternalId}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{l.department}</TableCell>
                      <TableCell className="cv-num whitespace-nowrap">
                        {l.terminationDate}
                      </TableCell>
                      <TableCell className="cv-num text-right whitespace-nowrap">
                        {months(l.tenureMonths)}
                      </TableCell>
                      <TableCell className="cv-num text-right whitespace-nowrap">
                        {/* A final pay is often not a normal one — it carries
                            the leave payout and any notice — so it is labelled
                            as the final pay and never as a monthly figure. */}
                        {formatMoney(l.finalPay, currency)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
