"use client";

import { useMemo, useState } from "react";
import type { AnnualSummary, DepartmentView } from "@saas/payroll-core";
import { ArrowDown, ArrowUp } from "lucide-react";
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
import { cn } from "@/lib/utils";
import {
  formatCount,
  formatHours,
  formatMoney,
  formatPct,
  formatRatio,
} from "@/components/annual/annual-utils";
import { ScrollShadow } from "@/components/annual/scroll-shadow";
import { AnnualDrilldown } from "@/components/annual/annual-drilldown";

/** What `annual.getSummary` reports when it merged some departments. */
export interface SmallGroupNote {
  label: string;
  departments: number;
  headcount: number;
  belowMinimum: boolean;
  minGroupSize: number;
}

interface AnnualDepartmentsProps {
  summary: AnnualSummary | null;
  /**
   * **Review PR 13**, and `null`/absent means nothing was merged — for an admin
   * it is always null.
   *
   * A separate prop rather than a field on `AnnualSummary`: the engine computes
   * the real departments and knows nothing about who is asking, and the merge
   * happens in `routers/annual.ts` after the 30-second memo so one computation
   * serves an admin and a viewer. Putting the note on the engine's own type
   * would invite a future caller to look for it there, where it will never be.
   */
  smallGroupNote?: SmallGroupNote | null;
}

type SortKey =
  | "department"
  | "avgHeadcount"
  | "actual"
  | "fullYear"
  | "shareOfTotal"
  | "costPerHeadFullYear"
  | "overtimeHours"
  | "avgFte"
  | "joiners"
  | "leavers"
  | "turnoverRate";

const COLUMNS: { key: SortKey; label: string; numeric: boolean }[] = [
  { key: "department", label: "Department", numeric: false },
  { key: "avgHeadcount", label: "Avg headcount", numeric: true },
  { key: "actual", label: "To date", numeric: true },
  { key: "fullYear", label: "Full year", numeric: true },
  { key: "shareOfTotal", label: "Share", numeric: true },
  { key: "costPerHeadFullYear", label: "Cost per head", numeric: true },
  // Review PR 11.2. Counts, not money — the cells go through `formatHours` and
  // `formatRatio`, never `formatMoney`.
  { key: "overtimeHours", label: "Overtime", numeric: true },
  { key: "avgFte", label: "Avg FTE", numeric: true },
  // Review PR 11.3, on 6.2's definitions applied per department.
  { key: "joiners", label: "Joiners", numeric: true },
  { key: "leavers", label: "Leavers", numeric: true },
  { key: "turnoverRate", label: "Turnover", numeric: true },
];

/**
 * Cost by department (step 36, findings U9, C6), on Ink & Signal.
 *
 * Full values rather than compact ones, a totals row so the table can be checked
 * against the company figure, sortable columns, and a sticky header and first
 * column so the department name stays visible while scrolling sideways.
 */
export function AnnualDepartments({ summary, smallGroupNote }: AnnualDepartmentsProps) {
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({
    key: "actual",
    dir: "desc",
  });
  const [drilldown, setDrilldown] = useState<string | null>(null);

  const rows = useMemo(() => {
    const list: DepartmentView[] = summary ? [...summary.departments] : [];
    const { key, dir } = sort;
    list.sort((a, b) => {
      if (key === "department") {
        return dir === "asc"
          ? a.department.localeCompare(b.department)
          : b.department.localeCompare(a.department);
      }
      const av = a[key] ?? 0;
      const bv = b[key] ?? 0;
      return dir === "asc" ? av - bv : bv - av;
    });
    return list;
  }, [summary, sort]);

  const totals = useMemo(() => {
    if (!summary) return null;
    return summary.departments.reduce(
      (acc, d) => ({
        avgHeadcount: acc.avgHeadcount + d.avgHeadcount,
        actual: acc.actual + d.actual,
        fullYear: acc.fullYear + d.fullYear,
      }),
      { avgHeadcount: 0, actual: 0, fullYear: 0 },
    );
  }, [summary]);

  if (!summary) {
    return (
      <Panel headingId="annual-departments-h" title="Cost by department">
        <Skeleton className="h-56 w-full" />
      </Panel>
    );
  }

  if (summary.departments.length === 0) return null;

  const currency = summary.currency;

  function toggle(key: SortKey) {
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "department" ? "asc" : "desc" },
    );
  }

  return (
    <Panel
      headingId="annual-departments-h"
      title="Cost by department"
      description="Gross plus employer costs. Departments add up to total employment cost."
    >
      <ScrollShadow>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {COLUMNS.map((col, i) => (
                <TableHead
                  key={col.key}
                  aria-sort={
                    sort.key === col.key
                      ? sort.dir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className={cn(
                    "sticky top-0 z-20 bg-cv-surface-sunken",
                    i === 0 && "left-0 z-30",
                    col.numeric && "text-right",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => toggle(col.key)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-cv-sm focus-visible:outline-none focus-visible:shadow-cv-focus-ring",
                      col.numeric && "flex-row-reverse",
                    )}
                  >
                    {col.label}
                    {sort.key === col.key &&
                      (sort.dir === "asc" ? (
                        <ArrowUp className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <ArrowDown className="h-3 w-3" aria-hidden="true" />
                      ))}
                  </button>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((d) => (
              <TableRow key={d.department}>
                <TableCell className="sticky left-0 z-10 whitespace-nowrap bg-cv-surface font-medium text-cv-ink">
                  {/* Step 44: opens this department's detail. */}
                  <button
                    type="button"
                    onClick={() => setDrilldown(d.department)}
                    className="rounded-cv-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:shadow-cv-focus-ring"
                  >
                    {d.department}
                  </button>
                </TableCell>
                <TableCell className="cv-num">{d.avgHeadcount.toFixed(1)}</TableCell>
                <TableCell className="cv-num">{formatMoney(d.actual, currency)}</TableCell>
                <TableCell className="cv-num">{formatMoney(d.fullYear, currency)}</TableCell>
                <TableCell className="cv-num">{formatPct(d.shareOfTotal)}</TableCell>
                <TableCell className="cv-num">
                  {/* **Full year over average heads** (review PR 8.4). It was
                      cost to date over heads, in a row beside a column headed
                      "Full year": Warehouse 2026 read 56,446.93 for 22 periods
                      against 2025's full-year 66,271.46, which looks like a
                      14.8% fall in what a warehouse employee costs. It is flat.
                      The year-to-date figure is the title, so the part-year
                      number is still reachable without being the headline. */}
                  {d.costPerHeadFullYear !== 0 ? (
                    <span title={`${formatMoney(d.costPerHeadYtd, currency)} to date`}>
                      {formatMoney(d.costPerHeadFullYear, currency)}
                    </span>
                  ) : (
                    "—"
                  )}
                </TableCell>
                {/* Review PR 11.2: counts, so `formatHours` and `formatRatio`.
                    `null` is "no such column is mapped" and prints as an em
                    dash; a department that worked none, on a register that does
                    map the column, prints 0 hours. */}
                <TableCell className="cv-num">
                  {d.overtimeHours === null ? "—" : formatHours(d.overtimeHours)}
                </TableCell>
                <TableCell className="cv-num">
                  {d.avgFte === null ? "—" : formatRatio(d.avgFte)}
                </TableCell>
                <TableCell className="cv-num">{formatCount(d.joiners)}</TableCell>
                <TableCell className="cv-num">{formatCount(d.leavers)}</TableCell>
                <TableCell className="cv-num">
                  {/* A rate over a handful of people is arithmetically right
                      and says almost nothing — Safety & Quality is 1 leaver
                      over an average of 1.92 people, which is 52%. The figure
                      is shown with the reason beside it rather than hidden. */}
                  {d.turnoverRate === null ? (
                    "—"
                  ) : d.smallGroup ? (
                    <span
                      className="text-cv-ink-muted"
                      title={`Over an average of ${formatRatio(d.avgHeadcountEmployed)} people — too few for a rate to mean much`}
                    >
                      {formatPct(d.turnoverRate)}*
                    </span>
                  ) : (
                    formatPct(d.turnoverRate)
                  )}
                </TableCell>
              </TableRow>
            ))}
            {totals && (
              <TableRow className="border-t-2 border-t-cv-border font-medium">
                <TableCell className="sticky left-0 z-10 whitespace-nowrap bg-cv-surface">
                  Total
                </TableCell>
                <TableCell className="cv-num">{formatCount(totals.avgHeadcount)}</TableCell>
                <TableCell className="cv-num">{formatMoney(totals.actual, currency)}</TableCell>
                <TableCell className="cv-num">{formatMoney(totals.fullYear, currency)}</TableCell>
                <TableCell className="cv-num">100.0%</TableCell>
                <TableCell className="cv-num">—</TableCell>
                {/* The company figures, not a sum of the rows: `summary.hours`
                    is where they are defined once. */}
                <TableCell className="cv-num">
                  {summary.hours.overtime === null ? "—" : formatHours(summary.hours.overtime)}
                </TableCell>
                <TableCell className="cv-num">
                  {summary.hours.avgFte === null ? "—" : formatRatio(summary.hours.avgFte)}
                </TableCell>
                <TableCell className="cv-num">{formatCount(summary.headcount.joinerTotal)}</TableCell>
                <TableCell className="cv-num">{formatCount(summary.headcount.leaverTotal)}</TableCell>
                <TableCell className="cv-num">{formatPct(summary.headcount.turnoverRate)}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </ScrollShadow>

      {/*
        **Review PR 13: say that the table was changed.**

        A merged row with no explanation reads as a department the company
        actually has, and a reader comparing this against last quarter's pack
        would conclude a reorganisation happened. Naming the rule — not the
        departments, which would undo it — is what makes the table honest rather
        than merely quiet.
      */}
      {smallGroupNote && (
        <p className="m-0 mt-3 text-[13px] leading-[18px] text-cv-ink-subtle">
          {smallGroupNote.departments} departments with fewer than{" "}
          {smallGroupNote.minGroupSize} people are shown together as{" "}
          {smallGroupNote.label}
          {smallGroupNote.belowMinimum
            ? ", which is still under that minimum because there is nothing left to group it with"
            : ""}
          . Cost per head is not shown for that row.
        </p>
      )}

      <AnnualDrilldown
        summary={summary}
        department={drilldown}
        onClose={() => setDrilldown(null)}
      />
    </Panel>
  );
}
