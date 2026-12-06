import { classifyComponentWithReason } from "./annual/classify";
import { normaliseEmployeeName } from "./employee/presence";
import { detectPaidAfterTermination } from "./termination-pay";
import type { ComparisonLifeEvent, EmployeeRecord, MatchedPair } from "./types";

/**
 * **Life events, said as life events rather than as anomalies** (PR 6.4).
 *
 * Ten of the Australian year's warnings are not errors. Somebody's final month
 * carries unused leave and a payment in lieu of notice, so their net moves by
 * 40% and the comparison flagged it the way it flags a keying mistake; somebody
 * who started on 12 October is paid for nineteen days, so November is up 46.7%
 * and that too arrived as a warning. Both are the payroll working correctly,
 * and a dashboard that cannot tell them from mistake 4 — a rate keyed as 64.50
 * instead of 46.50 — trains its reader to dismiss warnings.
 *
 * **The two events are kept separate from the five statuses.** `status` stays
 * `unchanged | increased | decreased | new | departed`: it is a stored column,
 * the distribution's buckets and what every existing consumer switches on, and
 * folding a sixth and seventh value into it would change the meaning of rows
 * already in the database. A life event is a second, orthogonal fact — an
 * employee can be both "decreased" and "leaving", and the reader needs both.
 */

/**
 * The classifier rule that marks leaving money: a severance, a notice payment,
 * a leave payout, an unused-leave payout, a redundancy, an ETP.
 *
 * Keyed on the rule rather than the category, exactly as
 * `employee/presence.ts` does — `other_earning` alone would also catch a retro
 * payment, which is not a final settlement.
 */
const TERMINATION_RULE = "termination-pay";

/** A period window, as the comparison knows it. */
export interface PeriodWindow {
  start: string;
  end: string;
}

function within(date: string | null | undefined, window: PeriodWindow | undefined): boolean {
  if (!date || !window) return false;
  return date >= window.start && date <= window.end;
}

/** The termination-pay components on a record, itemised rather than totalled. */
export function terminationPayKeys(record: EmployeeRecord | null): { key: string; value: number }[] {
  if (!record) return [];
  const found: { key: string; value: number }[] = [];
  for (const [key, value] of Object.entries(record.components)) {
    if (value === null || value === 0) continue;
    if (classifyComponentWithReason(key).rule === TERMINATION_RULE) found.push({ key, value });
  }
  return found;
}

export interface LifeEventOptions {
  currentPeriod?: PeriodWindow;
  previousPeriod?: PeriodWindow;
}

export interface LifeEventResult {
  lifeEvent: ComparisonLifeEvent | null;
  /** The hire date on the current row, else the previous row's. */
  hireDate: string | null;
  terminationDate: string | null;
  /** The hire date falls inside the current period. */
  joinedInPeriod: boolean;
  /** The termination date falls inside the current period. */
  leftInPeriod: boolean;
  /** Termination-pay components in the current register, for the info note. */
  terminationKeys: { key: string; value: number }[];
  /**
   * Paid after the termination date had already passed: either an overpayment
   * to recover or a termination date entered wrongly, and both need somebody to
   * look. It survives every downgrade below.
   *
   * The severity and the sentence are **not** here — review PR 5.2 splits them
   * by whether the payment includes time worked, in
   * `detectPaidAfterTermination`, which is also what decides this boolean.
   */
  paidAfterTermination: boolean;
}

/**
 * One pair's life event.
 *
 *   **Leaving** — the termination date falls in the current period, or the
 *   current register carries termination pay. "Departed" could never see this:
 *   it means "absent from the current register", so the month somebody is
 *   actually paid off reads as an ordinary decrease and the *next* comparison
 *   calls them departed. May→June 2027 of the Australian year reported 0
 *   departures although Kieran Doyle left on 11 June.
 *
 *   **First full period** — the hire date falls in the *previous* period, so
 *   this is the first whole one. Ella Whitford and Nathan Bose started
 *   part-way through October and November is their first full month.
 *
 *   **Id reused** — both registers have a row, and the name **and** the hire
 *   date both differ. Two facts, not one: a rename alone is a marriage and a
 *   changed hire date alone is a correction, but together they are two people
 *   under one id, and reporting that as an increase or a decrease compares
 *   them.
 */
export function detectLifeEvent(
  pair: Pick<MatchedPair, "current" | "previous">,
  opts: LifeEventOptions = {},
): LifeEventResult {
  const { current, previous } = pair;
  const { currentPeriod, previousPeriod } = opts;

  const hireDate = current?.hireDate ?? previous?.hireDate ?? null;
  const terminationDate = current?.terminationDate ?? previous?.terminationDate ?? null;
  const terminationKeys = terminationPayKeys(current);

  const joinedInPeriod = within(hireDate, currentPeriod);
  const leftInPeriod = within(terminationDate, currentPeriod);

  // One rule, three readers: `termination-pay.ts` owns the window test, and
  // the comparison, the upload check and the Employee File all ask it (review
  // PR 5.2). This stays a boolean because `LifeEventResult` is read by callers
  // that want the fact and not the sentence.
  const paidAfterTermination =
    current !== null &&
    currentPeriod !== undefined &&
    detectPaidAfterTermination(current, currentPeriod) !== null;

  // Both rows present, both facts changed: two people under one id.
  const idReused =
    current !== null &&
    previous !== null &&
    current.hireDate != null &&
    previous.hireDate != null &&
    current.hireDate !== previous.hireDate &&
    normaliseEmployeeName(current.name) !== normaliseEmployeeName(previous.name);

  let lifeEvent: ComparisonLifeEvent | null = null;
  if (idReused) {
    lifeEvent = "id_reused";
  } else if (leftInPeriod || terminationKeys.length > 0) {
    lifeEvent = "leaving";
  } else if (within(hireDate, previousPeriod)) {
    lifeEvent = "first_full_period";
  }

  return {
    lifeEvent,
    hireDate,
    terminationDate,
    joinedInPeriod,
    leftInPeriod,
    terminationKeys,
    paidAfterTermination,
  };
}

/** A money figure for a note, at a fixed two decimals of the register's own. */
function money(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * The sentence that replaces a pay-movement warning on a life event.
 *
 * It **explains the movement** rather than reporting it: "Final pay includes
 * Unused Annual Leave on Termination 4,454.64" is the answer to the question
 * the warning used to raise.
 */
export function lifeEventNote(result: LifeEventResult, previousPeriodLabel?: string): string {
  switch (result.lifeEvent) {
    case "leaving": {
      if (result.terminationKeys.length > 0) {
        const listed = result.terminationKeys
          .map((k) => `${k.key} ${money(k.value)}`)
          .join(", ");
        return `Final pay includes ${listed}.`;
      }
      return result.terminationDate !== null
        ? `Final period: termination date ${result.terminationDate}.`
        : "Final period.";
    }
    case "first_full_period":
      return previousPeriodLabel
        ? `First full period after starting part-way through ${previousPeriodLabel}.`
        : "First full period after starting part-way through the previous one.";
    case "id_reused":
      return "This employee ID carries a different name and hire date from the previous period, so the two periods are different people.";
    default:
      return "";
  }
}
