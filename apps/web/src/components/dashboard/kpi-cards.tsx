"use client";

import type { AggregatedSummary } from "@saas/payroll-core";
import { KpiCard } from "@/components/dashboard/kpi-card";
import { formatCurrency } from "@/lib/utils";

interface KpiCardsProps {
  summary: AggregatedSummary | null;
  /** The company currency (step 8b). */
  currency: string;
  /** The period compared against, e.g. "June 2026", for the captions. */
  previousLabel?: string;
}

const MINUS = "−";

/** "+USD 10,345.00" / "−USD 120.00": the sign leads, the formatter stays the app's one. */
function signedMoney(amount: number, currency: string): string {
  if (amount === 0) return formatCurrency(0, currency);
  return `${amount > 0 ? "+" : MINUS}${formatCurrency(Math.abs(amount), currency)}`;
}

/**
 * The six Dashboard KPIs, in the canvas's order and words.
 *
 * Net variance leads: `totalPayrollVariance` is net — what actually left the bank — and
 * the card says so. Gross sits in its caption for anyone costing the payroll.
 */
export function KpiCards({ summary, currency, previousLabel }: KpiCardsProps) {
  const grid = "grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3";

  if (!summary) {
    return (
      <section className={grid} aria-label="Key figures" aria-busy="true">
        {Array.from({ length: 6 }).map((_, i) => (
          <KpiCard key={i} label="" loading />
        ))}
      </section>
    );
  }

  const since = previousLabel ? ` since ${previousLabel}` : "";
  const vs = previousLabel ? ` vs ${previousLabel}` : "";
  const variance = summary.totalPayrollVariance;
  const gross = summary.totalGross;
  const affected = summary.employeesAffected;

  return (
    <section className={grid} aria-label="Key figures">
      <KpiCard
        label="Net variance"
        value={signedMoney(variance.absolute, currency)}
        variance={
          variance.percentage !== null
            ? { value: variance.absolute, percent: variance.percentage, percentOnly: true }
            : undefined
        }
        caption={`Net pay${vs} · gross ${signedMoney(gross.absolute, currency)}`}
      />
      <KpiCard
        label="Employees affected"
        value={affected.total.toLocaleString("en-US")}
        caption={`${affected.increased} increased · ${affected.decreased} decreased · ${affected.unchanged} unchanged`}
      />
      <KpiCard
        label="Largest increase"
        value={
          summary.largestIncrease ? signedMoney(summary.largestIncrease.amount, currency) : "None"
        }
        muted={!summary.largestIncrease}
        caption={
          summary.largestIncrease
            ? `${summary.largestIncrease.employeeName} · ${summary.largestIncrease.department ?? "No department"}`
            : `Nobody was paid more than${previousLabel ? ` in ${previousLabel}` : " before"}`
        }
      />
      {/**
       * **Joined and Left count by date, with presence as the caption** (PR
       * 6.4).
       *
       * These led with "appeared in this register" and "absent from this
       * register", which is not the same question. A final pay is the period
       * somebody leaves *in*, so "Departed" could only ever notice the period
       * after — May→June 2027 of the Australian year showed 0 departures with
       * Kieran Doyle's termination dated the 11th on his own row.
       *
       * The presence figures stay, underneath, because they are a real and
       * different fact: somebody can stop being paid without a termination
       * date, and that is worth seeing. Where no date is mapped at all the
       * by-date figure is null and the presence count leads instead — never a
       * confident 0.
       */}
      <KpiCard
        label="Joined"
        value={(summary.joinedByDate ?? summary.newEmployees).toLocaleString("en-US")}
        caption={
          summary.joinedByDate === null
            ? `First appearance${since}`
            : `By hire date${since} · ${summary.newEmployees} newly on the register`
        }
      />
      <KpiCard
        label="Left"
        value={(summary.leftByDate ?? summary.departedEmployees).toLocaleString("en-US")}
        caption={
          summary.leftByDate === null
            ? `No longer paid${since}`
            : `By termination date${since} · ${summary.departedEmployees} no longer paid`
        }
      />
      <KpiCard
        label="Largest decrease"
        value={
          summary.largestDecrease ? signedMoney(summary.largestDecrease.amount, currency) : "None"
        }
        muted={!summary.largestDecrease}
        caption={
          summary.largestDecrease
            ? `${summary.largestDecrease.employeeName} · ${summary.largestDecrease.department ?? "No department"}`
            : `Nobody was paid less than${previousLabel ? ` in ${previousLabel}` : " before"}`
        }
      />
    </section>
  );
}
