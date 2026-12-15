"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter, useSearchParams, usePathname } from "next/navigation";
import { keepPreviousData } from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { Badge, Button, EmptyState, Notice, PageHeader } from "@/components/cv";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { YearSelector } from "@/components/annual/year-selector";
import { AnnualKpiCards } from "@/components/annual/annual-kpi-cards";
import { AnnualMonthly } from "@/components/annual/annual-monthly";
import { AnnualPeriodsChart } from "@/components/annual/annual-periods-chart";
import { AnnualBridge } from "@/components/annual/annual-bridge";
import { AnnualStatutory } from "@/components/annual/annual-statutory";
// Review PR 5.8: the stored Payday Super position. Renders nothing for a
// company whose periods the check does not run for.
import { AnnualSuper } from "@/components/annual/annual-super";
import { AnnualExceptions } from "@/components/annual/annual-exceptions";
import { AnnualHeadcountChart } from "@/components/annual/annual-headcount-chart";
import { AnnualCategories } from "@/components/annual/annual-categories";
import { AnnualLeave } from "@/components/annual/annual-leave";
import { AnnualAttrition } from "@/components/annual/annual-attrition";
import { AnnualHours } from "@/components/annual/annual-hours";
import { AnnualDepartments } from "@/components/annual/annual-departments";
import { AnnualYoY } from "@/components/annual/annual-yoy";
import { AnnualYoYDrivers } from "@/components/annual/annual-yoy-drivers";
import { AnnualMix } from "@/components/annual/annual-mix";
import { AnnualWarnings } from "@/components/annual/annual-warnings";
import { CategoryManager } from "@/components/annual/category-manager";
import { BudgetInput, AnnualBudgetCard } from "@/components/annual/annual-budget";
import { AnnualInsights } from "@/components/annual/annual-insights";
import { AnnualExport } from "@/components/annual/annual-export";
import { AnnualScenario } from "@/components/annual/annual-scenario";
import { AnnualAuditTrail } from "@/components/annual/annual-audit-trail";
import { RefreshCw } from "lucide-react";
import { PERIOD_TYPE_LABELS } from "@/lib/constants";

const METHOD_LABELS: Record<string, string> = {
  run_rate: "Run rate",
  average: "Average (last 3)",
  prior_year: "Prior year",
};

type PeriodTypeValue = "monthly" | "weekly" | "bi_monthly" | "bi_weekly";
type MethodValue = "run_rate" | "average" | "prior_year";

const PERIOD_TYPES: PeriodTypeValue[] = ["monthly", "weekly", "bi_monthly", "bi_weekly"];
const METHODS: MethodValue[] = ["run_rate", "average", "prior_year"];

/**
 * The annual dashboard (step 38, findings U12, U13, U14), on Ink & Signal
 * (canvas board "Annual salaries").
 *
 * Controls live in the URL rather than in component state. Two things follow.
 * First, a pasted or reloaded URL reproduces the exact view — previously only
 * the year survived, so a cadence or currency selection could not be shared.
 * Second, the page stops fetching the summary twice: an effect used to copy the
 * server's resolved `periodType` and `currency` into state, which changed the
 * query key and triggered a second request on every load and year change
 * (finding U13). The server resolves its own defaults and the client simply
 * leaves those params absent until the user picks something.
 *
 * The rebuild moved the page's furniture and nothing else: the header carries
 * the three actions, the toolbar carries the four selectors, and the panels
 * below are unchanged in order and in data. `getSummary` is still one query, so
 * the round-trip budget `test/annual-router.test.ts` asserts still holds.
 */
export function AnnualDashboard({
  initialYear,
  availableYears,
}: {
  initialYear: number;
  availableYears: number[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [categoriserOpen, setCategoriserOpen] = useState(0);

  const yearParam = Number(searchParams.get("year"));
  const year = Number.isInteger(yearParam) && yearParam > 2000 ? yearParam : initialYear;

  const cadenceParam = searchParams.get("cadence");
  const cadence = PERIOD_TYPES.includes(cadenceParam as PeriodTypeValue)
    ? (cadenceParam as PeriodTypeValue)
    : undefined;

  const currencyParam = searchParams.get("currency");
  const currency =
    currencyParam && /^[A-Za-z]{3}$/.test(currencyParam) ? currencyParam.toUpperCase() : undefined;

  const methodParam = searchParams.get("method");
  const method = METHODS.includes(methodParam as MethodValue)
    ? (methodParam as MethodValue)
    : undefined;

  const setParams = useCallback(
    (next: Record<string, string | null>) => {
      const params = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(next)) {
        if (value === null) params.delete(key);
        else params.set(key, value);
      }
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [router, pathname, searchParams],
  );

  const summaryQuery = trpc.annual.getSummary.useQuery(
    { year, periodType: cadence, currency, forecastMethod: method },
    {
      retry: 1,
      // Keep the previous year's figures on screen while the next load runs,
      // instead of collapsing the whole page to skeletons (finding U13).
      placeholderData: keepPreviousData,
    },
  );

  const summary = summaryQuery.data ?? null;
  const methodsAvailable = summary?.methodsAvailable ?? ["run_rate", "average"];
  const openCategoriser = useCallback(() => setCategoriserOpen((n) => n + 1), []);
  /**
   * Step 12a. FORECAST_HOLDS_HEADCOUNT has no fix — the forecast cannot
   * invent a hiring plan — so its action takes the reader to the card that
   * prices one rather than opening a dialog.
   */
  const scenarioRef = useRef<HTMLDivElement>(null);
  const openScenario = useCallback(() => {
    scenarioRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="Annual salaries"
        title={String(year)}
        lede="Calendar-year payroll totals and forecast"
        actions={
          summary ? (
            <>
              <CategoryManager
                year={summary.year}
                currency={summary.currency}
                periodType={summary.periodType}
                hasUncategorised={summary.warnings.some((w) => w.code === "UNCATEGORISED")}
                openSignal={categoriserOpen}
              />
              <BudgetInput
                key={`${summary.year}-${summary.currency}`}
                year={summary.year}
                currency={summary.currency}
                disabled={summary.coverage.expected === 0}
              />
              <AnnualExport summary={summary} />
            </>
          ) : undefined
        }
      />

      <div className="flex flex-wrap items-center gap-3 rounded-cv-lg border border-cv-line bg-cv-surface px-4 py-3">
        <YearSelector
          initialYear={year}
          availableYears={availableYears}
          // Changing the year clears the cadence and currency so the server can
          // resolve them again for that year.
          onYearChange={(next) => setParams({ year: String(next), cadence: null, currency: null })}
        />

        {summary && summary.allPeriodTypes.length > 1 && (
          <Select value={summary.periodType} onValueChange={(v) => setParams({ cadence: v })}>
            <SelectTrigger aria-label="Pay cadence" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {summary.allPeriodTypes.map((pt) => (
                <SelectItem key={pt} value={pt}>
                  {PERIOD_TYPE_LABELS[pt] ?? pt}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {summary && summary.allCurrencies.length > 1 && (
          <Select value={summary.currency} onValueChange={(v) => setParams({ currency: v })}>
            <SelectTrigger aria-label="Currency" className="w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {summary.allCurrencies.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <Select
          value={summary?.forecastMethod ?? method ?? "run_rate"}
          onValueChange={(v) => setParams({ method: v })}
        >
          <SelectTrigger aria-label="Forecast method" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {methodsAvailable.map((m) => (
              <SelectItem key={m} value={m}>
                {METHOD_LABELS[m] ?? m}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {summary && (
          /* Coverage is a fact until something is missing, and a warning once
             it is: a year short of a period is a year whose totals are short. */
          <Badge
            tone={summary.missingLabels.length > 0 ? "warning" : "neutral"}
            icon={summary.missingLabels.length > 0 ? "alert" : undefined}
          >
            {summary.coverage.uploaded} of {summary.coverage.expected} periods
            {summary.coverage.estimatedLabels.length > 0 &&
              ` · ${summary.coverage.estimatedLabels.length} estimated`}
          </Badge>
        )}

        {summaryQuery.isFetching && !summaryQuery.isLoading && (
          <span className="text-xs leading-4 text-cv-ink-subtle" role="status">
            Updating…
          </span>
        )}
      </div>

      {summary && (
        <AnnualWarnings
          warnings={summary.warnings}
          onCategorise={openCategoriser}
          onOpenScenario={openScenario}
        />
      )}

      {summaryQuery.isLoading ? (
        <AnnualKpiCards summary={null} />
      ) : summaryQuery.isError ? (
        /* A plain message: error.tsx used to print the raw error (finding U15). */
        <Notice
          tone="danger"
          title="Could not load the annual summary"
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw aria-hidden="true" />}
              onClick={() => summaryQuery.refetch()}
            >
              Retry
            </Button>
          }
        >
          Something went wrong while building the figures for {year}. Retrying usually works; if it
          does not, the payroll data for this year may need re-uploading.
        </Notice>
      ) : summary && summary.coverage.uploaded === 0 ? (
        /* The empty state now shows whenever nothing is uploaded. It used to
           require `expected === 0` as well, but coverage always expects 12
           monthly slots, so a year with no data rendered a page of zeros
           instead (finding U12). */
        <EmptyState
          title={`No payroll uploaded for ${summary.year}`}
          description={`Upload a payroll period to start building the annual view. A period counts toward ${summary.year} when its status is ready and its end date falls in that year.`}
          action={
            <Button onClick={() => router.push("/payroll-periods")}>Go to payroll periods</Button>
          }
        />
      ) : summary ? (
        <>
          <AnnualKpiCards summary={summary} />

          {summary.coverage.expected > 0 && <AnnualBudgetCard summary={summary} />}

          <AnnualInsights summary={summary} />

          <AnnualPeriodsChart summary={summary} />

          {/*
            Review PR 10 item 1. Directly below the per-period chart, because it
            is the same money and the pair is the finding: May 2026 of the US
            year is three bars up there and one here, and the 49% "rise" between
            April and May only exists in the first of the two.
          */}
          <AnnualMonthly summary={summary} />

          {/* items-start, so a short card no longer stretches to match a tall
              neighbour and leave a block of empty space (finding U14). */}
          <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
            <AnnualBridge summary={summary} />
            <AnnualStatutory summary={summary} />
          </div>

          {/*
            Review PR 5.8. Below the statutory panel, because it is the same
            subject read a different way: that one is what the year cost in tax
            and social security, this is where one of those figures is short of
            what the register's own qualifying earnings imply.
          */}
          <AnnualSuper year={year} currency={summary.currency} />

          {/*
            Review PR 9.3 item 4. Directly below the super panel, which is one
            of its three sources: the panel above is the whole superannuation
            position, period by period, and this is where its called shortfall
            is added to everything else the year has open.
          */}
          <AnnualExceptions year={year} currency={summary.currency} />

          <AnnualYoY summary={summary} />

          {/*
            Review PR 9.1. Directly below the strip, because it decomposes the
            same comparison and is priced on the headcount the strip prints.
          */}
          <AnnualYoYDrivers summary={summary} />

          <AnnualHeadcountChart summary={summary} />

          {/* Review PR 11.3: under the headcount chart, because it answers the
              question that chart raises — who left, and from where. */}
          <AnnualAttrition summary={summary} />

          <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
            <AnnualCategories summary={summary} onCategorise={openCategoriser} />
            <div className="grid grid-cols-1 items-start gap-6">
              <AnnualLeave summary={summary} onCategorise={openCategoriser} />
              {/* Review PR 11.2. Beside the absence panel, because the two
                  answer the same kind of question — what the register counted
                  rather than what it paid. */}
              <AnnualHours summary={summary} onCategorise={openCategoriser} />
              <AnnualMix summary={summary} />
            </div>
          </div>

          <div ref={scenarioRef}>
            <AnnualScenario summary={summary} />
          </div>

          {/* Review PR 13: null for an admin, a note for everyone else. */}
          <AnnualDepartments summary={summary} smallGroupNote={summary?.smallGroupNote} />

          <AnnualAuditTrail />
        </>
      ) : null}
    </div>
  );
}
