"use client";

import { Panel, Notice, Badge, Icon } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc } from "@/lib/trpc";
import { formatMoney } from "@/components/annual/annual-utils";

interface AnnualSuperProps {
  year: number;
  currency: string;
}

/**
 * **The superannuation compliance panel** (review PR 5.8).
 *
 * The Payday Super check already existed and already found the Australian
 * year's three super mistakes — and then threw the answer away. It ran in the
 * upload wizard only, nothing stored it, and the moment the modal closed the
 * findings existed nowhere. This reads what `ingest` now stores.
 *
 * ## What it says, and what it will not
 *
 * `docs/AU_PAYROLL_SPEC.md` section 8 draws the line and this panel is where it
 * matters most, because this is the screen somebody would quote:
 *
 *   - "This register shows employer super below 12% of qualifying earnings" is
 *     a finding about a file.
 *   - "This employer breached Payday Super" is a legal conclusion, and the
 *     product must not state it.
 *
 * So every figure here is the register's, every sentence comes from the stored
 * check rather than being written again in the browser, and the words "late",
 * "breach" and "charge" do not appear.
 *
 * ## Three numbers, deliberately not one
 *
 * The certain shortfall; what rests on whether leave loading counts towards
 * qualifying earnings, which the ATO's draft guidance has not finalised; and
 * the periods with no stored check at all, which is every period uploaded
 * before migration 0015. Adding the second into the first would resolve a
 * question the ATO has not, and ignoring the third would report a clean
 * position for a year nobody checked.
 *
 * ## Its own query
 *
 * Not part of `getSummary`, which is asserted at exactly two batched round
 * trips — a third would fail that test rather than quietly cost a request. It
 * is also a different question with a different cadence: this changes when a
 * period lands, not when somebody moves the year selector.
 */
export function AnnualSuper({ year, currency }: AnnualSuperProps) {
  const query = trpc.annual.getSuperCompliance.useQuery({ year }, { retry: 1 });
  const report = query.data ?? null;

  if (query.isPending) {
    return (
      <Panel headingId="annual-super-h" title="Superannuation compliance">
        <Skeleton className="h-40 w-full" />
      </Panel>
    );
  }

  /**
   * **Hidden for a company the check does not run for.** Every period of the US
   * year stores `not_australian`, and a panel about Australian superannuation on
   * an American payroll is noise. A company with an Australian period keeps the
   * panel even for the months the check could not run, because "not checked" is
   * the thing it exists to say.
   */
  if (report === null || !report.periods.some((p) => p.status !== "not_australian")) {
    return null;
  }

  const { totals } = report;
  const hasFinding = totals.shortfall > 0 || totals.uncertainShortfall > 0;

  return (
    <Panel
      headingId="annual-super-h"
      title="Superannuation compliance"
      description={
        hasFinding
          ? `This year's registers show ${formatMoney(totals.shortfall, currency)} less employer super than 12% of qualifying earnings` +
            (totals.uncertainShortfall > 0
              ? `, plus up to ${formatMoney(totals.uncertainShortfall, currency)} if leave loading counts towards super.`
              : ".")
          : "Every checked register shows employer super at or above 12% of qualifying earnings."
      }
    >
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-cv-lg border border-cv-line p-3">
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">Shortfall shown</p>
            <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">
              {formatMoney(totals.shortfall, currency)}
            </p>
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              {totals.below === 1
                ? "1 employee result below 12%."
                : `${totals.below} employee results below 12%.`}
            </p>
          </div>
          <div className="rounded-cv-lg border border-cv-line p-3">
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">Depends on leave loading</p>
            <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">
              {formatMoney(totals.uncertainShortfall, currency)}
            </p>
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              {totals.uncertain === 1
                ? "1 result the register cannot settle."
                : `${totals.uncertain} results the register cannot settle.`}
            </p>
          </div>
          <div className="rounded-cv-lg border border-cv-line p-3">
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">Together</p>
            <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">
              {formatMoney(totals.exposure, currency)}
            </p>
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              Across {totals.ran === 1 ? "1 checked period" : `${totals.ran} checked periods`}.
            </p>
          </div>
        </div>

        {report.uncheckedPeriods > 0 && (
          <Notice tone="warning" title="Some periods have no stored check">
            {report.uncheckedPeriods === 1
              ? "1 period in this year"
              : `${report.uncheckedPeriods} periods in this year`}{" "}
            was uploaded before Clarivo kept this check, so nothing above covers it. Upload the
            register again to fill it in. A missing check is not a clean one.
          </Notice>
        )}

        {report.periodsWithoutPayDate > 0 && (
          <Notice tone="info" title="No pay date, so no due date">
            {report.periodsWithoutPayDate === 1
              ? "1 period has no pay date recorded"
              : `${report.periodsWithoutPayDate} periods have no pay date recorded`}
            . The seven-business-day window is counted from the day the employee is paid, which is
            not the period end — so where the pay date is unknown no due date is shown. Enter it on
            the upload, or map a pay-date column on the register.
          </Notice>
        )}

        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 border-b border-cv-line pb-1 text-xs leading-4 text-cv-ink-subtle sm:grid-cols-[1fr_auto_auto_auto]">
            <span>Period</span>
            <span className="hidden text-right sm:block">Shortfall shown</span>
            <span className="hidden text-right sm:block">Depends on leave loading</span>
            <span className="text-right">Received by</span>
          </div>

          {report.periods.map((period) => (
            <div
              key={period.payrollPeriodId}
              className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-1 text-sm leading-5 sm:grid-cols-[1fr_auto_auto_auto]"
            >
              <span className="flex min-w-0 flex-wrap items-baseline gap-2">
                <span className="truncate text-cv-ink">
                  {period.periodStart} – {period.periodEnd}
                </span>
                {period.status !== "ran" && (
                  <Badge tone="neutral">{STATUS_LABELS[period.status] ?? period.status}</Badge>
                )}
              </span>
              <span className="cv-num hidden text-right text-cv-ink sm:block">
                {period.status === "ran" ? formatMoney(period.shortfall, currency) : "—"}
              </span>
              <span className="cv-num hidden text-right text-cv-ink-muted sm:block">
                {period.status === "ran" && period.uncertainShortfall > 0
                  ? formatMoney(period.uncertainShortfall, currency)
                  : "—"}
              </span>
              <span className="cv-num text-right text-cv-ink-muted">
                {period.due === null ? (
                  <span className="text-cv-ink-subtle">Pay date not known</span>
                ) : (
                  <span title={period.due.message}>{period.due.dueDate} at the earliest</span>
                )}
              </span>
            </div>
          ))}
        </div>

        {/*
          The qualification, in the panel rather than only in a tooltip. Clarivo
          counts Monday to Friday and has no public-holiday calendar, so every
          date above is the earliest the window can close — and a holiday
          observed across a whole State or Territory moves it later.
        */}
        <p className="m-0 flex items-start gap-2 border-t border-cv-line pt-3 text-xs leading-4 text-cv-ink-subtle">
          <Icon name="info" size={14} className="mt-0.5 flex-none" />
          <span>
            Figures are what the register shows, not a legal position: Clarivo cannot see a
            contribution, a fund or a payment date. Due dates count Monday to Friday only, so a
            public holiday observed across a whole State or Territory moves them later. A first
            contribution to a fund — a new starter, a rehire or a fund switch — has twenty business
            days rather than seven.
          </span>
        </p>
      </div>
    </Panel>
  );
}

/** Why a period's check did not run, in words rather than a status string. */
const STATUS_LABELS: Record<string, string> = {
  not_australian: "Not read as Australian",
  no_super_column: "No employer super column",
  before_commencement: "Before 1 July 2026",
  no_rate_table: "No signed-off rates for that year",
};
