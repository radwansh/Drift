import { countWorkingDays } from "../part-period";
import { roundMoney } from "./math";
import { MONTH_NAMES } from "./periods";
import type { Money, PeriodKind } from "./types";
import { daysInMonth } from "./dates";

/**
 * **A calendar month of a payroll that does not run in months** (review PR 10
 * item 1).
 *
 * Nothing in the product produced a calendar-month figure. Every total was
 * "the periods whose end date falls in this month", which for a fortnightly
 * payroll is three periods in some months and two in others: the US year reads
 * 388,535.10 for May 2026 against 260,786.19 for April — a 49% jump that is
 * entirely the calendar. A reader comparing those two months is reading the
 * number of pay days, not the cost of the business.
 *
 * Three questions, and they have three different right answers:
 *
 *  - **What did May cost?** The work done in May, wherever it was paid. That is
 *    the accrual basis, and it is what a monthly management account wants.
 *  - **What left the bank in May?** The periods paid in May. That is the cash
 *    basis, and it is what a cash-flow forecast and a bank reconciliation want.
 *  - **What is owed but unpaid at 31 May?** The part of the in-flight period
 *    that has been worked and not yet paid — the month-end accrual, which is
 *    the journal an accountant posts. It falls out of the accrual basis rather
 *    than being a third calculation: it is the accrual that belongs to periods
 *    whose pay has not happened by the month end.
 *
 * ## Weekdays, not calendar days
 *
 * A period's cost is split across the months it touches in proportion to its
 * **weekdays** in each. Calendar days would be simpler and wrong: a fortnight
 * always has 14 calendar days but its halves do not always hold the same number
 * of working days, and the month boundary lands on a weekend as often as not.
 * 2026-04-19 to 2026-05-02 has ten weekdays and exactly one of them (Friday 1
 * May) is in May, so a tenth of that period is May's cost — where calendar days
 * would say two fourteenths.
 *
 * Weekdays, not *working* days: `countWorkingDays` can take a holiday list and
 * this does not pass one. A public holiday inside a payroll period is still
 * paid, so excluding it would move cost out of the month it was incurred in,
 * and the holiday calendars differ by state in both countries this product
 * serves. Monday to Friday is the approximation that is defensible without
 * knowing where somebody works.
 *
 * ## What this is not
 *
 * It does not re-aggregate the register. It takes the period rows the engine
 * has already produced — actual, estimated, forecast and missing alike — and
 * redistributes their money across months. So a month inherits the evidence
 * behind the periods that fed it, which is why `kind` is reported per month,
 * and a month fed by an estimated period is marked rather than presented as
 * fact.
 */

export type MonthlyBasis = "accrual" | "cash";

export interface MonthlyPeriodInput {
  /** The dated label, for naming the contributors of a month. */
  label: string;
  start: string;
  end: string;
  /**
   * The date the money left the bank, when a pay-date column is mapped.
   *
   * `null` is the common case — `payroll_periods.pay_date` is nullable and most
   * uploads carry no such column — and the cash basis then falls back to the
   * period end, which is what the review asked for. It is a fallback and it is
   * reported as one (`payDatesKnown`), because "paid on the last day of the
   * period" is false for every payroll that pays in arrears.
   */
  payDate?: string | null;
  kind: PeriodKind;
  gross: Money;
  net: Money;
  employerCosts: Money;
  totalEmploymentCost: Money;
}

export interface MonthlyContribution {
  /** The period's dated label. */
  label: string;
  /** Weekdays of the period that fall inside this month. */
  weekdays: number;
  /** Weekdays in the whole period. */
  periodWeekdays: number;
  /** `weekdays / periodWeekdays`. Always 1 on the cash basis. */
  share: number;
  /**
   * The period's pay had not happened by this month's end, so its share of the
   * month is accrued rather than paid. Always false on the cash basis, where a
   * period lands in the month it was paid in by construction.
   */
  accrued: boolean;
}

export interface MonthlyRow {
  /** `2026-05`, sortable. */
  month: string;
  /** `May 2026`. */
  label: string;
  /**
   * **The weakest evidence behind the month**, not the commonest.
   *
   * `missing` beats `estimated` beats `forecast` beats `actual`: a month fed by
   * one real period and one nobody uploaded is understated by the hole, and
   * saying `actual` because most of it is real is how an incomplete figure gets
   * quoted as a fact.
   */
  kind: PeriodKind;
  gross: Money;
  net: Money;
  employerCosts: Money;
  totalEmploymentCost: Money;
  /** The part of `gross` in periods paid on or before the month end. */
  grossPaid: Money;
  /**
   * The part of `gross` in periods not yet paid at the month end — the
   * **month-end accrual**, and the figure an accountant posts as a journal.
   */
  grossAccrued: Money;
  /** Weekdays in the month, Monday to Friday. */
  weekdays: number;
  /**
   * Weekdays of the month that no period in the range covers.
   *
   * Non-zero at the two ends of a year: the fortnight straddling 31 December
   * ends in the next year, so by the year's own rows December is short of the
   * days after the last period end. A month with uncovered weekdays is
   * understated, and by how much is a question only the next year's upload can
   * answer — so it is reported rather than filled in.
   */
  uncoveredWeekdays: number;
  contributions: MonthlyContribution[];
}

export interface MonthlyView {
  basis: MonthlyBasis;
  /**
   * At least one period carried a pay date. False means the cash basis is the
   * period end in disguise, and the UI says so rather than labelling a column
   * "paid in May" when nothing knows when May was paid.
   */
  payDatesKnown: boolean;
  months: MonthlyRow[];
  /** `2026-05` for every month whose figure is short of its own weekdays. */
  partialMonths: string[];
}

const KIND_RANK: Record<PeriodKind, number> = {
  missing: 3,
  estimated: 2,
  forecast: 1,
  actual: 0,
};

function monthKeysBetween(start: string, end: string): string[] {
  const keys: string[] = [];
  let year = Number(start.slice(0, 4));
  let month = Number(start.slice(5, 7));
  const lastYear = Number(end.slice(0, 4));
  const lastMonth = Number(end.slice(5, 7));
  // A loop over the month numbers rather than a day cursor: a period can span
  // at most two months today, but a range given to this function is a whole
  // year and stepping a day at a time over it to collect twelve keys is work
  // nobody needs.
  while (year < lastYear || (year === lastYear && month <= lastMonth)) {
    keys.push(`${year}-${month < 10 ? `0${month}` : month}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return keys;
}

function monthBounds(key: string): { start: string; end: string } {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  const dd = daysInMonth(year, month);
  return { start: `${key}-01`, end: `${key}-${dd < 10 ? `0${dd}` : dd}` };
}

function monthLabel(key: string): string {
  const month = Number(key.slice(5, 7));
  return `${MONTH_NAMES[month - 1] ?? key.slice(5, 7)} ${key.slice(0, 4)}`;
}

/** The later of two ISO dates; they sort lexicographically. */
function maxIso(a: string, b: string): string {
  return a > b ? a : b;
}

function minIso(a: string, b: string): string {
  return a < b ? a : b;
}

interface Bucket {
  gross: number;
  net: number;
  employerCosts: number;
  totalEmploymentCost: number;
  grossPaid: number;
  grossAccrued: number;
  covered: number;
  kind: PeriodKind;
  contributions: MonthlyContribution[];
}

/**
 * The periods of a year as calendar months, on one basis.
 *
 * Returns a row for every month the periods touch, in order, including months
 * with nothing in them — a month of a part-uploaded year reads zero with its
 * weekdays uncovered, which is a different statement from a month that is
 * absent from the list.
 */
export interface MonthlyOptions {
  basis?: MonthlyBasis;
  /**
   * The currency's minor units, so a month is rounded to the same quantum as
   * every other figure on the screen. Two decimals by default; passing the
   * company's own matters on JPY and KWD, where a cent is either invented or
   * dropped.
   */
  decimals?: number;
}

export function computeMonthlyView(
  periods: readonly MonthlyPeriodInput[],
  opts: MonthlyOptions = {},
): MonthlyView {
  const basis: MonthlyBasis = opts.basis ?? "accrual";
  const round = (value: number) => roundMoney(value, opts.decimals ?? 2);
  const payDatesKnown = periods.some((p) => typeof p.payDate === "string" && p.payDate.length > 0);
  if (periods.length === 0) {
    return { basis, payDatesKnown, months: [], partialMonths: [] };
  }

  // The span the months cover is the periods' own span, so a part-uploaded year
  // produces the months it has rather than twelve rows of mostly nothing.
  let first = periods[0]!.start;
  let last = periods[0]!.end;
  for (const p of periods) {
    first = minIso(first, p.start);
    last = maxIso(last, p.end);
    if (basis === "cash") {
      const cash = p.payDate ?? p.end;
      first = minIso(first, cash);
      last = maxIso(last, cash);
    }
  }

  const buckets = new Map<string, Bucket>();
  for (const key of monthKeysBetween(first, last)) {
    buckets.set(key, {
      gross: 0,
      net: 0,
      employerCosts: 0,
      totalEmploymentCost: 0,
      grossPaid: 0,
      grossAccrued: 0,
      covered: 0,
      kind: "actual",
      contributions: [],
    });
  }

  const add = (
    key: string,
    p: MonthlyPeriodInput,
    share: number,
    contribution: MonthlyContribution,
  ) => {
    const bucket = buckets.get(key);
    if (!bucket) return;
    bucket.gross += p.gross * share;
    bucket.net += p.net * share;
    bucket.employerCosts += p.employerCosts * share;
    bucket.totalEmploymentCost += p.totalEmploymentCost * share;
    if (contribution.accrued) bucket.grossAccrued += p.gross * share;
    else bucket.grossPaid += p.gross * share;
    bucket.covered += contribution.weekdays;
    if (KIND_RANK[p.kind] > KIND_RANK[bucket.kind]) bucket.kind = p.kind;
    bucket.contributions.push(contribution);
  };

  for (const p of periods) {
    if (basis === "cash") {
      // The whole period lands in one month: the one its money moved in.
      const cash = p.payDate ?? p.end;
      const weekdays = countWorkingDays(p.start, p.end);
      add(cash.slice(0, 7), p, 1, {
        label: p.label,
        weekdays,
        periodWeekdays: weekdays,
        share: 1,
        accrued: false,
      });
      continue;
    }

    const periodWeekdays = countWorkingDays(p.start, p.end);
    // A period with no weekdays in it at all — a one-day adjustment run landing
    // on a Sunday — would divide by zero. Its money belongs to the month its
    // end date falls in, whole: there is no working time to apportion.
    if (periodWeekdays === 0) {
      add(p.end.slice(0, 7), p, 1, {
        label: p.label,
        weekdays: 0,
        periodWeekdays: 0,
        share: 1,
        accrued: false,
      });
      continue;
    }

    for (const key of monthKeysBetween(p.start, p.end)) {
      const month = monthBounds(key);
      const weekdays = countWorkingDays(maxIso(p.start, month.start), minIso(p.end, month.end));
      if (weekdays === 0) continue;
      // Paid by the month end, or still in flight? The pay date decides it
      // where one is mapped, and the period end where none is — the same
      // fallback the cash basis uses, so the two bases cannot disagree about
      // when a period was paid.
      const paidOn = p.payDate ?? p.end;
      add(key, p, weekdays / periodWeekdays, {
        label: p.label,
        weekdays,
        periodWeekdays,
        share: weekdays / periodWeekdays,
        accrued: paidOn > month.end,
      });
    }
  }

  const months: MonthlyRow[] = [];
  const partialMonths: string[] = [];
  for (const [key, bucket] of buckets) {
    const bounds = monthBounds(key);
    const weekdays = countWorkingDays(bounds.start, bounds.end);
    // On the cash basis a month's weekdays are not what its periods cover —
    // a period paid in May can be April's work — so "uncovered" is an accrual
    // question and is reported as zero rather than as a meaningless shortfall.
    const uncoveredWeekdays = basis === "cash" ? 0 : Math.max(0, weekdays - bucket.covered);
    if (uncoveredWeekdays > 0) partialMonths.push(key);
    months.push({
      month: key,
      label: monthLabel(key),
      kind: bucket.kind,
      gross: round(bucket.gross),
      net: round(bucket.net),
      employerCosts: round(bucket.employerCosts),
      totalEmploymentCost: round(bucket.totalEmploymentCost),
      grossPaid: round(bucket.grossPaid),
      grossAccrued: round(bucket.grossAccrued),
      weekdays,
      uncoveredWeekdays,
      contributions: bucket.contributions,
    });
  }

  return { basis, payDatesKnown, months, partialMonths };
}

/**
 * The month-end accrual at a given date: the worked-and-unpaid part of the
 * period in flight.
 *
 * Reads the same apportionment as `computeMonthlyView`, so the two cannot give
 * different answers for the same month end. Returns `null` when no period
 * straddles the date — on a payroll whose period ends on the month end there is
 * nothing accrued, which is a figure of zero and not an absence, so the caller
 * gets a row with zeroes in it; `null` means the date is outside the range the
 * periods cover at all.
 */
export function monthEndAccrual(
  periods: readonly MonthlyPeriodInput[],
  asAt: string,
  decimals = 2,
): { gross: Money; net: Money; employerCosts: Money; weekdays: number; label: string } | null {
  const round = (value: number) => roundMoney(value, decimals);
  const month = asAt.slice(0, 7);
  const view = computeMonthlyView(periods, { basis: "accrual", decimals });
  const row = view.months.find((m) => m.month === month);
  if (!row) return null;

  let gross = 0;
  let net = 0;
  let employerCosts = 0;
  let weekdays = 0;
  let label = row.label;
  for (const p of periods) {
    const paidOn = p.payDate ?? p.end;
    if (paidOn <= asAt) continue;
    const periodWeekdays = countWorkingDays(p.start, p.end);
    if (periodWeekdays === 0) continue;
    const inside = countWorkingDays(maxIso(p.start, `${month}-01`), minIso(p.end, asAt));
    if (inside === 0) continue;
    const share = inside / periodWeekdays;
    gross += p.gross * share;
    net += p.net * share;
    employerCosts += p.employerCosts * share;
    weekdays += inside;
    label = p.label;
  }
  return {
    gross: round(gross),
    net: round(net),
    employerCosts: round(employerCosts),
    weekdays,
    label,
  };
}
