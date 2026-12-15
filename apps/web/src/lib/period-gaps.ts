/**
 * **Which slots a company has not uploaded** (review PR 12.5), and the pair
 * adjacency built on the same answer (review PR 7.5).
 *
 * Moved out of `components/payroll-periods/` when `comparisons.run` began
 * calling it: a server router importing from a components folder reads as a
 * mistake, and two copies of "which slots are missing" is the real one — the
 * periods list and the comparison must not disagree about whether 9-22 Aug
 * 2026 was uploaded.
 */
import {
  generateExpectedPeriods,
  assignSlot,
  type ExpectedSlot,
  type PeriodType,
} from "@saas/payroll-core";

/**
 * **The periods a cadence says are missing** (review PR 12.5).
 *
 * The periods list showed what had been uploaded and nothing about what had
 * not, so the one fortnight of the US year nobody uploaded — 9–22 Aug 2026 —
 * was invisible on the screen whose whole job is to say what the company has.
 * The annual dashboard reported it as `missing`; the list a payroll manager
 * actually works from said nothing, and the way to notice was to read the dates
 * of 48 rows and spot the jump from 8 Aug to 5 Sep.
 *
 * A gap is a slot of the company's own calendar, between the first and last
 * period it has uploaded, that no period lands on. Bounded by what exists on
 * purpose: a company whose first upload is August has not "missed"
 * January–July, it simply started in August, and filling a screen with eleven
 * accusations about periods that predate the account is worse than saying
 * nothing.
 *
 * `assignSlot` decides what lands where — never end-date equality, which is the
 * mistake CLAUDE.md records for the five places that did it and so reported a
 * 26th-to-25th payroll as matching nothing.
 */
export interface PeriodGap {
  /** The slot's own dates, which are what the Upload action pre-fills. */
  start: string;
  end: string;
  /** The dated label, the same one the annual view's tooltip carries. */
  label: string;
  /** The counted form — `BW17`, `Jan` — for a narrow column. */
  code: string;
  periodType: string;
}

interface UploadedPeriod {
  periodType: string;
  periodStart: string;
  periodEnd: string;
}

/**
 * Gaps across every cadence present, in date order.
 *
 * Each cadence is considered separately: a company that moved from monthly to
 * bi-weekly has not missed the months after the change, and treating one
 * calendar as authoritative for both would invent a gap per month of the
 * fortnightly half of the year.
 */
export function findPeriodGaps(
  periods: readonly UploadedPeriod[],
  fiscalStartMonth = 1,
): PeriodGap[] {
  if (periods.length === 0) return [];

  const byCadence = new Map<string, UploadedPeriod[]>();
  for (const period of periods) {
    const held = byCadence.get(period.periodType) ?? [];
    held.push(period);
    byCadence.set(period.periodType, held);
  }

  const gaps: PeriodGap[] = [];

  for (const [cadence, uploaded] of byCadence) {
    const ends = uploaded.map((p) => p.periodEnd).sort((a, b) => a.localeCompare(b));
    const first = ends[0]!;
    const last = ends[ends.length - 1]!;

    /**
     * **The company's own grid, not the year's** (review PR 12.5).
     *
     * A weekly or bi-weekly calendar generated with no anchor starts at the
     * fiscal year's first day, so a company paid on a Sunday-to-Saturday
     * fortnight from 11 Jan gets a grid offset by ten days — `assignSlot`
     * then snaps two uploads onto one slot and leaves the slot next to them
     * looking filled. The earliest uploaded start is the anchor, which makes
     * the grid the one the company is actually paid on. Monthly and
     * half-monthly ignore it, as their slots are the calendar's.
     */
    const anchor = uploaded
      .map((p) => p.periodStart)
      .sort((a, b) => a.localeCompare(b))[0]!;

    /**
     * The calendar years the uploads touch. A fiscal year spans two of them, so
     * both are generated and the slots de-duplicated by their dates — which is
     * cheaper and less error-prone than working out which fiscal year each end
     * date belongs to and generating only that.
     */
    const years = new Set<number>();
    for (const end of ends) years.add(Number(end.slice(0, 4)));

    const slots = new Map<string, ExpectedSlot>();
    for (const year of years) {
      for (const slot of generateExpectedPeriods(
        cadence as PeriodType,
        year,
        anchor,
        fiscalStartMonth,
      )) {
        slots.set(`${slot.start}|${slot.end}`, slot);
      }
    }

    /** Which slots the uploads land on, by `assignSlot`'s own rule. */
    const expected = [...slots.values()].sort((a, b) => a.end.localeCompare(b.end));
    const filled = new Set<string>();
    for (const period of uploaded) {
      const slot = assignSlot({ periodEnd: period.periodEnd }, cadence as PeriodType, expected);
      if (slot) filled.add(`${slot.start}|${slot.end}`);
    }

    for (const slot of expected) {
      // Inside the uploaded span only. `>= first` rather than `> first`
      // because a slot the first upload itself lands on is filled anyway.
      if (slot.end < first || slot.end > last) continue;
      if (filled.has(`${slot.start}|${slot.end}`)) continue;
      gaps.push({
        start: slot.start,
        end: slot.end,
        label: slot.label,
        code: slot.code,
        periodType: cadence,
      });
    }
  }

  return gaps.sort((a, b) => a.end.localeCompare(b.end));
}

/**
 * The uploaded periods and the gaps between them, in date order — what the
 * table renders.
 *
 * The list's own query orders by `created_at desc`, which is upload order and
 * not calendar order; a gap row only means anything between the two periods it
 * sits between, so this sorts by date. The page keeps its paging: these are the
 * rows of the page it is showing, so a gap is reported relative to the periods
 * on screen.
 */
export type PeriodListRow<T extends UploadedPeriod> =
  | { kind: "period"; period: T }
  | { kind: "gap"; gap: PeriodGap };

export function withGapRows<T extends UploadedPeriod>(
  periods: readonly T[],
  fiscalStartMonth = 1,
): PeriodListRow<T>[] {
  const rows: PeriodListRow<T>[] = [
    ...periods.map((period) => ({ kind: "period" as const, period })),
    ...findPeriodGaps(periods, fiscalStartMonth).map((gap) => ({ kind: "gap" as const, gap })),
  ];

  return rows.sort((a, b) => {
    const aEnd = a.kind === "period" ? a.period.periodEnd : a.gap.end;
    const bEnd = b.kind === "period" ? b.period.periodEnd : b.gap.end;
    return aEnd.localeCompare(bEnd);
  });
}

/**
 * **What a comparison's two periods are to each other** (review PR 7.5).
 *
 * `comparisons.run` checked that both periods belonged to the company and
 * nothing else: not their order, not whether they are adjacent, not whether
 * they share a cadence. The US comparison from 26 Jul–8 Aug to 23 Aug–5 Sep
 * 2026 spans the one fortnight nobody uploaded and read like any other — a
 * variance covering four weeks presented as a fortnight's movement, with the
 * missing register nowhere on the screen.
 *
 * Computed from `findPeriodGaps` above rather than from a rule of its own, so
 * the comparison and the periods list cannot disagree about whether 9–22 Aug
 * 2026 was uploaded.
 */
export interface PairAdjacency {
  /**
   * **True when "current" does not end after "previous"**, which is a refusal
   * rather than a label: every figure in the comparison is signed, so a
   * reversed pair does not mislabel the variance, it inverts it.
   *
   * Equal end dates count as reversed. Two registers for the same slot are a
   * re-upload or a supplementary run (review PR 12.7), and neither is a
   * period-on-period comparison.
   */
  reversed: boolean;
  /** `false` when the two periods are different cadences. */
  sameCadence: boolean;
  /** The slots strictly between the pair that hold no upload. */
  skipped: PeriodGap[];
}

export function comparisonAdjacency(
  previous: UploadedPeriod,
  current: UploadedPeriod,
  fiscalStartMonth = 1,
): PairAdjacency {
  const reversed = current.periodEnd <= previous.periodEnd;
  const sameCadence = current.periodType === previous.periodType;

  /**
   * Nothing to measure across a reversed or mixed pair.
   *
   * Reversed is refused before the label is ever read. Mixed cadences have no
   * shared calendar to count slots on — `findPeriodGaps` considers each cadence
   * separately for exactly that reason — so reporting "0 skipped" would be a
   * claim rather than a measurement, and the warning says the cadences differ
   * instead.
   */
  if (reversed || !sameCadence) return { reversed, sameCadence, skipped: [] };

  return {
    reversed,
    sameCadence,
    skipped: findPeriodGaps([previous, current], fiscalStartMonth),
  };
}
