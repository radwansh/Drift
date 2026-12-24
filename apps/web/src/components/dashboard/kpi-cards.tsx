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
 * The six Dashboard KPIs.
 *
 * **The pay run's cost leads** (review PR 9.2), and that is a change of
 * subject rather than of wording. The headline was net variance — what left
 * the bank — and the employer's own cost was nowhere on the one screen built
 * to approve a pay run. Australian February to March 2027 reported a net rise
 * of 64,436.21 against a cost rise of **106,347.21**; the difference is a
 * 72,000.00 bonus's PAYG and super, which net cannot show and gross only
 * half shows.
 *
 * It leads with the **level** and not the movement, unlike every card below
 * it: "609,087.87, +21.2%" is what a pay run costs and how that has moved,
 * and a card reading "+106,347.21" never says what it is 106,347.21 of. Net
 * and gross keep their movements, in the caption.
 *
 * The order is the review's: what it costs, then who moved, then who joined
 * and left, then the two individuals. PR 9.1's waterfall sits between the
 * first card and the rest, and 9.3's exposure tile after it.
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
  const gross = summary.totalGross;
  const net = summary.totalNet;
  const cost = summary.totalEmploymentCost;
  const affected = summary.employeesAffected;

  return (
    <section className={grid} aria-label="Key figures">
      <KpiCard
        label="Pay run cost"
        value={formatCurrency(cost.current, currency)}
        variance={{
          value: cost.absolute,
          percent: cost.percentage,
          // The formatter is passed in, never reimplemented: a card that
          // formats its own money is how "USD 1,234.56" and "$1,234.56" end
          // up in one row.
          format: (absolute) => formatCurrency(absolute, currency),
        }}
        /*
          **The card stops claiming to be gross when there is no gross.**

          With the register's total columns unmapped this read "Gross plus
          employer costs · net 0.00 · gross 0.00" over the employer
          superannuation alone — AUD 1,124,666.80 against a real gross of
          11,312,550.04. The two zeroes in the caption were the only clue, and
          they read as "nothing moved" rather than "nothing was loaded".

          Naming the cause beats hiding the card: the figure is still the
          employer cost, which is a true thing about the payroll, and an admin
          who can see what is missing can go and map it.
        */
        caption={
          summary.grossNetUnmapped
            ? `Employer costs only${vs}. No column is mapped as gross or net pay, so gross and net read zero everywhere. Map them on the period and re-upload.`
            : `Gross plus employer costs${vs} · net ${signedMoney(
                net.absolute,
                currency,
              )} · gross ${signedMoney(gross.absolute, currency)}`
        }
      />
      {/*
        **"Affected" is the people whose pay moved** (review PR 14.4).

        The card led with `affected.total`, which is everybody compared — the
        Australian Dec → Jan comparison has 48 people in it and 18 of them
        unchanged, so a card headed "Employees affected" read 48. Nothing was
        wrong with the arithmetic and the word was wrong, which is worse: a
        reader takes 48 as the number of people to look at.

        The headline is increased + decreased, and the compared population is
        the caption. Both facts stay on the card, in the order a reader needs
        them — the figure that prompts work first, the denominator second.

        Computed here rather than added to `AggregatedSummary`: it is the sum of
        two fields already on it, and a third stored field that must always
        equal their sum is a field that can disagree with them.
      */}
      <KpiCard
        label="Employees affected"
        value={(affected.increased + affected.decreased).toLocaleString("en-US")}
        caption={`${affected.increased} increased · ${affected.decreased} decreased · of ${affected.total.toLocaleString(
          "en-US",
        )} compared, ${affected.unchanged} unchanged`}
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
