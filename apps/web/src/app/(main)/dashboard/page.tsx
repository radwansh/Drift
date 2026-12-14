"use client";

import { spanNoteOf } from "@/lib/pair-span-note";
import { useState, useCallback, useEffect, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import type { AggregatedSummary } from "@saas/payroll-core";
import { trpc } from "@/lib/trpc";
import { PERIOD_TYPE_LABELS } from "@/lib/constants";
import { usePeriodOptions } from "@/hooks/use-period-options";
import { Button, EmptyState, Notice, PageHeader } from "@/components/cv";
import { PeriodSelector } from "@/components/dashboard/period-selector";
import { AiSummaryBanner } from "@/components/dashboard/ai-summary-banner";
import { KpiCards } from "@/components/dashboard/kpi-cards";
import { DriverBridgePanel } from "@/components/dashboard/driver-bridge-panel";
import { ToCheckPanel } from "@/components/dashboard/to-check-panel";
import { VarianceDistributionChart } from "@/components/dashboard/variance-distribution-chart";
import { ComponentBreakdown } from "@/components/dashboard/component-breakdown";
import { AnomalyFlagsPanel } from "@/components/dashboard/anomaly-flags-panel";
import {
  openExposureTotal,
  withReviews,
} from "@/components/dashboard/anomaly-groups";
import { EDITOR_ROLES, PAY_DETAIL_ROLES } from "@/lib/roles";
import { DepartmentBreakdown } from "@/components/dashboard/department-breakdown";
import { TopMovers } from "@/components/dashboard/top-movers";

/**
 * Dashboard — the Ink & Signal rebuild (canvas board "Dashboard", Main.dc.html).
 *
 * The data flow is unchanged from the previous page: `comparisons.run` on the server,
 * periods selected by id, the narrative built here by rules. Only the layout moved:
 *
 * - PageHeader carries the comparison ("July 2026 vs June 2026": current first, as the
 *   design system's voice rules read periods), and the period toolbar stays on screen
 *   after a run, so changing a period is one step rather than a reload.
 * - The summary and the anomaly flags share a row (2fr / 1fr), the distribution and the
 *   component variance share the next, then the department and movers tables.
 * - The narrative is rule-based, so the banner says so (`source="rules"`) and carries no
 *   model name, per CLAUDE.md. The Regenerate button is gone: it only logged to the
 *   console. Bring it back when there is an AI narrative to regenerate.
 */
export default function DashboardPage() {
  const searchParams = useSearchParams();
  /**
   * **The cadence, defaulted from the company's own data** (review PR 12.2).
   *
   * `""` until the periods arrive, then the cadence of the most recent ready
   * period. It used to be a hard-coded `"monthly"`, so a bi-weekly company
   * read "Monthly" on the control while both pickers listed its fortnights —
   * and the pickers were never filtered by the control at all, so a month
   * could be compared against a fortnight, a 2x variance that is nothing but
   * the calendar.
   */
  const [periodType, setPeriodType] = useState<string>("");
  const {
    periods,
    cadences,
    isLoading: periodsLoading,
    error: periodsError,
  } = usePeriodOptions(periodType || undefined);

  useEffect(() => {
    if (periodType || cadences.length === 0) return;
    setPeriodType(cadences[0]!);
  }, [cadences, periodType]);
  const [currentPeriodId, setCurrentPeriodId] = useState("");
  const [previousPeriodId, setPreviousPeriodId] = useState("");
  const [summary, setSummary] = useState<AggregatedSummary | null>(null);
  const [currency, setCurrency] = useState("USD");
  /**
   * **The run the narrative belongs to** (review PR 7.3).
   *
   * The page held no run id at all, because it wrote its own prose from the
   * summary and never asked the server for any. `ai.getNarrative` keys on the
   * run, so the id has to be kept — set from `run`'s result and from the stored
   * comparison the page opens on, which are the only two ways a summary gets
   * onto this screen.
   */
  const [comparisonRunId, setComparisonRunId] = useState("");
  /**
   * **What the two periods are to each other** (review PR 7.5) as one sentence,
   * or `""` for an adjacent same-cadence pair — every pair in the Australian
   * year and 46 of the 47 in the US one. The wording lives in
   * `lib/pair-span-note.ts` because the Detailed View shows the same fact, and
   * two wordings of one fact invite the reader to think they are two facts.
   *
   * It goes in the lede rather than the title: the title is the pair, and this
   * is about the space between them.
   */
  const [spanNote, setSpanNote] = useState("");

  const comparison = trpc.comparisons.run.useMutation({
    onSuccess: (result) => {
      setSummary(result.summary);
      setCurrency(result.currency);
      setComparisonRunId(result.comparisonRun.id);
      setSpanNote(spanNoteOf(result.pairSpan));
    },
  });

  /**
   * **The stored comparison this page opens on** (review PR 12.1).
   *
   * The page used to preselect two periods and then wait for a click, so
   * arriving showed an empty screen with a Compare button on a company whose
   * comparisons are already stored. `latest` reads the newest completed run
   * and computes nothing, so the figures are on screen before anyone presses
   * anything — and a **viewer**, who may not create a run, sees the same
   * screen an admin does.
   */
  const latest = trpc.comparisons.latest.useQuery(undefined, {
    // The stored run does not change while this page is open unless this page
    // changes it, and `run`'s own `onSuccess` already sets the state.
    refetchOnWindowFocus: false,
  });

  const loading = comparison.isPending || latest.isLoading;

  /**
   * **Review PR 12.3: the anomaly review state for the pair on screen.**
   *
   * Keyed on the two period ids rather than the run, so it survives a re-run —
   * see `server/routers/anomaly-reviews.ts` for why that is the design.
   */
  const pairReady = currentPeriodId !== "" && previousPeriodId !== "";
  /**
   * **The narrative, from the server** (review PR 7.3).
   *
   * Never generates and spends nothing: `ai.getNarrative` returns the stored
   * text when there is one and deterministic prose when there is not, which is
   * why it is safe on the first view of every comparison and why a viewer may
   * read it.
   */
  const narrative = trpc.ai.getNarrative.useQuery(
    { comparisonRunId },
    { enabled: comparisonRunId !== "" },
  );

  const writeNarrative = trpc.ai.generateNarrative.useMutation({
    onSuccess: () => {
      void narrative.refetch();
    },
  });

  const anomalyReviews = trpc.anomalyReviews.listForPair.useQuery(
    { currentPeriodId, previousPeriodId },
    { enabled: pairReady },
  );

  const account = trpc.auth.getMe.useQuery();
  const role = account.data?.role ?? null;
  const canReadPayDetail = role !== null && PAY_DETAIL_ROLES.includes(role as never);
  const canSetReview = role !== null && EDITOR_ROLES.includes(role as never);

  const setReviewMutation = trpc.anomalyReviews.set.useMutation({
    onSuccess: () => {
      void anomalyReviews.refetch();
    },
  });

  const setReview = useCallback(
    (input: {
      employeeExternalId: string;
      flagType: string;
      status: "open" | "reviewed" | "accepted";
      note?: string;
    }) => {
      if (!pairReady) return;
      setReviewMutation.mutate({ ...input, currentPeriodId, previousPeriodId });
    },
    [setReviewMutation, currentPeriodId, previousPeriodId, pairReady],
  );

  /**
   * **No department filter on this screen** (review PR 12.3).
   *
   * `AnomalyResult` carries the employee id and not their department, and the
   * Dashboard holds only the `AggregatedSummary` — it never fetches the
   * per-employee rows, which is what makes it two round trips. The panel
   * supports the filter and hides it when no lookup is supplied; the Detailed
   * View has the rows and is where it belongs. Reaching for the department
   * here would mean fetching every employee to filter a panel.
   */

  /** Open exposure, which is what the tile reports (review PR 12.3). */
  const openExposure = useMemo(
    () =>
      summary
        ? openExposureTotal(withReviews(summary.anomalies, anomalyReviews.data ?? []))
        : 0,
    [summary, anomalyReviews.data],
  );

  /**
   * Draw the stored run as soon as it arrives (review PR 12.1).
   *
   * Only while nothing has been computed in this session: once `run` has
   * answered, its figures are the newer ones and this must not overwrite them.
   */
  useEffect(() => {
    const stored = latest.data;
    if (!stored || summary) return;
    setSummary(stored.summary as AggregatedSummary);
    setCurrency(stored.currency);
    setComparisonRunId(stored.comparisonRunId);
    setSpanNote(spanNoteOf(stored.pairSpan));
  }, [latest.data, summary]);

  // Preselect: the period named in the URL (from the Payroll Periods page's Compare
  // action) against the one before it, else the stored run's own pair, else the
  // two most recent.
  useEffect(() => {
    if (periods.length === 0) return;
    const requested = searchParams.get("periodId");
    const index = requested ? periods.findIndex((p) => p.id === requested) : -1;

    if (index >= 0) {
      setCurrentPeriodId(periods[index]!.id);
      const prior = periods[index - 1] ?? periods.find((p) => p.id !== periods[index]!.id);
      if (prior) setPreviousPeriodId(prior.id);
      return;
    }

    /**
     * The pair the figures on screen actually belong to (review PR 12.1).
     * Preselecting the two most recent periods while drawing a stored run of
     * an older pair would put one comparison in the dropdowns and another in
     * the cards — which is the mismatch the stored ids exist to prevent. Both
     * ids must still be periods this cadence lists, or the selectors would
     * show blanks.
     */
    const stored = latest.data;
    if (
      stored &&
      periods.some((p) => p.id === stored.currentPeriodId) &&
      periods.some((p) => p.id === stored.previousPeriodId)
    ) {
      setCurrentPeriodId(stored.currentPeriodId);
      setPreviousPeriodId(stored.previousPeriodId);
      return;
    }

    setCurrentPeriodId(periods[periods.length - 1]!.id);
    if (periods.length >= 2) setPreviousPeriodId(periods[periods.length - 2]!.id);
  }, [periods, searchParams, latest.data]);

  const runComparisonHandler = useCallback(() => {
    if (!currentPeriodId || !previousPeriodId || currentPeriodId === previousPeriodId) return;
    comparison.mutate({ currentPeriodId, previousPeriodId });
  }, [comparison, currentPeriodId, previousPeriodId]);

  const currentLabel = periods.find((p) => p.id === currentPeriodId)?.label ?? "";
  const previousLabel = periods.find((p) => p.id === previousPeriodId)?.label ?? "";
  const comparisonLabel =
    currentLabel && previousLabel ? `${currentLabel} vs ${previousLabel}` : "";

  const cadenceLabel = PERIOD_TYPE_LABELS[periodType] ?? periodType;

  const errorMessage = periodsError?.message ?? comparison.error?.message ?? null;

  const selector = (
    <PeriodSelector
      periodType={periodType}
      onPeriodTypeChange={setPeriodType}
      /* Review PR 12.2: nothing to choose on a single-cadence company, which
         is every company in the product today. */
      cadences={cadences}
      periods={periods}
      currentPeriodId={currentPeriodId}
      previousPeriodId={previousPeriodId}
      onCurrentPeriodChange={setCurrentPeriodId}
      onPreviousPeriodChange={setPreviousPeriodId}
      onCompare={runComparisonHandler}
      loading={loading}
    />
  );

  const errorNotice = errorMessage ? (
    <Notice tone="danger" title="Could not run the comparison">
      {errorMessage}
    </Notice>
  ) : null;

  if (!summary) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          eyebrow="Dashboard"
          title="Compare two payroll periods"
          lede="Pick a current and a previous period. Every change between them lands here: totals, people, pay components and anything worth a second look."
        />
        {selector}
        {errorNotice}
        {!periodsLoading && periods.length < 2 && (
          <EmptyState
            title={periods.length === 0 ? "No payroll data yet" : "One period so far"}
            description={
              periods.length === 0
                ? "Upload your first payroll period to start comparing. Each upload becomes one period."
                : "A comparison needs two periods. Upload another one to see what changed."
            }
            action={
              <Button href="/payroll-periods" iconLeft="upload">
                {periods.length === 0 ? "Upload a payroll period" : "Upload another period"}
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        eyebrow="Dashboard"
        title={comparisonLabel || "Comparison"}
        lede={`${cadenceLabel} payroll. Every change since ${previousLabel || "the previous period"}, in one place.${spanNote ? ` ${spanNote}` : ""}`}
      />

      {selector}
      {errorNotice}

      <KpiCards summary={summary} currency={currency} previousLabel={previousLabel} />

      {/*
        The review's KPI order: what it costs, why it moved, then the money to
        check before anybody approves it.
      */}
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <DriverBridgePanel
          drivers={summary.drivers}
          currency={currency}
          previousLabel={previousLabel}
          currentLabel={currentLabel}
        />
        <ToCheckPanel
          exposure={summary.exposure}
          /*
            Review PR 12.3: the tile counts what nobody has dealt with. It
            summed every finding, so marking one reviewed changed nothing on it
            and the figure only ever grew.
          */
          openExposure={openExposure}
          currency={currency}
          currentLabel={currentLabel}
        />
      </div>

      <div className="grid grid-cols-1 items-stretch gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {/*
          **Review PR 7.3: one narrative, labelled by whoever wrote it.**

          The page used to build its own text and pass a hard-coded "rules".
          That text printed a negative variance without its minus sign, called
          the net variance "the total of the increases" (it is neither a total
          nor of the increases), described a change in *net pay* as a salary
          increase, and always said "N new employees were added this period",
          including "0". Meanwhile `ai.getNarrative` was never called from
          anywhere, and migration 0012's two attribution columns were written
          and never read.

          `source` is now the server's answer: "ai" for stored model output,
          "rules" for the deterministic text the procedure computes when
          nothing is stored. Generating is offered only to a caller who may
          spend the call — `ai.generateNarrative` is an `editorProcedure`, so a
          viewer offered the button would be offered a refusal.
        */}
        {narrative.data?.narrative && (
          <AiSummaryBanner
            narrative={narrative.data.narrative}
            source={narrative.data.source === "ai" ? "ai" : "rules"}
            onRegenerate={
              narrative.data.canGenerate && canSetReview
                ? () => writeNarrative.mutate({ comparisonRunId })
                : undefined
            }
            generating={writeNarrative.isPending}
          />
        )}
        <AnomalyFlagsPanel
          anomalies={summary.anomalies}
          currency={currency}
          /* Review PR 12.3: the recorded judgements for this pair. */
          reviews={anomalyReviews.data ?? []}
          onSetReview={canSetReview ? setReview : undefined}
          canReadPayDetail={canReadPayDetail}
        />
      </div>

      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
        <VarianceDistributionChart distribution={summary.distribution} />
        <ComponentBreakdown
          components={summary.componentBreakdown}
          currency={currency}
          comparisonLabel={comparisonLabel}
        />
      </div>

      <DepartmentBreakdown
        departments={summary.departmentBreakdown}
        currency={currency}
        previousLabel={previousLabel}
        currentLabel={currentLabel}
      />

      <TopMovers
        movers={summary.topMovers}
        currency={currency}
        previousLabel={previousLabel}
        currentLabel={currentLabel}
      />
    </div>
  );
}
