import { normaliseEmployeeName } from "./presence";

/**
 * **One definition of "employed" and "paid", shared by every screen.**
 *
 * Every `employee_snapshots` row already stores `hire_date` and
 * `termination_date`, and the Employee File *list* reads them. The annual
 * engine, the comparison and the Employee File *header* all decided who joined
 * and left from whether an id appeared in the next upload instead, and that one
 * gap produced most of the HR errors in the review:
 *
 *   - a leaver landed one period **late**, or never — the Australian year read
 *     8.3% turnover against a register holding 10.5%, because June is the last
 *     upload and nothing follows it to be absent from;
 *   - "headcount" meant "rows in the period", so the annual KPI card said 50
 *     for June 2027 while the Employee File list said 49 currently employed;
 *   - a month with no row and no termination date — unpaid workers'
 *     compensation, parental leave — counted as one leaver **plus** one joiner.
 *
 * So the definitions live here once, pure, and the three features call them
 * rather than each deciding again:
 *
 *   **employed at period end** — a row in the period, hired on or before the
 *   period end (or hire date unknown), and no termination date on or before it.
 *   **paid in the period** — gross is not zero.
 *
 * The two differ by exactly the people a final pay covers: somebody terminated
 * mid-period is paid in it and not employed at the end of it. Leading with
 * "employed" and printing "N paid" underneath is what makes the KPI card and
 * the list agree.
 *
 * Nothing here touches a database, a network or a framework, and
 * `noUncheckedIndexedAccess` applies: every index is hoisted before it is read.
 */

/** A register row, in the shape every caller can supply it. */
export interface EmploymentRow {
  employeeExternalId: string;
  /** Used only to tell a rehire from a recycled id. Never to merge. */
  employeeName?: string | null;
  /** YYYY-MM-DD, verbatim. Null when the company mapped no column. */
  hireDate: string | null;
  terminationDate: string | null;
  /** The register's own gross column. Never recomputed from components. */
  gross: number;
}

/** One uploaded period: its window, and the rows that landed on it. */
export interface EmploymentPeriodInput {
  periodStart: string;
  periodEnd: string;
  rows: readonly EmploymentRow[];
}

/**
 * Employed at the period end.
 *
 * An unknown hire date does **not** exclude anybody: a company that never
 * mapped the column would otherwise report a headcount of zero. An unknown
 * termination date does not exclude anybody either, which is why the absence
 * fallback below exists.
 */
export function isEmployedAtPeriodEnd(
  row: Pick<EmploymentRow, "hireDate" | "terminationDate">,
  periodEnd: string,
): boolean {
  if (row.hireDate !== null && row.hireDate > periodEnd) return false;
  if (row.terminationDate !== null && row.terminationDate <= periodEnd) return false;
  return true;
}

/**
 * Paid in the period: gross is not zero.
 *
 * Not "has a row". A row carrying 0.00 gross is a person on the register who
 * was not paid — unpaid leave, a suspended worker — and counting them as paid
 * is what made "cost per head" divide by a denominator the money never covered.
 */
export function isPaidInPeriod(row: Pick<EmploymentRow, "gross">): boolean {
  return row.gross !== 0;
}

/** Whether a YYYY-MM-DD date falls inside a period window, inclusive. */
function within(date: string | null, start: string, end: string): boolean {
  if (date === null) return false;
  return date >= start && date <= end;
}

/** The two dates that decide where one spell ends and the next begins. */
interface SpellDates {
  hireDate: string | null;
  terminationDate: string | null;
}

/**
 * Whether a row starts a **new** employment spell rather than continuing the
 * open one. The single rule both spell passes below share.
 *
 * The hire date is the spell's identity whenever both sides carry one: that is
 * what makes "a new spell starts when the hire date changes" the primary test
 * and a termination only the fallback.
 *
 * Without a hire date to compare, a termination is the only break there is —
 * **but the same terminated row carried forward into the next upload is the
 * same spell**. Plenty of registers keep paying out, or simply keep listing, a
 * leaver for a month or two after the date. Treating each repeat as a fresh
 * spell counted one departure as two leavers and invented a rehire between
 * them.
 */
function opensNewSpell(open: SpellDates, row: SpellDates): boolean {
  if (row.hireDate !== null && open.hireDate !== null) {
    return row.hireDate !== open.hireDate;
  }
  if (open.terminationDate !== null) {
    return row.terminationDate !== open.terminationDate;
  }
  return false;
}

export interface EmploymentCounts {
  periodStart: string;
  periodEnd: string;
  /** Distinct ids employed at the period end. */
  employed: number;
  /** Distinct ids with non-zero gross. */
  paid: number;
}

/**
 * The two counts for one period, over **distinct ids**.
 *
 * Distinct rather than `COUNT(*)`: one employee with two rows in one period is
 * one person. (The three answers this repo gives to duplicate rows stay as they
 * are — this counts people, which is the one thing all three agree on.)
 */
export function employmentCounts(period: EmploymentPeriodInput): EmploymentCounts {
  const employed = new Set<string>();
  const paid = new Set<string>();

  for (const row of period.rows) {
    if (isEmployedAtPeriodEnd(row, period.periodEnd)) employed.add(row.employeeExternalId);
    if (isPaidInPeriod(row)) paid.add(row.employeeExternalId);
  }

  return {
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    employed: employed.size,
    paid: paid.size,
  };
}

/**
 * Average headcount: the mean of the period-end **employed** figures.
 *
 * The denominator for turnover, cost per head and the department table. It was
 * the mean of the row counts, which on the Australian year is 48.1 against a
 * true 47.67 — small, and in the direction that flatters turnover.
 */
export function averageHeadcount(counts: readonly { employed: number }[]): number {
  if (counts.length === 0) return 0;
  let total = 0;
  for (const c of counts) total += c.employed;
  return total / counts.length;
}

/**
 * Held headcount: the last period-end **employed** figure.
 *
 * What the forecast carries forward. It held the last *paid* count, so a year
 * whose final month contained a final pay projected the leaver into every
 * remaining month.
 */
export function heldHeadcount(counts: readonly { employed: number }[]): number | null {
  const last = counts[counts.length - 1];
  return last ? last.employed : null;
}

/* ------------------------------------------------------------------------ */
/* Joiners, leavers and turnover — by date, with a named fallback            */
/* ------------------------------------------------------------------------ */

/** How a period's leaver figure was reached. Printed as the chart's footnote. */
export type LeaverBasis = "termination_date" | "inferred_from_absence" | "not_yet_known";

/** How a period's joiner figure was reached. */
export type JoinerBasis = "hire_date" | "first_appearance";

export interface EmploymentFlowPeriod {
  periodStart: string;
  periodEnd: string;
  employed: number;
  paid: number;
  /**
   * Joiners in this period. Null only when nothing in the year carries a hire
   * date and this is the first period, where a first appearance says nothing.
   */
  joiners: number | null;
  /**
   * Leavers in this period. **Null, never 0**, when somebody was last paid here
   * with no termination date and there are not yet two later uploads to confirm
   * it — "not yet known" is the honest answer and zero is a claim.
   */
  leavers: number | null;
  /** Of `joiners`, those whose own earlier spell ended with a termination date. */
  rehires: number;
  /**
   * Of `joiners`, those starting a spell under a **different** name — a recycled
   * id, which is a different person rather than a rehire.
   */
  idReuses: number;
  /**
   * Ids last paid here with no termination date and too few later uploads to
   * infer anything. Carried beside the count rather than folded into it.
   */
  leaversUnknown: number;
  /**
   * Ids employed at the period end with no row in it: on the register and not
   * paid. Labelled "not paid (possibly unpaid leave)", never a leaver.
   */
  notPaidPossiblyUnpaidLeave: number;
  leaverBasis: LeaverBasis;
  joinerBasis: JoinerBasis;
  /** True when the preceding uploaded period is more than one slot behind. */
  spansGap: boolean;
}

export interface EmploymentFlows {
  perPeriod: EmploymentFlowPeriod[];
  joinerTotal: number;
  leaverTotal: number;
  rehireTotal: number;
  idReuseTotal: number;
  /** Ids whose departure cannot yet be told from the data. */
  leaversUnknownTotal: number;
  avgHeadcount: number;
  /** The last period-end employed figure, for the forecast to hold. */
  heldHeadcount: number | null;
  /** Leavers over average headcount, as a percentage. Null without data. */
  turnoverRate: number | null;
  /**
   * Turnover scaled to a full year over the periods **elapsed**, counting the
   * ones nobody uploaded. It was scaled over the periods uploaded, so a year
   * missing three months annualised as though the year were nine months long.
   */
  annualisedTurnoverRate: number | null;
  /**
   * True when every period of the year is accounted for, so the two rates are
   * the same figure and the UI shows **one**. "8.3% · 8.3% annualised" is not
   * two facts.
   */
  complete: boolean;
  /** Whether any row in range carried a termination date at all. */
  terminationDatesMapped: boolean;
  /** Whether any row in range carried a hire date at all. */
  hireDatesMapped: boolean;
}

export interface EmploymentFlowOptions {
  periods: readonly EmploymentPeriodInput[];
  /** Slot index per period, so a gap between uploads is detectable. */
  slotIndexes?: readonly number[];
  /** Slots a full year holds for this cadence. */
  periodsPerYear?: number;
  /**
   * Slots **elapsed** to the last upload, counting ones nobody uploaded. The
   * annualised rate divides by this; without it the uploaded count is used,
   * which is the bug it exists to fix.
   */
  periodsElapsed?: number;
  /**
   * The ids on the last period of the **previous** year, when one was uploaded.
   *
   * Only the no-hire-date fallback reads it: an id already on the roster before
   * this year began did not join in the first period. With hire dates mapped
   * the dates answer it, and this is ignored.
   */
  priorRosterIds?: readonly string[];
}

/** One employment spell of one id, as the flow pass accumulates it. */
interface SpellAccumulator {
  hireDate: string | null;
  terminationDate: string | null;
  firstIndex: number;
  lastIndex: number;
  latestName: string | null;
}

/**
 * Joiners, leavers, rehires and turnover — each defined once.
 *
 *   **leaver in P** — the termination date falls within P, counted once per
 *   employment spell. Fallback with no termination date: the last paid period
 *   of an id absent from the next **two** uploaded periods, so one forgotten
 *   month is not a departure. Within the final two periods the fallback
 *   answers "not yet known".
 *
 *   **joiner in P** — the hire date falls within P; fallback, the first
 *   appearance. The **first period of a year uses hire dates too**: it reported
 *   null unconditionally, so a year whose openings are all in month one showed
 *   no joiners at all.
 *
 *   **rehire** — a joiner whose own earlier spell ended with a termination
 *   date, under the same normalised name. A different name is a recycled id and
 *   counts in `idReuses`: two people, not one returning.
 */
export function computeEmploymentFlows(opts: EmploymentFlowOptions): EmploymentFlows {
  const { periods, slotIndexes, periodsPerYear, periodsElapsed, priorRosterIds } = opts;
  const priorRoster = priorRosterIds ? new Set(priorRosterIds) : null;

  const counts = periods.map(employmentCounts);

  // ---- pass 1: every id's spells, and where it was paid ----
  const spellsById = new Map<string, SpellAccumulator[]>();
  const paidIndexesById = new Map<string, number[]>();
  let terminationDatesMapped = false;
  let hireDatesMapped = false;

  periods.forEach((period, index) => {
    // One row per id per period: duplicates are one person, and a spell must not
    // be split by a second row carrying the same dates.
    const seen = new Set<string>();

    for (const row of period.rows) {
      if (row.hireDate !== null) hireDatesMapped = true;
      if (row.terminationDate !== null) terminationDatesMapped = true;

      const id = row.employeeExternalId;
      if (seen.has(id)) continue;
      seen.add(id);

      if (isPaidInPeriod(row)) {
        const paid = paidIndexesById.get(id);
        if (paid) paid.push(index);
        else paidIndexesById.set(id, [index]);
      }

      const spells = spellsById.get(id) ?? [];
      const open = spells[spells.length - 1];

      // A spell ends at a termination and a new one starts when the hire date
      // changes. Both are facts on the row; neither is inferred from absence.
      if (open === undefined || opensNewSpell(open, row)) {
        spells.push({
          hireDate: row.hireDate,
          terminationDate: row.terminationDate,
          firstIndex: index,
          lastIndex: index,
          latestName: row.employeeName ?? null,
        });
        spellsById.set(id, spells);
        continue;
      }

      open.lastIndex = index;
      if (row.terminationDate !== null) open.terminationDate = row.terminationDate;
      if (row.employeeName) open.latestName = row.employeeName;
    }
  });

  // ---- pass 2: place each spell's start and end on a period ----
  const joinersPer = periods.map(() => 0);
  const leaversPer = periods.map(() => 0);
  const rehiresPer = periods.map(() => 0);
  const idReusesPer = periods.map(() => 0);
  const unknownPer = periods.map(() => 0);
  const notPaidPer = periods.map(() => 0);
  const inferredPer = periods.map(() => false);
  const byDatePer = periods.map(() => false);
  const firstAppearancePer = periods.map(() => false);

  const lastIndex = periods.length - 1;

  // The ids with a row in each period, so the "on the register and not paid"
  // count below is a pass over spells rather than a scan of every id for every
  // period.
  const idsWithRows = periods.map((p) => new Set(p.rows.map((r) => r.employeeExternalId)));

  for (const [id, spells] of spellsById) {
    spells.forEach((spell, spellOrdinal) => {
      // Interior slots of a spell with no row: on the register, not paid. An
      // unpaid month inside an employment is **not** a departure — labelling it
      // one is what produced a leaver and a joiner for the same person.
      for (let i = spell.firstIndex + 1; i < spell.lastIndex; i++) {
        const period = periods[i];
        if (period === undefined) continue;
        if (idsWithRows[i]?.has(id)) continue;
        if (spell.terminationDate !== null && spell.terminationDate <= period.periodEnd) continue;
        const current = notPaidPer[i];
        if (current !== undefined) notPaidPer[i] = current + 1;
      }

      const previous = spellOrdinal > 0 ? spells[spellOrdinal - 1] : undefined;

      // --- the joiner end ---
      const hirePeriod = spell.hireDate
        ? periods.findIndex((p) => within(spell.hireDate, p.periodStart, p.periodEnd))
        : -1;

      let joinedAt: number | null = null;
      let joinedByDate = false;
      if (hirePeriod >= 0) {
        joinedAt = hirePeriod;
        joinedByDate = true;
      } else if (
        spell.hireDate === null &&
        (spellOrdinal > 0 ||
          spell.firstIndex > 0 ||
          // A prior-year roster makes the first period answerable too: somebody
          // not on last year's final register is new this year.
          (priorRoster !== null && !priorRoster.has(id)))
      ) {
        // No hire date: a first appearance is the only evidence there is. In
        // the first period, with no prior roster, it is no evidence at all.
        joinedAt = spell.firstIndex;
      } else if (spell.hireDate !== null && spellOrdinal > 0) {
        // A dated spell whose hire date predates the range but which clearly
        // begins inside it — a rehire whose date was carried from before.
        joinedAt = spell.firstIndex;
        joinedByDate = true;
      }

      if (joinedAt !== null) {
        const slot = joinersPer[joinedAt];
        if (slot !== undefined) joinersPer[joinedAt] = slot + 1;
        if (joinedByDate) byDatePer[joinedAt] = true;
        else firstAppearancePer[joinedAt] = true;

        // A rehire is the same person back; a recycled id is a different one.
        if (previous !== undefined && previous.terminationDate !== null) {
          const before = previous.latestName ?? "";
          const after = spell.latestName ?? "";
          const sameName =
            before.length > 0 &&
            after.length > 0 &&
            normaliseEmployeeName(before) === normaliseEmployeeName(after);

          const bucket = sameName ? rehiresPer : idReusesPer;
          const current = bucket[joinedAt];
          if (current !== undefined) bucket[joinedAt] = current + 1;
        }
      }

      // --- the leaver end ---
      if (spell.terminationDate !== null) {
        const termPeriod = periods.findIndex((p) =>
          within(spell.terminationDate, p.periodStart, p.periodEnd),
        );
        // A termination dated outside the range is not this year's leaver.
        if (termPeriod >= 0) {
          const slot = leaversPer[termPeriod];
          if (slot !== undefined) leaversPer[termPeriod] = slot + 1;
        }
        return;
      }

      // No termination date. Only the **last** spell of an id can be inferred
      // from absence; an interior gap is unpaid leave, and inferring a
      // departure from it is what produced a leaver and a joiner for the same
      // person in the same year.
      if (spellOrdinal < spells.length - 1) return;

      const followingUploads = lastIndex - spell.lastIndex;
      if (followingUploads >= 2) {
        const slot = leaversPer[spell.lastIndex];
        if (slot !== undefined) leaversPer[spell.lastIndex] = slot + 1;
        inferredPer[spell.lastIndex] = true;
      } else if (followingUploads >= 1) {
        // Absent from the one upload that follows, which is not yet two.
        const slot = unknownPer[spell.lastIndex];
        if (slot !== undefined) unknownPer[spell.lastIndex] = slot + 1;
      }
      // Paid in the final period with no termination date is simply employed.
    });
  }

  // ---- pass 3: assemble ----
  let previousSlotIndex: number | null = null;

  const perPeriod: EmploymentFlowPeriod[] = periods.map((period, index) => {
    const count = counts[index];
    const employed = count ? count.employed : 0;
    const paid = count ? count.paid : 0;

    const slotIndex = slotIndexes?.[index] ?? null;
    const spansGap =
      previousSlotIndex !== null && slotIndex !== null && slotIndex - previousSlotIndex > 1;
    previousSlotIndex = slotIndex;

    const joiners = joinersPer[index] ?? 0;
    const leavers = leaversPer[index] ?? 0;
    const unknown = unknownPer[index] ?? 0;

    const notPaid = notPaidPer[index] ?? 0;

    /**
     * "Not yet known" rather than 0, in the two cases where 0 would be a claim
     * the register cannot support:
     *
     *   - somebody was last paid here and only one later upload exists, so the
     *     absence rule has not had its two periods yet;
     *   - no row in range carries a termination date **at all** and this is one
     *     of the last two periods, so neither a date nor an absence can say.
     *     Earlier periods still get a real answer from the absence rule.
     *
     * Once termination dates are mapped every period reports a number,
     * including the final one — which is the whole point: June 2027 of the
     * Australian year holds a leaver and used to report none, because nothing
     * follows June to be absent from.
     */
    const inFinalTwo = index >= periods.length - 2;
    const unsupportedZero = !terminationDatesMapped && inFinalTwo && leavers === 0;

    const leaverBasis: LeaverBasis =
      leavers === 0 && (unknown > 0 || unsupportedZero)
        ? "not_yet_known"
        : inferredPer[index]
          ? "inferred_from_absence"
          : "termination_date";

    const joinerBasis: JoinerBasis =
      firstAppearancePer[index] && !byDatePer[index] ? "first_appearance" : "hire_date";

    // Null, not 0, when nothing can be said yet: the first period of a year
    // with neither hire dates nor a prior-year roster to diff against. Zero is
    // a claim; null is the truth (finding P14).
    const unknowable = !hireDatesMapped && priorRoster === null && index === 0 && joiners === 0;
    const joinersOut = unknowable ? null : joiners;
    const leaversOut = leaverBasis === "not_yet_known" ? null : leavers;

    return {
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      employed,
      paid,
      joiners: joinersOut,
      leavers: leaversOut,
      rehires: rehiresPer[index] ?? 0,
      idReuses: idReusesPer[index] ?? 0,
      leaversUnknown: unknown,
      notPaidPossiblyUnpaidLeave: notPaid,
      leaverBasis,
      joinerBasis,
      spansGap,
    };
  });

  const sum = (pick: (p: EmploymentFlowPeriod) => number | null) =>
    perPeriod.reduce((total, p) => total + (pick(p) ?? 0), 0);

  const joinerTotal = sum((p) => p.joiners);
  const leaverTotal = sum((p) => p.leavers);
  const avgHeadcount = averageHeadcount(counts);

  const turnoverRate = avgHeadcount > 0 ? (leaverTotal / avgHeadcount) * 100 : null;

  // Elapsed, not uploaded. A year with 9 of 12 months uploaded has elapsed 9
  // months only if the last upload is month 9 — and 12 if the gaps are interior.
  const elapsed = periodsElapsed ?? perPeriod.length;
  const annualisedTurnoverRate =
    turnoverRate !== null && periodsPerYear && elapsed > 0
      ? turnoverRate * (periodsPerYear / elapsed)
      : null;

  return {
    perPeriod,
    joinerTotal,
    leaverTotal,
    rehireTotal: sum((p) => p.rehires),
    idReuseTotal: sum((p) => p.idReuses),
    leaversUnknownTotal: sum((p) => p.leaversUnknown),
    avgHeadcount,
    heldHeadcount: heldHeadcount(counts),
    turnoverRate,
    annualisedTurnoverRate,
    complete: periodsPerYear !== undefined && elapsed >= periodsPerYear,
    terminationDatesMapped,
    hireDatesMapped,
  };
}

/* ------------------------------------------------------------------------ */
/* Employment spells: a recycled id is two people                           */
/* ------------------------------------------------------------------------ */

/** A paid slot, in the shape the spell pass needs it. */
export interface SpellSlotInput {
  index: number;
  label: string;
  name: string | null;
  hireDate: string | null;
  terminationDate: string | null;
}

/** How a spell began, relative to the one before it. */
export type SpellStart = "first" | "rehire" | "id_reuse";

export interface EmploymentSpell {
  /** 0-based, in time order. The last one is the current spell. */
  ordinal: number;
  hireDate: string | null;
  terminationDate: string | null;
  fromIndex: number;
  toIndex: number;
  fromLabel: string;
  toLabel: string;
  /** Every name this spell carried, newest first. */
  names: string[];
  latestName: string | null;
  startedBy: SpellStart;
}

/**
 * **An employment spell is the run of slots sharing a `hire_date`.** A new
 * spell starts when the hire date changes, or after a termination.
 *
 * Answer key mistake 7: QH-1018 was Darren Pike, who left on 18 September 2026,
 * and is Mia Fonoti, hired on 1 February 2027. The Employee File called that
 * "Rehired" and then **compared the two people** — a change log reading "Base
 * rate · Ordinary Hours 3,856.19 → 2,988.77 (−22.49%)" and "Labourer →
 * Apprentice Carpenter", and a February flag blaming a 39.9% net fall on
 * "Unused Annual Leave on Termination", which was Darren's final pay against
 * Mia's first.
 *
 * The rows settle it without inference: a termination date, then a different
 * hire date and a different name. A new spell under the same normalised name is
 * a **rehire**; under a different name it is an **id reuse**, which is a
 * critical flag rather than a status.
 *
 * Nothing is compared across spells. The change log, the flags, the averages
 * and the KPIs all read the current spell only, and the earlier ones are listed
 * collapsed beneath it with their dates.
 */
export function employmentSpells(slots: readonly SpellSlotInput[]): EmploymentSpell[] {
  const spells: EmploymentSpell[] = [];

  for (const slot of slots) {
    const open = spells[spells.length - 1];

    if (open === undefined || opensNewSpell(open, slot)) {
      // A gap in uploads is not a new spell, and nor is a new name on its own:
      // only a termination or a changed hire date opens one.
      let startedBy: SpellStart = "first";
      if (open !== undefined) {
        const before = open.latestName ?? "";
        const after = slot.name ?? "";
        const sameName =
          before.length > 0 &&
          after.length > 0 &&
          normaliseEmployeeName(before) === normaliseEmployeeName(after);
        startedBy = sameName ? "rehire" : "id_reuse";
      }

      spells.push({
        ordinal: spells.length,
        hireDate: slot.hireDate,
        terminationDate: slot.terminationDate,
        fromIndex: slot.index,
        toIndex: slot.index,
        fromLabel: slot.label,
        toLabel: slot.label,
        names: slot.name ? [slot.name] : [],
        latestName: slot.name,
        startedBy,
      });
      continue;
    }

    open.toIndex = slot.index;
    open.toLabel = slot.label;
    if (slot.terminationDate !== null) open.terminationDate = slot.terminationDate;
    if (slot.name) {
      if (!open.names.includes(slot.name)) open.names.unshift(slot.name);
      open.latestName = slot.name;
    }
  }

  return spells;
}

/** The current spell: the last one. Null when the id was never paid in range. */
export function currentSpell(spells: readonly EmploymentSpell[]): EmploymentSpell | null {
  return spells[spells.length - 1] ?? null;
}

/**
 * The earlier spells, newest first, as the header lists them collapsed.
 *
 * Each carries its own dates, so "Darren Pike, to 18 Sep 2026" is a fact from
 * the rows rather than a label.
 */
export function priorSpells(spells: readonly EmploymentSpell[]): EmploymentSpell[] {
  return spells.slice(0, Math.max(0, spells.length - 1)).reverse();
}
