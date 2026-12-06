"use client";

import { Panel, Notice, Badge, Icon, SeverityBadge } from "@/components/cv";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { formatMoney } from "@/components/annual/annual-utils";
import { formatComponentName } from "@/lib/utils";

interface AnnualExceptionsProps {
  year: number;
  currency: string;
}

function typeLabel(type: string): string {
  const words = formatComponentName(type).toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const SOURCE_LABELS: Record<string, string> = {
  file: "Register",
  super: "Payday Super check",
  statutory: "US statutory limits",
};

/**
 * **Exceptions this year** (review PR 9.3 item 4).
 *
 * The year had no answer to "what is open, and how much money is in it". The
 * review's finding was blunt: none of the planted mistakes is costed anywhere.
 * AUD 31,197.87 sat in the Australian fiscal year and at least USD 12,746.54 in
 * the US one, and no screen in the product named either figure.
 *
 * ## The figures come from the Employee File's engine, not from new rules
 *
 * `annual.getExceptions` builds each employee's file and reads its flags. A
 * year table with its own SQL would be a second opinion about the same
 * register, and the first time the two disagreed — a finding here that the
 * person's own file does not show, or the reverse — nobody could tell which was
 * wrong. It also inherits every narrowing that engine already makes: nothing
 * compared across employment spells, so a recycled ID is two people here too.
 *
 * ## Why the headline is not simply the sum of every flag
 *
 * Two kinds of finding carry an amount and only one is money anybody might owe
 * (`FlagExposure.counted`). A duplicate payment, pay after a termination date,
 * a stopped employer match, withholding above a statutory maximum — those are
 * claims. An unexplained base-rate change is a measurement: it is the size of a
 * step. QH-1020's rate was keyed as 64.50 instead of 46.50 for two months and
 * then corrected, so the year holds a step up of 2,964.00, a month at the wrong
 * rate with no step at all, and a step down of 2,657.72 — while the overpayment
 * is 6,712.08, which is none of them. Those rows appear with their amounts,
 * marked as outside the total.
 *
 * The uncertain super is the same discipline from the other direction: 728.15
 * of the Australian year's 11,312.46 rests on whether leave loading counts
 * towards qualifying earnings, which the ATO's draft guidance has not
 * finalised. It is its own row, with its figure, marked excluded — rather than
 * folded in (which would settle a question the ATO has not) or dropped (which
 * would understate the year).
 *
 * ## Its own query, and admins only
 *
 * A `payDetailProcedure`: the table names individuals and prices each, which is
 * reading an individual's pay detail. A viewer's call is refused and the panel
 * renders nothing rather than an error — the same shape `AnnualSuper` uses for
 * a company the check does not apply to. And it is outside `getSummary`, which
 * is asserted at exactly two batched round trips.
 */
export function AnnualExceptions({ year, currency }: AnnualExceptionsProps) {
  const query = trpc.annual.getExceptions.useQuery({ year }, { retry: 1 });
  const report = query.data ?? null;

  if (query.isPending) {
    return (
      <Panel headingId="annual-exceptions-h" title="Exceptions this year">
        <Skeleton className="h-40 w-full" />
      </Panel>
    );
  }

  // A viewer's refusal, or a year with nothing in it. Nothing to say either way.
  if (report === null) return null;

  const { totals, groups } = report;

  if (groups.length === 0) {
    return (
      <Panel
        headingId="annual-exceptions-h"
        title="Exceptions this year"
        description={`No register in ${report.label} raised a warning or a critical finding.`}
      >
        <p className="m-0 text-sm leading-5 text-cv-ink-muted">
          Nothing is open. Movements explained by a joiner, a leaver or a pattern across the company
          are notes rather than findings, and are not counted here.
        </p>
      </Panel>
    );
  }

  const counted = groups.filter((group) => group.inTotal);
  const excluded = groups.filter((group) => !group.inTotal);

  return (
    <Panel
      headingId="annual-exceptions-h"
      title="Exceptions this year"
      description={
        `${report.label}: ${formatMoney(totals.total, currency)} across ` +
        `${totals.employeesFlagged === 1 ? "1 employee" : `${totals.employeesFlagged} employees`}` +
        ` of ${totals.employeesRead} on the registers.`
      }
      actions={
        <Badge tone={totals.total > 0 ? "signal" : "neutral"}>
          {totals.counted} costed
          {totals.uncounted > 0 ? ` · ${totals.uncounted} not priced` : ""}
        </Badge>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Tile
            label="From the registers"
            amount={formatMoney(totals.flags, currency)}
            note="Duplicate payments, pay after a termination date, part periods, exempt overtime, stopped employer matches."
          />
          <Tile
            label="Superannuation"
            amount={formatMoney(totals.super, currency)}
            note={
              report.uncertain.super > 0
                ? `Called by the check. A further ${formatMoney(report.uncertain.super, currency)} rests on leave loading and is not in the total.`
                : "Called by the stored Payday Super check."
            }
          />
          <Tile
            label="Statutory limits"
            amount={formatMoney(totals.statutory, currency)}
            note={report.statutoryNote ?? "No US statutory check applies to this company."}
          />
        </div>

        {report.uncheckedSuperPeriods > 0 && (
          <Notice tone="warning" title="Some periods have no stored super check">
            {report.uncheckedSuperPeriods === 1
              ? "1 period in this year"
              : `${report.uncheckedSuperPeriods} periods in this year`}{" "}
            was uploaded before Clarivo kept that check, so the superannuation figure above does not
            cover it. Upload the register again to fill it in. A missing check is not a clean one.
          </Notice>
        )}

        {report.slotsWithoutUpload > 0 && (
          <Notice tone="info" title="Not every period of the year is uploaded">
            {report.slotsWithoutUpload === 1
              ? "1 period of this year has no upload"
              : `${report.slotsWithoutUpload} periods of this year have no upload`}
            , so every figure here is a floor. Nothing is estimated: a finding about one person is
            never inferred from a period nobody landed.
          </Notice>
        )}

        <GroupTable groups={counted} currency={currency} />

        {excluded.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="m-0 border-t border-cv-line pt-3 text-xs font-medium leading-4 text-cv-ink-subtle">
              Shown, not counted
            </p>
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              These carry a figure and none of it is in the total above. A base movement is the size
              of a step: a rate keyed wrong for two months and then corrected appears as a step up,
              a flat month and a step down, and the overpayment is none of them.
            </p>
            <GroupTable groups={excluded} currency={currency} />
          </div>
        )}

        {/*
          The qualification, on the panel and not only in a tooltip. Three of
          the rules behind these figures describe payments that are lawful, and
          this is the screen somebody would quote.
        */}
        <p className="m-0 flex items-start gap-2 border-t border-cv-line pt-3 text-xs leading-4 text-cv-ink-subtle">
          <Icon name="info" size={14} className="mt-0.5 flex-none" />
          <span>
            Amounts are what the registers show, not a position anybody owes: a payment after a
            termination date may be a final payout, overtime paid to an employee marked Exempt is
            allowed, and Clarivo cannot see a contribution, a fund or a payment date. Findings
            explained by a joiner, a leaver or a pattern across the company are notes and are not
            counted.
          </span>
        </p>
      </div>
    </Panel>
  );
}

function Tile({ label, amount, note }: { label: string; amount: string; note: string }) {
  return (
    <div className="rounded-cv-lg border border-cv-line p-3">
      <p className="m-0 text-xs leading-4 text-cv-ink-subtle">{label}</p>
      <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">{amount}</p>
      <p className="m-0 text-xs leading-4 text-cv-ink-subtle">{note}</p>
    </div>
  );
}

/**
 * Taken off the router's own output rather than re-declared, so a field added
 * to `readAnnualExceptions` cannot be rendered against a stale shape.
 */
type Group = RouterOutputs["annual"]["getExceptions"]["groups"][number];

function GroupTable({ groups, currency }: { groups: Group[]; currency: string }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 border-b border-cv-line pb-1 text-xs leading-4 text-cv-ink-subtle sm:grid-cols-[1fr_auto_auto]">
        <span>Finding</span>
        <span className="hidden text-right sm:block">Employees</span>
        <span className="text-right">Amount</span>
      </div>

      {groups.map((group) => (
        <div key={`${group.source}:${group.type}`} className="flex flex-col gap-1">
          <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 text-sm leading-5 sm:grid-cols-[1fr_auto_auto]">
            <span className="flex min-w-0 flex-wrap items-baseline gap-2">
              <span className="truncate text-cv-ink">{typeLabel(group.type)}</span>
              {/*
                The shared mapping, not a local one: `severity-badge.tsx` is
                where "critical means danger with an icon, warning means signal"
                is decided for every surface that shows an anomaly, and a second
                copy here is how a crimson badge turns up with no icon beside
                it.
              */}
              <SeverityBadge severity={group.severity} />
              <span className="text-xs leading-4 text-cv-ink-subtle">
                {SOURCE_LABELS[group.source] ?? group.source}
              </span>
            </span>
            <span className="cv-num hidden text-right text-cv-ink-muted sm:block">
              {group.employees}
            </span>
            <span className="cv-num text-right text-cv-ink">
              {group.amount > 0 ? formatMoney(group.amount, currency) : "—"}
            </span>
          </div>

          {group.basis !== null && (
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">{group.basis}.</p>
          )}

          {group.unquantified > 0 && (
            <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
              {group.unquantified === group.flags
                ? "No amount Clarivo can defend on any of these."
                : `${group.unquantified} of ${group.flags} carry no amount Clarivo can defend.`}
            </p>
          )}

          {group.worst.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 pl-3">
              {group.worst.map((employee) => (
                <li
                  key={employee.externalId}
                  className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 text-xs leading-4"
                >
                  <span className="min-w-0 truncate text-cv-ink-muted">
                    {employee.name ?? employee.externalId}
                    <span className="text-cv-ink-subtle">
                      {" "}
                      &middot; {employee.externalId}
                      {employee.slotLabel ? ` · ${employee.slotLabel}` : ""}
                    </span>
                  </span>
                  <span className="cv-num text-right text-cv-ink-muted">
                    {employee.amount > 0 ? formatMoney(employee.amount, currency) : "—"}
                  </span>
                </li>
              ))}
              {group.employees > group.worst.length && (
                <li className="text-xs leading-4 text-cv-ink-subtle">
                  and {group.employees - group.worst.length} more.
                </li>
              )}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}
