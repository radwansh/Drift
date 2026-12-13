"use client";

import type { AnnualSummary } from "@saas/payroll-core";
import { AnnualKpiCard, AnnualKpiCardSkeleton } from "@/components/annual/annual-kpi-card";
import {
  formatCompact,
  formatCount,
  formatHeadcountAverage,
  formatMoney,
  formatPct,
  formatRatio,
  periodNameFor,
  type Scope,
} from "@/components/annual/annual-utils";

interface AnnualKpiCardsProps {
  summary: AnnualSummary | null;
}

/** Six cards, so three across on a desktop and two rows — never six in a line. */
const GRID = "grid grid-cols-1 items-start gap-5 sm:grid-cols-2 xl:grid-cols-3";

/**
 * The KPI row (step 34, finding U5), on Ink & Signal.
 *
 * Four problems, all fixed here: cards mixed scopes without saying so (the
 * employer-cost card was a full-year forecast sitting next to to-date cards);
 * they mixed money formats, printing "$3,089,200.00" under "USD 2.67M"; they
 * showed raw ISO dates ("up to 2026-09-30"); and turnover was computed but never
 * displayed anywhere.
 */
export function AnnualKpiCards({ summary }: AnnualKpiCardsProps) {
  if (!summary) {
    return (
      <section className={GRID} aria-label="Key figures" aria-busy="true">
        {Array.from({ length: 6 }).map((_, i) => (
          <AnnualKpiCardSkeleton key={i} />
        ))}
      </section>
    );
  }

  const currency = summary.currency;
  const { actual, forecast, fullYear } = summary.bridge;
  const statutory = summary.statutory;

  const actualPeriods = summary.periods.filter((p) => p.kind === "actual");
  const latestPeriod =
    actualPeriods.length > 0 ? actualPeriods[actualPeriods.length - 1] : undefined;
  /**
   * **Employed at the latest period end** — the headline (PR 6.1).
   *
   * It was the register's row count, which is "people paid": June 2027 of the
   * Australian year has 50 rows and 49 people still employed, so this card said
   * 50 while the Employee File list said 49 about the same company on the same
   * day. The two now read the same definition.
   */
  const latestHeadcount = latestPeriod?.headcount ?? null;
  const latestPaid = latestPeriod?.paid ?? null;

  const costPerEmployeeToDate =
    summary.avgHeadcountYtd > 0 ? actual.totalEmploymentCost / summary.avgHeadcountYtd : null;
  const costPerEmployeeAnnualised =
    summary.avgHeadcountFullYear > 0
      ? fullYear.totalEmploymentCost / summary.avgHeadcountFullYear
      : null;

  /**
   * **The one figure, from the summary, not a second sum computed here.**
   *
   * This card added `employerOnCostTotal` — *every* employer cost — to income
   * tax and employee social security, so the US year counted 334,480.00 of
   * health insurance and 79,010.17 of 401(k) match as tax. It read
   * 1,327,381.42 while the Statutory panel on the same page read 893,580.69,
   * both off the same summary. `statutory.taxesAndSocialSecurity` uses the
   * statutory employer categories only, and the panel reads the same field.
   */
  const taxesToDate = statutory.taxesAndSocialSecurity;

  const estimatedCount = summary.coverage.estimatedLabels.length;
  const estimatedBadge =
    estimatedCount > 0
      ? `incl. ${estimatedCount} estimated ${estimatedCount === 1 ? "period" : "periods"}`
      : undefined;

  const lastPeriod = periodNameFor(summary.coverage.lastPeriodEnd);

  const cards: {
    title: string;
    display: string;
    fullValue?: string;
    scope: Scope;
    subtext?: string;
    badge?: string;
  }[] = [
    {
      title: "Salaries paid",
      display: formatCompact(actual.net, currency),
      fullValue: formatMoney(actual.net, currency),
      scope: "to_date",
      // A period name, not an ISO date.
      subtext: `Net, through ${lastPeriod}. Gross ${formatCompact(actual.gross, currency)}.`,
    },
    {
      title: `Salaries forecast`,
      display: formatCompact(fullYear.net, currency),
      fullValue: formatMoney(fullYear.net, currency),
      scope: "full_year_forecast",
      subtext: `Net. ${formatCompact(actual.net, currency)} paid plus ${formatCompact(forecast.net, currency)} to come.`,
      badge: estimatedBadge,
    },
    {
      title: "Total employer cost",
      display: formatCompact(fullYear.totalEmploymentCost, currency),
      fullValue: formatMoney(fullYear.totalEmploymentCost, currency),
      // v1 showed this figure with no label at all, so a forecast read as fact.
      scope: "full_year_forecast",
      subtext: `Gross plus employer costs. ${formatCompact(actual.totalEmploymentCost, currency)} to date.`,
      badge: estimatedBadge,
    },
    {
      title: "Employed",
      display: latestHeadcount !== null ? formatCount(latestHeadcount) : "—",
      scope: "to_date",
      subtext: [
        // "N paid" sits under the headline, because the two differ by exactly
        // the people a final pay covers and a reader needs both.
        latestPaid !== null ? `${formatCount(latestPaid)} paid in ${lastPeriod}` : null,
        `average ${formatHeadcountAverage(summary.avgHeadcountYtd)}`,
        `${formatCount(summary.headcount.joinerTotal)} joined`,
        summary.headcount.rehireTotal > 0
          ? `of which ${formatCount(summary.headcount.rehireTotal)} rehires`
          : null,
        // Null is "not yet known", and must not print as "0 left".
        summary.headcount.terminationDatesMapped || summary.headcount.leaverTotal > 0
          ? `${formatCount(summary.headcount.leaverTotal)} left`
          : "leavers not yet known",
        /**
         * **One turnover figure for a complete year.** Turnover was computed
         * and never shown at all (finding C9 / KPI 9); then it was shown twice,
         * as "8.3% · 8.3% annualised", which is not two facts. The annualised
         * rate only appears while the year is still running.
         */
        `turnover ${formatPct(summary.headcount.turnoverRate)}`,
        !summary.headcount.complete && summary.headcount.annualisedTurnoverRate !== null
          ? `${formatPct(summary.headcount.annualisedTurnoverRate)} annualised`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    },
    {
      title: "Cost per employee",
      display:
        costPerEmployeeToDate !== null ? formatCompact(costPerEmployeeToDate, currency) : "—",
      fullValue:
        costPerEmployeeToDate !== null ? formatMoney(costPerEmployeeToDate, currency) : undefined,
      // v1 led with a year-to-date figure and put an annualised one beside it
      // without saying which was which.
      scope: "to_date",
      subtext:
        costPerEmployeeAnnualised !== null
          ? [
              `Annualised ${formatCompact(costPerEmployeeAnnualised, currency)} on average headcount ${formatHeadcountAverage(summary.avgHeadcountFullYear)}.`,
              /**
               * **Per FTE, where the register states one** (review PR 11.2).
               *
               * Cost per head counts a half-time employee as a whole one, so a
               * company with much part-time work reads cheaper per person than
               * it is per unit of work. Both figures are shown rather than one
               * replacing the other: heads is what a headcount budget is set
               * in, FTE is what the work actually costs.
               */
              summary.hours.costPerFte !== null
                ? `${formatCompact(summary.hours.costPerFte, currency)} per FTE on ${formatRatio(summary.hours.avgFte)} average FTE.`
                : null,
            ]
              .filter(Boolean)
              .join(" ")
          : undefined,
    },
    {
      title: "Taxes and social security",
      display: formatCompact(taxesToDate, currency),
      fullValue: formatMoney(taxesToDate, currency),
      scope: "to_date",
      // State the definition on screen (KPI 13).
      subtext: `Income tax, employee social security and employer on-costs. Employer on-cost rate ${formatPct(
        statutory.employerOnCostRate,
      )} of gross.`,
    },
  ];

  return (
    <section className={GRID} aria-label="Key figures">
      {cards.map((card) => (
        <AnnualKpiCard key={card.title} {...card} />
      ))}
    </section>
  );
}
