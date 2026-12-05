import { classifyComponentWithReason } from "../annual/classify";
import { parseISO } from "../annual/dates";
import { smallestUnit } from "../money";
import { coveredSlots, paidSlots } from "./slots";
import type {
  EmployeeSlotRow,
  EmployeeStatus,
  PresenceResult,
  PresenceSpan,
} from "./types";

/**
 * Presence spans, status, and the three "possibly" labels (step C5).
 *
 * Nothing here resolves anything. Every inference carries the word "possible"
 * or "may", and states what would confirm it, because none of it can be proven
 * from a pay register: proration needs a working-day calendar, an id change
 * needs a stored decision, and both are in the list of data Clarivo does not
 * collect.
 */

/**
 * The classifier rules that mark a one-off earning (retro, severance, payout).
 *
 * `termination-pay` joined them when the Australian vocabulary split the
 * leaving money out of `one-off-earning`: a severance, a notice payment, a
 * leave payout, an unused-leave payout, a redundancy and an ETP all answer
 * `termination-pay` now, and every one of them is the shape of a final
 * settlement. Keying on the rule rather than the category is what makes that a
 * one-line change — `other_earning` alone would also catch a retro, which is
 * not a settlement.
 */
const ONE_OFF_RULES = new Set(["one-off-earning", "paid-leave", "termination-pay"]);

/**
 * A name reduced to something comparable: lower case, no diacritics, no
 * punctuation, tokens sorted so "Haddad Mariam" and "Mariam Haddad" match.
 *
 * Used only to **detect candidates**, never to merge. Merging on name
 * similarity merges two people who share a name and splits one who married.
 */
export function normaliseEmployeeName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(" ");
}

/**
 * Runs of paid slots, split by `not_paid` slots and **never** by `missing` ones.
 *
 * A gap in uploads is not a gap in employment. A `missing` slot is therefore
 * transparent here: it neither extends a span nor breaks one. Conflating the
 * two invents a leaver out of a month somebody forgot to upload, and then
 * reports a rehire when it is finally uploaded.
 */
export function presenceSpans(slots: readonly EmployeeSlotRow[]): PresenceSpan[] {
  const spans: PresenceSpan[] = [];
  let open: PresenceSpan | null = null;

  for (const slot of slots) {
    if (slot.kind === "missing") continue;

    if (slot.kind === "not_paid") {
      open = null;
      continue;
    }

    if (open === null) {
      open = {
        fromIndex: slot.slot.index,
        toIndex: slot.slot.index,
        fromLabel: slot.slot.label,
        toLabel: slot.slot.label,
        paidSlots: 1,
      };
      spans.push(open);
      continue;
    }

    open.toIndex = slot.slot.index;
    open.toLabel = slot.slot.label;
    open.paidSlots += 1;
  }

  return spans;
}

/** Whether a YYYY-MM-DD date falls inside a slot's window, inclusive. */
function withinSlot(date: string | null, slot: EmployeeSlotRow): boolean {
  if (!date) return false;
  return date >= slot.slot.start && date <= slot.slot.end;
}

/**
 * Whether a date falls inside a slot's **real** period window.
 *
 * The runs carry each uploaded period's own start and end; `slot.slot` is the
 * calendar grid point `assignSlot` put it on, and the two are not the same
 * window. A 26th-to-25th payroll's June slot covers 26 May to 25 June, so
 * asking the calendar window whether it contains 12 June answers a different
 * question from the one "the period that contains the termination date" asks.
 *
 * The slot window is the fallback for a slot with no runs, which no paid slot
 * has — `withinSlot` is still what the hire-date tests use, where the slot is
 * the unit being labelled rather than a window being searched.
 */
function periodContains(date: string | null, slot: EmployeeSlotRow): boolean {
  if (!date) return false;
  if (slot.runs.length === 0) return withinSlot(date, slot);
  return slot.runs.some((run) => date >= run.periodStart && date <= run.periodEnd);
}

/**
 * The termination date this range **knows about** (review PR 5.2): the latest
 * one carried by a paid slot in the last presence span, on or before the end
 * of R.
 *
 * **Restricted to the last span** because a register carries the termination
 * date on every row of the spell it ends, so a rehire's first spell would
 * report one for somebody working today. `buildEmployeeFile` passes a single
 * spell, where the restriction is a no-op by construction; the guard is for a
 * direct caller holding a whole range.
 *
 * **Bounded by the end of R** because notice is given before it takes effect:
 * a date after the range is somebody employed throughout it, and calling them
 * a leaver is wrong by however long the notice is.
 */
function terminationDateOf(
  slots: readonly EmployeeSlotRow[],
  spans: readonly PresenceSpan[],
): string | null {
  const span = spans[spans.length - 1];
  if (!span) return null;

  const rangeEnd = slots[slots.length - 1]?.slot.end;
  let latest: string | null = null;

  for (const slot of paidSlots(slots)) {
    if (slot.slot.index < span.fromIndex) continue;
    const date = slot.terminationDate;
    if (date === null) continue;
    if (rangeEnd !== undefined && date > rangeEnd) continue;
    if (latest === null || date > latest) latest = date;
  }

  return latest;
}

/**
 * Status per spec 3.1/3.2, always naming the slot it is derived from.
 *
 * `left` outranks `joined`: somebody who joined in March and left in June is a
 * leaver, and that is the fact a payroll admin is looking for. A single value
 * is what the list column holds, so the order is a decision rather than an
 * accident of the conditions.
 */
function statusOf(
  slots: readonly EmployeeSlotRow[],
  spans: readonly PresenceSpan[],
  idMayBeReused: boolean,
  terminationDate: string | null,
): EmployeeStatus {
  const base = { idMayBeReused, idMayHaveChanged: false, terminationDate };
  const paid = paidSlots(slots);
  const covered = coveredSlots(slots);

  const lastPaid = paid[paid.length - 1];
  const firstPaid = paid[0];
  const lastCovered = covered[covered.length - 1];
  const firstCovered = covered[0];

  if (!lastPaid || !firstPaid) {
    return { kind: "not_paid_in_range", slotLabel: null, slotIndex: null, ...base };
  }

  /**
   * **A termination date outranks presence** (review PR 5.2).
   *
   * Presence can only say "absent from the latest register", which is the
   * period *after* the final pay: US PO-0218 was terminated on 12 June and
   * then paid for 80 hours in the fortnight after it and 72 in the one after
   * that, so the file read `Left BW16` — the last fortnight he was wrongly
   * paid for — and the date that makes those payments wrong appeared nowhere.
   * Both facts are the answer, so the status carries both.
   *
   * Ahead of `rehired` as well, because `terminationDateOf` only ever reads
   * the last span: a date there ends the latest spell whatever came before.
   */
  if (terminationDate !== null) {
    return {
      kind: "left",
      slotLabel: lastPaid.slot.label,
      slotIndex: lastPaid.slot.index,
      ...base,
    };
  }

  if (spans.length >= 2) {
    return {
      kind: "rehired",
      slotLabel: lastPaid.slot.label,
      slotIndex: lastPaid.slot.index,
      ...base,
    };
  }

  // Absent from the latest slot anybody uploaded, so as far as the data goes
  // they stopped being paid.
  if (lastCovered && lastPaid.slot.index < lastCovered.slot.index) {
    return { kind: "left", slotLabel: lastPaid.slot.label, slotIndex: lastPaid.slot.index, ...base };
  }

  if (firstCovered && firstPaid.slot.index > firstCovered.slot.index) {
    return {
      kind: "joined",
      slotLabel: firstPaid.slot.label,
      slotIndex: firstPaid.slot.index,
      ...base,
    };
  }

  return { kind: "active", slotLabel: lastPaid.slot.label, slotIndex: lastPaid.slot.index, ...base };
}

/** The one-off component keys on a slot, itemised rather than totalled. */
function oneOffKeys(slot: EmployeeSlotRow): string[] {
  const keys: string[] = [];
  for (const component of slot.components) {
    if (component.total === 0) continue;
    const reason = classifyComponentWithReason(component.key);
    if (ONE_OFF_RULES.has(reason.rule)) keys.push(component.key);
  }
  return keys;
}

/**
 * Spec 7.6: the final settlement is the period that **contains the termination
 * date**; failing that, the last paid slot when either
 *   (b) a component whose classifier rule is a one-off earning is present, or
 *   (c) the employee does not appear in the next **covered** slot.
 *
 * It is excluded from K5-K8 and from any "largest increase" ranking, because a
 * month carrying severance, notice and a leave payout reads as a 300% pay rise.
 *
 * **(a) is the period with the date in it, not the last one paid** (review PR
 * 5.2). They are the same period whenever the payroll is right, and when they
 * are not, the difference is the whole finding: PO-0218's last paid slot is a
 * fortnight he should not have been paid for at all, so excluding it from the
 * averages hid the overpayment and left his real final pay averaged in with
 * eleven ordinary ones.
 */
function finalSettlementOf(
  slots: readonly EmployeeSlotRow[],
  terminationDate: string | null,
): { index: number | null; keys: string[] } {
  const paid = paidSlots(slots);
  const last = paid[paid.length - 1];
  if (!last) return { index: null, keys: [] };

  const settlement = paid.find((slot) => periodContains(terminationDate, slot));
  if (settlement) {
    return { index: settlement.slot.index, keys: oneOffKeys(settlement) };
  }

  const keys = oneOffKeys(last);

  // The next slot anybody **uploaded**, not the next slot on the calendar:
  // absence from a `missing` slot says nothing, because nobody was uploaded
  // for it at all.
  const nextCovered = coveredSlots(slots).find((s) => s.slot.index > last.slot.index);
  const absentFromNextCovered = nextCovered !== undefined && nextCovered.kind === "not_paid";

  if (keys.length > 0 || absentFromNextCovered) {
    return { index: last.slot.index, keys };
  }

  return { index: null, keys: [] };
}

/**
 * Spec 7.7: the first paid slot is **possibly** prorated when `hire_date` falls
 * inside its window, or when its recurring pay is below the next slot's by more
 * than q with no base-rate change between them.
 *
 * "possibly", never "prorated". Proration cannot be proven without a
 * working-day calendar, which Clarivo does not hold, so the honest ceiling is a
 * label that says what would confirm it.
 */
function possiblyProratedOf(
  slots: readonly EmployeeSlotRow[],
  decimals: number,
): number | null {
  const paid = paidSlots(slots);
  const first = paid[0];
  if (!first) return null;

  if (withinSlot(first.hireDate, first)) return first.slot.index;

  const second = paid[1];
  if (!second) return null;

  const q = smallestUnit(decimals);
  const below = second.recurring - first.recurring > q;
  if (!below) return null;

  // A real base-rate rise between the two explains the difference without
  // proration, and labelling it would turn an increase into a data note.
  const baseChanged = Math.abs(baseTotal(second) - baseTotal(first)) > q;
  return baseChanged ? null : first.slot.index;
}

function baseTotal(slot: EmployeeSlotRow): number {
  let total = 0;
  for (const entry of Object.values(slot.byKey)) {
    if (entry.category === "base_salary") total += entry.total;
  }
  return total;
}

/** Whole months between two dates, floored. */
function monthsBetween(from: string, to: string): number {
  const a = parseISO(from);
  const b = parseISO(to);
  let months =
    (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) months -= 1;
  return months;
}

export function buildPresence(opts: {
  slots: readonly EmployeeSlotRow[];
  decimals: number;
  /**
   * Set by `buildEmployeeFile`, which knows the whole spell list (PR 6.3).
   *
   * The caller passes the **current spell's** slots, so the span count here is
   * 1 by construction and the detection below cannot see the boundary it is
   * looking for. Deciding it from the spells rather than from one spell's rows
   * is also what stops a recycled id reading "Rehired": a different person is
   * not somebody coming back.
   */
  idMayBeReused?: boolean;
}): PresenceResult {
  const { slots, decimals } = opts;
  const paid = paidSlots(slots);
  const spans = presenceSpans(slots);

  // Names newest first, so index 0 is what the header displays and the rest are
  // the change log's and the search's business.
  const names: string[] = [];
  for (let i = paid.length - 1; i >= 0; i--) {
    const name = paid[i]?.name;
    if (name && !names.includes(name)) names.push(name);
  }

  const hireDates: string[] = [];
  for (const slot of paid) {
    if (slot.hireDate && !hireDates.includes(slot.hireDate)) hireDates.push(slot.hireDate);
  }

  /**
   * Spec 7.12: the same id carrying a materially different name after a gap.
   *
   * A recycled staff number is a different person, and merging their year is
   * worse than splitting it. Reported, never resolved — and the comparison is
   * on the normalised name, so a re-transliteration or a marriage is not
   * mistaken for a different person.
   */
  let idMayBeReused = opts.idMayBeReused ?? false;
  if (!idMayBeReused && spans.length >= 2 && names.length >= 2) {
    const first = names[names.length - 1];
    const last = names[0];
    if (first && last && normaliseEmployeeName(first) !== normaliseEmployeeName(last)) {
      idMayBeReused = true;
    }
  }

  // One definition of the date, read by the status and by the settlement, so
  // the two cannot name different periods for the same departure.
  const terminationDate = terminationDateOf(slots, spans);

  const status = statusOf(slots, spans, idMayBeReused, terminationDate);
  const settlement = finalSettlementOf(slots, terminationDate);

  // Tenure only when `hire_date` is mapped, and never across a gap.
  //
  // `hire_date` usually carries the *latest* hire date, overwriting the first
  // spell, so a rehire's tenure computed as "latest period end minus hire
  // date" either ignores the first spell or counts unpaid months as service.
  // Where the dates differ between spells, both become change-log entries
  // rather than one number.
  let tenureMonths: number | null = null;
  let tenureSuppressed: PresenceResult["tenureSuppressed"] = null;
  const hire = hireDates[0];
  const lastPaid = paid[paid.length - 1];
  if (!hire) {
    tenureSuppressed = "not_mapped";
  } else if (spans.length >= 2) {
    tenureSuppressed = "spans_gap";
  } else if (lastPaid) {
    const end = lastPaid.terminationDate ?? lastPaid.slot.end;
    tenureMonths = Math.max(0, monthsBetween(hire, end));
  }

  return {
    spans,
    status,
    finalSettlementIndex: settlement.index,
    finalSettlementKeys: settlement.keys,
    possiblyProratedIndex: possiblyProratedOf(slots, decimals),
    tenureMonths,
    tenureSuppressed,
    hireDates,
    names,
  };
}

/** One employee, as the roster-wide id-change detector needs them. */
export interface RosterEntry {
  externalId: string;
  latestName: string;
  departments: readonly string[];
  /** Slot indexes the id was paid in, so coverage overlap is checkable. */
  paidSlotIndexes: readonly number[];
  /** Recurring pay at the id's own latest clean paid slot. */
  recurring: number;
}

export interface IdChangeCandidate {
  leftId: string;
  joinedId: string;
  normalisedName: string;
  sharedDepartments: string[];
  recurringDifference: number;
}

/**
 * Spec 7.4: candidates for "the same person under a new id", detected and
 * reported, never merged.
 *
 * A payroll provider migration renumbers everyone, so the file splits in two
 * and both halves look like a leaver and a joiner. The shape to look for is
 * the same normalised name, an overlapping department, **disjoint** slot
 * coverage, and recurring pay within q across the join.
 *
 * Bucketed by normalised name first, so this is one pass to build the buckets
 * and then a comparison only within each bucket — not a pairwise pass over the
 * whole roster, which is what makes the naive version the most expensive
 * detection in the feature.
 *
 * Merging would need a stored decision and there is no table for one, so this
 * only ever produces a dismissible note on both files. It is exported and
 * tested but nothing in the v1 query layer calls it: `employeeFile.get` fetches
 * one employee's rows, not the roster.
 */
export function detectIdChangeCandidates(
  roster: readonly RosterEntry[],
  decimals: number,
): IdChangeCandidate[] {
  const q = smallestUnit(decimals);
  const buckets = new Map<string, RosterEntry[]>();

  for (const entry of roster) {
    const key = normaliseEmployeeName(entry.latestName);
    if (!key) continue;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else buckets.set(key, [entry]);
  }

  const candidates: IdChangeCandidate[] = [];

  for (const [normalisedName, bucket] of buckets) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = bucket[i];
        const b = bucket[j];
        if (!a || !b) continue;

        const aSlots = new Set(a.paidSlotIndexes);
        const overlapping = b.paidSlotIndexes.some((index) => aSlots.has(index));
        if (overlapping) continue;

        const shared = a.departments.filter((d) => b.departments.includes(d));
        if (shared.length === 0) continue;

        const difference = Math.abs(a.recurring - b.recurring);
        if (difference > q) continue;

        const aLast = Math.max(...a.paidSlotIndexes);
        const bLast = Math.max(...b.paidSlotIndexes);
        const [left, joined] = aLast < bLast ? [a, b] : [b, a];

        candidates.push({
          leftId: left.externalId,
          joinedId: joined.externalId,
          normalisedName,
          sharedDepartments: shared,
          recurringDifference: difference,
        });
      }
    }
  }

  return candidates;
}
