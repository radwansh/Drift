"use client";

import type { ExposureSummary } from "@saas/payroll-core";
import { Panel, Badge } from "@/components/cv";
import { formatMoney } from "@/components/annual/annual-utils";
import { formatComponentName } from "@/lib/utils";

interface ToCheckPanelProps {
  exposure: ExposureSummary;
  currency: string;
  currentLabel?: string;
}

/** "possible_duplicate_payment" -> "Possible Duplicate Payment", sentence-cased. */
function typeLabel(type: string): string {
  const words = formatComponentName(type).toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * **To check before approval** (review PR 9.3).
 *
 * An anomaly was `{ type, severity, description }` and carried no amount, so
 * nothing on any screen said how much money a finding was about. None of the
 * seven planted Australian mistakes was costed anywhere: the one that matters
 * most — a month's salary paid twice to QH-1004 — appeared as one warning among
 * hundreds reading "Base pay rose 100.0%, from 13173.33 to 26346.66", with the
 * 13,173.33 that left the account stated nowhere.
 *
 * ## What the total is, and what it is not
 *
 * It is the sum of the **open** findings that carry a defensible amount —
 * warning and critical, because an `info` flag has been explained by a life
 * event or a variable-pay pattern and its money is not at stake. It is not a
 * liability and not a figure anybody owes: a payment after a termination date
 * may be a lawful final payout, and overtime paid to an exempt employee is
 * allowed outright. The basis on each flag says what its figure is, which is
 * what makes the total checkable rather than merely large.
 *
 * ## The count beside it is load-bearing
 *
 * Findings the total does not price are **counted**, never valued at zero: a
 * total of 13,173.33 shown beside eleven other findings must not read as
 * "13,173.33 is all of it". Two kinds land there and the distinction is in
 * `FlagExposure.counted` (`payroll-core/src/types.ts`): a flag with no
 * defensible amount, and a flag whose amount measures a movement rather than a
 * claim. An unexplained base-rate change is the second: it carries the size of
 * a step, and a rate keyed wrong for two months and then corrected shows as a
 * step up, a flat month and a step down — none of which is the overpayment.
 */
export function ToCheckPanel({ exposure, currency, currentLabel }: ToCheckPanelProps) {
  const { total, byType, counted, uncounted } = exposure;

  if (counted === 0 && uncounted === 0) {
    return (
      <Panel
        compact
        headingId="to-check-h"
        title="To check before approval"
        description={`Nothing in this comparison crossed a threshold${
          currentLabel ? ` in ${currentLabel}` : ""
        }.`}
      >
        <p className="m-0 text-sm leading-5 text-cv-ink-muted">
          No open finding, so there is no money to check.
        </p>
      </Panel>
    );
  }

  return (
    <Panel
      compact
      headingId="to-check-h"
      title="To check before approval"
      description="What the open findings are about, in money. Not a liability — each line says what its figure is."
      actions={
        <Badge tone={total > 0 ? "signal" : "neutral"}>
          {counted} costed
          {uncounted > 0 ? ` · ${uncounted} not priced` : ""}
        </Badge>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="m-0 cv-num text-2xl font-semibold leading-8 text-cv-ink">
          {formatMoney(total, currency)}
        </p>

        {byType.length > 0 && (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {byType.map((line) => (
              <li
                key={line.type}
                className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 text-sm leading-5"
              >
                <span className="min-w-0 truncate text-cv-ink">
                  {typeLabel(line.type)}
                  <span className="text-cv-ink-subtle">
                    {" "}
                    &middot; {line.count} {line.count === 1 ? "employee" : "employees"}
                  </span>
                </span>
                <span className="cv-num text-right text-cv-ink">
                  {formatMoney(line.amount, currency)}
                </span>
              </li>
            ))}
          </ul>
        )}

        {/*
          The qualification, on the panel rather than only in a tooltip. Every
          figure here is the register's, and three of the rules behind them
          describe payments that are lawful.
        */}
        <p className="m-0 border-t border-cv-line pt-3 text-xs leading-4 text-cv-ink-subtle">
          {uncounted > 0
            ? `${uncounted} more open ${
                uncounted === 1 ? "finding is" : "findings are"
              } not priced here — a reconciliation gap, a recycled ID or an unmapped employer column is not money anybody owes, and an unexplained base-rate change is a movement to look at rather than an amount to recover. `
            : ""}
          Amounts are what the register shows, not a position: a payment after a termination date
          may be a final payout, and overtime paid to an employee marked Exempt is allowed.
        </p>
      </div>
    </Panel>
  );
}
