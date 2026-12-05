/**
 * **When a contribution is due** (review PR 5.8, `docs/AU_PAYROLL_SPEC.md`
 * section 4.2).
 *
 * The clock starts on the **QE day**: s 17A(1), the day a payment of qualifying
 * earnings is made to or for the employee. Not the end of the pay period, and
 * not the pay run's processing date — which is why 5.8 adds
 * `payroll_periods.pay_date` and why this module takes that date rather than a
 * period.
 *
 * ## What this says, and what it cannot
 *
 * The usual period ends on the **seventh business day after the QE day** (s
 * 6(1)), and the contribution must be **received by the fund** inside it. A
 * business day excludes weekends and a day that is a public holiday **for the
 * whole of a State, the ACT or the Northern Territory** — so a Victoria-wide
 * holiday shortens the window for every employer in Australia, while a local
 * show day does not.
 *
 * Clarivo has no holiday calendar and must not invent one: a wrong holiday
 * either invents a day of slack or takes one away, and both are wrong in a
 * direction somebody would act on. So this counts **Monday to Friday only**,
 * which makes every date it returns the **earliest** the window can close.
 * Every sentence it writes says so. That is a figure with a stated direction of
 * error, which is the same bargain `payday-super.ts` strikes everywhere else:
 * a number from the file, qualified, rather than a confident wrong one.
 *
 * Three things it deliberately does not do:
 *
 *   1. **It never says super was paid late.** A register says what was
 *      calculated, not what reached a fund or when. Section 8's second
 *      forbidden sentence.
 *   2. **It does not count the holiday.** See above.
 *   3. **It does not decide which window applies.** The *extended* usual period
 *      — the 20th business day, s 18C(2) item 1 — covers the first eligible
 *      contribution to a particular fund, which is a new starter, a rehire, or
 *      a fund switch. Clarivo can see a `hire_date` inside the period; it
 *      cannot see a fund, so it cannot see a switch. Both dates are returned
 *      and the caller says which it is showing.
 */

/** Weekday indexes `Date` uses for Saturday and Sunday. */
const SATURDAY = 6;
const SUNDAY = 0;

/** The usual period, s 6(1). */
export const USUAL_PERIOD_BUSINESS_DAYS = 7;

/** The extended usual period, s 6(1), allowed by s 18C(2) item 1. */
export const EXTENDED_PERIOD_BUSINESS_DAYS = 20;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Adds business days to a date, counting Monday to Friday and **no holidays**.
 *
 * UTC throughout: these are calendar dates with no time and no zone, and
 * stepping them through a local-time `Date` is how a date lands a day out for
 * half the year.
 */
export function addBusinessDays(date: string, days: number): string | null {
  if (!ISO_DATE.test(date)) return null;
  const start = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(start.getTime())) return null;
  if (days <= 0) return date;

  let counted = 0;
  const cursor = start;
  while (counted < days) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    if (day !== SATURDAY && day !== SUNDAY) counted += 1;
  }
  return cursor.toISOString().slice(0, 10);
}

export interface SuperDueDate {
  /** The QE day: the day the employee was paid. */
  payDate: string;
  /**
   * The seventh business day after it, counting Monday to Friday. The
   * **earliest** the usual period can close; a whole-of-State public holiday
   * moves it later.
   */
  dueDate: string;
  /**
   * The twentieth business day, for a first eligible contribution to a fund
   * (s 18C(2) item 1): a new starter, a rehire, or a fund switch.
   */
  extendedDueDate: string;
  /** One sentence, carrying the qualification rather than dropping it. */
  message: string;
}

/**
 * The due dates for a pay date, or `null` when there is no pay date to count
 * from — which is the normal case for a period uploaded before 5.8 and must
 * read as "not known" rather than as a date.
 */
export function superDueDate(payDate: string | null | undefined): SuperDueDate | null {
  if (!payDate) return null;
  const dueDate = addBusinessDays(payDate, USUAL_PERIOD_BUSINESS_DAYS);
  const extendedDueDate = addBusinessDays(payDate, EXTENDED_PERIOD_BUSINESS_DAYS);
  if (dueDate === null || extendedDueDate === null) return null;

  return {
    payDate,
    dueDate,
    extendedDueDate,
    message:
      `Counting from the pay date of ${payDate}, the usual period closes on ${dueDate} at the ` +
      "earliest — Clarivo counts Monday to Friday and has no public-holiday calendar, and a " +
      "holiday observed across a whole State or Territory moves the date later. The contribution " +
      "has to be received by the fund by then, not sent.",
  };
}
