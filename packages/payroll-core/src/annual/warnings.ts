import type { ExpectedSlot } from "./types";

/**
 * Structured warnings (step 19, finding U2).
 *
 * Warnings used to be prefixed strings ("MISSING_PERIODS: Jun 2026") that the UI
 * re-split on ": " to render. That lost the code on screen — users saw a bare
 * "Jun 2026" with no title — and made every warning a `role="alert"`, so screen
 * readers interrupted once per line. Carrying the parts separately means the UI
 * never parses a warning string again.
 */

export type WarningCode =
  | "NO_DATA"
  | "MISSING_PERIODS"
  | "LOW_HISTORY"
  | "DUPLICATES_IGNORED"
  | "MIXED_CADENCE"
  | "MIXED_CURRENCY"
  | "RECONCILIATION_GAP"
  | "MIXED_SIGN"
  | "UNCATEGORISED"
  | "AMBIGUOUS_COMPONENT"
  | "FORECAST_HOLDS_HEADCOUNT"
  | "ONE_OFFS_MATERIAL"
  | "EXTRA_PAY_PERIOD";

export type WarningSeverity = "info" | "warning" | "critical";

/** What the UI should offer to do about it. */
export type WarningAction =
  | { type: "none" }
  | { type: "upload_period"; labels: string[] }
  | { type: "open_categoriser"; keys: string[] }
  /** Step 12a: the scenario view already prices a hiring plan. */
  | { type: "open_scenario" };

export interface AnnualWarning {
  code: WarningCode;
  severity: WarningSeverity;
  /** Short headline, already human-readable. */
  title: string;
  /** One sentence of explanation. */
  detail: string;
  /** The specific things involved — period labels, component keys. */
  items: string[];
  action: WarningAction;
}

/**
 * **A year with 27 fortnights, or 53 weeks** (review PR 10 item 3).
 *
 * A bi-weekly payroll pays 26 times in most years and 27 in some: 26 × 14 is
 * 364 days, so the calendar gains a period roughly every eleven years, and
 * sooner where a company's grid drifts. A 53rd weekly run is the same arithmetic
 * at half the step.
 *
 * It said nothing. The engine built 27 slots, the forecast projected 27 of them,
 * and `forecastVsLastYearPct` divided that by a 26-period year — so a payroll
 * rising 4.12% per period printed **+7.89% "vs last full year"** with nothing
 * on the screen to say that four percent of it is a date in the calendar rather
 * than anything a payroll manager did.
 *
 * The year-on-year bridge is already safe: `computeYoY` aligns by slot index,
 * so it compares the 26 slots both years hold and `bridgeAggregates` raises
 * the rest on its `calendar` line rather than reading it as a pay rise. This
 * warning is for the two figures that are **not** like-for-like by
 * construction — the full-year forecast and its comparison with last year —
 * and for the budget, which is one amount phased over however many runs the
 * calendar turns out to hold.
 */
export function extraPayPeriod(opts: {
  slots: number;
  usual: number;
  cadence: "weekly" | "bi_weekly";
  /** The extra slot's own label, so the warning names a date. */
  extraLabels: string[];
}): AnnualWarning {
  const runs = opts.cadence === "weekly" ? "weekly pay runs" : "fortnightly pay runs";
  const extra = opts.slots - opts.usual;
  return {
    code: "EXTRA_PAY_PERIOD",
    severity: "warning",
    title: `This year has ${opts.slots} ${runs}, not ${opts.usual}`,
    detail:
      `${opts.usual} × ${opts.cadence === "weekly" ? 7 : 14} days is ${
        opts.usual * (opts.cadence === "weekly" ? 7 : 14)
      } — a day or two short of a year — so the calendar gains a run every few ` +
      `years. The full-year forecast covers all ${opts.slots}, and comparing it ` +
      `with a ${opts.usual}-run year counts the extra one as growth. The ` +
      `year-on-year panel is unaffected: it compares the ${opts.usual} runs both ` +
      `years hold and shows the rest as a calendar line. Check that the budget ` +
      `was set for ${opts.slots} runs.`,
    items: opts.extraLabels,
    action: { type: "none" },
  };
}

export function noData(): AnnualWarning {
  return {
    code: "NO_DATA",
    severity: "info",
    title: "No payroll uploaded",
    detail: "No ready payroll periods were found for this year and cadence.",
    items: [],
    action: { type: "none" },
  };
}

export function missingPeriods(slots: readonly ExpectedSlot[]): AnnualWarning {
  const labels = slots.map((s) => s.label);
  return {
    code: "MISSING_PERIODS",
    severity: "warning",
    title: labels.length === 1 ? "1 period not uploaded" : `${labels.length} periods not uploaded`,
    detail:
      "These periods fall before the latest upload, so the year has gaps. Totals below estimate them.",
    items: labels,
    action: { type: "upload_period", labels },
  };
}

export function lowHistory(count: number): AnnualWarning {
  return {
    code: "LOW_HISTORY",
    severity: "info",
    title: "Not much history yet",
    detail: `The forecast is based on ${count} ${count === 1 ? "period" : "periods"}, so it will move a lot as more payroll is uploaded.`,
    items: [],
    action: { type: "none" },
  };
}

export function duplicatesIgnored(count: number): AnnualWarning {
  return {
    code: "DUPLICATES_IGNORED",
    severity: "info",
    title: count === 1 ? "1 superseded upload ignored" : `${count} superseded uploads ignored`,
    detail: "A period was uploaded more than once; only the most recent upload is counted.",
    items: [],
    action: { type: "none" },
  };
}

export function mixedCadence(cadences: readonly string[]): AnnualWarning {
  return {
    code: "MIXED_CADENCE",
    severity: "warning",
    title: "More than one pay cadence",
    detail: "This year contains more than one pay cadence. Only the selected one is shown.",
    items: [...cadences],
    action: { type: "none" },
  };
}

export function mixedCurrency(currencies: readonly string[]): AnnualWarning {
  return {
    code: "MIXED_CURRENCY",
    severity: "warning",
    title: "More than one currency",
    detail:
      "This year contains more than one currency. Only the selected one is shown; totals are not converted.",
    items: [...currencies],
    action: { type: "none" },
  };
}

/** Raised for either balancing line: unreconciled deductions, or an earnings gap. */
export function reconciliationGap(
  line: "unreconciled_deductions" | "other_earnings_balance",
  amount: number,
  pctOfGross: number | null,
): AnnualWarning {
  const isEarnings = line === "other_earnings_balance";
  return {
    code: "RECONCILIATION_GAP",
    severity: "warning",
    title: isEarnings ? "Earnings do not add up to gross" : "Deductions do not add up to net",
    detail: isEarnings
      ? "Mapped earnings components are less than gross pay, so the difference is carried as an earnings balance."
      : "Gross minus net is larger than the mapped employee deductions, so the difference is carried as an unreconciled balance.",
    items: [
      pctOfGross !== null
        ? `${amount.toFixed(2)} (${pctOfGross.toFixed(1)}% of gross)`
        : amount.toFixed(2),
    ],
    action: { type: "open_categoriser", keys: [] },
  };
}

export function mixedSign(keys: readonly string[]): AnnualWarning {
  return {
    code: "MIXED_SIGN",
    severity: "warning",
    title:
      keys.length === 1
        ? "1 component has mixed signs"
        : `${keys.length} components have mixed signs`,
    detail:
      "These deduction or employer-cost components appear both positive and negative in the same year, so their totals may be wrong.",
    items: [...keys],
    action: { type: "open_categoriser", keys: [...keys] },
  };
}

/**
 * A column the vocabulary declined to place, asked as a question (step 11).
 *
 * Separate from `uncategorised`, and a higher severity than it, because the
 * two mean different things to the person reading them. Uncategorised is
 * "nothing matched, tell us what this is". This is "we can see two readings
 * and they land in different reports, so we will not pick one for you" — and
 * unlike an unmatched column, the money here looks perfectly reconciled while
 * being absent from the report it belongs in.
 */
export function ambiguousComponents(
  entries: readonly { key: string; question: string }[],
): AnnualWarning {
  const keys = entries.map((e) => e.key);
  return {
    code: "AMBIGUOUS_COMPONENT",
    severity: "warning",
    title:
      entries.length === 1
        ? "1 component needs your decision"
        : `${entries.length} components need your decision`,
    detail:
      "These column names mean different things on different payroll systems, so Clarivo " +
      "will not choose for you. Until you do, their amounts are left out of the breakdowns " +
      "and show in the unreconciled balance.",
    // The question, per column, so the choice can be made from the warning
    // itself rather than guessed at in the categoriser.
    items: entries.map((e) => `${e.key} — ${e.question}`),
    action: { type: "open_categoriser", keys },
  };
}

export function uncategorised(keys: readonly string[]): AnnualWarning {
  return {
    code: "UNCATEGORISED",
    severity: "warning",
    title:
      keys.length === 1
        ? "1 component not categorised"
        : `${keys.length} components not categorised`,
    detail:
      "These components are not in any category, so they are missing from the breakdowns below.",
    items: [...keys],
    action: { type: "open_categoriser", keys: [...keys] },
  };
}

/**
 * Review PR 8.1: the forecast is holding money back, and enough of it to
 * change what the year looks like.
 *
 * `splitRunRate` keeps a one-off in the period it was paid and does not
 * repeat it, which is right — but the only disclosure was one sentence in
 * `assumptions`, which reads as a method note rather than a figure. US 2026
 * excluded 184,697.82, 5.9% of gross, and nothing on the page said so.
 *
 * The threshold is 2% of year-to-date gross, and it is deliberately on the
 * **share** rather than the amount: 80,090.00 is a bonus worth naming on a
 * 3.1m payroll and a rounding error on a 300m one, and payroll-core has no
 * currency to print an amount with in any case. The amounts travel in
 * `oneOffsExcluded` for the UI to format; `items` names the component keys,
 * because "a one-off was excluded" is not actionable and "Annual Bonus and
 * Retro Pay were excluded" is.
 *
 * Keys, not categories. Before 8.1 the split ran per category, so the one
 * thing this warning could have named was "bonus and commission" — which
 * was the defect, not the disclosure: the commission was not a one-off.
 */
export function oneOffsMaterial(share: number, keys: readonly string[]): AnnualWarning {
  return {
    code: "ONE_OFFS_MATERIAL",
    severity: "info",
    title: `One-offs are ${share.toFixed(1)}% of pay so far, and are not forecast forward`,
    detail:
      `These payments are counted in the period they were paid and are not ` +
      `projected into the remaining periods, so the forecast is lower than a ` +
      `simple average of the year to date would be. Check that none of them ` +
      `is in fact a regular payment.`,
    items: [...keys],
    action: { type: "none" },
  };
}

/**
 * Step 12a: the forecast holds the latest roster, and the roster has been
 * moving.
 *
 * The error itself is not fixable here, and that was measured rather than
 * assumed: holding the latest headcount is an algebraic identity with the level
 * the engine already carries (max difference 0.00 across 4 recurring categories
 * × 11 cuts), and extrapolating the roster instead swaps the error's sign —
 * base at the March cut of `samples/2025` goes from −6.66% to +4.60% and mean
 * absolute error gets worse on three of the four recurring categories. 70.9% of
 * that March error is head-months not yet hired, which no run rate can see and
 * no rule can guess without a hiring plan Clarivo does not have.
 *
 * So this warning does not fix a figure and must not move one. It says what the
 * projection assumed, with the roster movement that makes the assumption worth
 * knowing about, and points at the scenario view — which exists to price
 * exactly the hiring plan the forecast cannot invent.
 *
 * The figures carried are facts about the uploaded periods, not an estimate of
 * the forecast's error: at the March cut the roster moved 132 → 141 over three
 * periods, and the year in fact closed at 151, so any single number presented
 * as "how wrong this is" would be one Clarivo cannot know.
 */
export function forecastHoldsHeadcount(movement: {
  first: number;
  last: number;
  periods: number;
  remainingSlots: number;
}): AnnualWarning {
  const net = movement.last - movement.first;
  const pct = movement.first > 0 ? (net / movement.first) * 100 : 0;
  const direction = net > 0 ? "grown" : "shrunk";
  const sign = net > 0 ? "+" : "";

  return {
    code: "FORECAST_HOLDS_HEADCOUNT",
    severity: "warning",
    title: `Forecast holds ${movement.last} employees for the rest of the year`,
    detail:
      `Your headcount has ${direction} over the periods uploaded, and the forecast ` +
      `projects the latest period's level unchanged across the ` +
      `${movement.remainingSlots} remaining ${movement.remainingSlots === 1 ? "period" : "periods"} — ` +
      `it assumes no joiners and no leavers. Price your own hiring plan in the scenario view.`,
    items: [
      `${movement.first} → ${movement.last} over ${movement.periods} ` +
        `${movement.periods === 1 ? "period" : "periods"} (${sign}${net}, ${sign}${pct.toFixed(1)}%)`,
    ],
    action: { type: "open_scenario" },
  };
}
