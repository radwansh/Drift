import { describe, it, expect } from "vitest";
import {
  averageHeadcount,
  computeEmploymentFlows,
  currentSpell,
  employmentCounts,
  employmentSpells,
  heldHeadcount,
  isEmployedAtPeriodEnd,
  isPaidInPeriod,
  priorSpells,
  type EmploymentPeriodInput,
  type EmploymentRow,
} from "./employment";

/**
 * The shared definition of "employed" and "paid" (PR 6.1/6.2/6.3).
 *
 * The cases are the ones the review measured on
 * `samples/au-construction-fy2027`, reduced to the smallest register that
 * carries each: a mid-period termination, an unpaid month with no termination
 * date, a recycled id, and a year whose last upload is the one a leaver left in.
 */

const row = (
  id: string,
  over: Partial<EmploymentRow> = {},
): EmploymentRow => ({
  employeeExternalId: id,
  employeeName: `Name ${id}`,
  hireDate: null,
  terminationDate: null,
  gross: 1000,
  ...over,
});

const month = (
  n: number,
  rows: readonly EmploymentRow[],
): EmploymentPeriodInput => {
  const mm = String(n).padStart(2, "0");
  const last = new Date(Date.UTC(2026, n, 0)).getUTCDate();
  return {
    periodStart: `2026-${mm}-01`,
    periodEnd: `2026-${mm}-${String(last).padStart(2, "0")}`,
    rows,
  };
};

describe("employed at period end", () => {
  it("counts a row with no dates at all", () => {
    expect(isEmployedAtPeriodEnd({ hireDate: null, terminationDate: null }, "2026-07-31")).toBe(
      true,
    );
  });

  it("excludes somebody terminated on or before the period end", () => {
    expect(
      isEmployedAtPeriodEnd({ hireDate: "2020-01-01", terminationDate: "2026-07-18" }, "2026-07-31"),
    ).toBe(false);
    // The last day counts as gone: a termination on the 31st is not employed at
    // the close of the 31st.
    expect(
      isEmployedAtPeriodEnd({ hireDate: "2020-01-01", terminationDate: "2026-07-31" }, "2026-07-31"),
    ).toBe(false);
  });

  it("keeps somebody whose termination is later in the year", () => {
    expect(
      isEmployedAtPeriodEnd({ hireDate: "2020-01-01", terminationDate: "2026-09-18" }, "2026-07-31"),
    ).toBe(true);
  });

  it("excludes a future hire carried on the register early", () => {
    expect(
      isEmployedAtPeriodEnd({ hireDate: "2026-08-03", terminationDate: null }, "2026-07-31"),
    ).toBe(false);
  });
});

describe("paid in the period", () => {
  it("is gross not zero, not the presence of a row", () => {
    expect(isPaidInPeriod({ gross: 1000 })).toBe(true);
    expect(isPaidInPeriod({ gross: 0 })).toBe(false);
    // A negative net was the April refusal; a negative gross is still a payment.
    expect(isPaidInPeriod({ gross: -10 })).toBe(true);
  });
});

describe("the two counts differ by exactly a final pay", () => {
  /**
   * The June 2027 case: 50 rows, one of them Kieran Doyle's final pay against a
   * termination on the 11th. The KPI card said 50 and the Employee File list
   * said 49, and this is why.
   */
  it("counts a mid-period leaver as paid and not employed", () => {
    const counts = employmentCounts(
      month(6, [
        row("A"),
        row("B"),
        row("C", { terminationDate: "2026-06-11" }),
      ]),
    );

    expect(counts.paid).toBe(3);
    expect(counts.employed).toBe(2);
  });

  it("counts one person with two rows once on both figures", () => {
    const counts = employmentCounts(month(6, [row("A"), row("A", { gross: 500 }), row("B")]));
    expect(counts.employed).toBe(2);
    expect(counts.paid).toBe(2);
  });

  it("counts a zero-gross row as employed but not paid", () => {
    const counts = employmentCounts(month(6, [row("A"), row("B", { gross: 0 })]));
    expect(counts.employed).toBe(2);
    expect(counts.paid).toBe(1);
  });
});

describe("average and held headcount", () => {
  it("averages the employed figures, not the row counts", () => {
    // The Australian year's own series.
    const series = [44, 47, 46, 48, 48, 48, 48, 50, 47, 47, 50, 49].map((employed) => ({
      employed,
    }));
    expect(averageHeadcount(series)).toBeCloseTo(47.6667, 4);
  });

  it("holds the last employed figure, not the last paid one", () => {
    expect(heldHeadcount([{ employed: 50 }, { employed: 49 }])).toBe(49);
  });

  it("is 0 and null with nothing to average", () => {
    expect(averageHeadcount([])).toBe(0);
    expect(heldHeadcount([])).toBeNull();
  });
});

describe("leavers by termination date", () => {
  it("lands the leaver in the termination period, not the next one", () => {
    // Darren Pike left on 18 September and was in September's file. The old
    // presence diff reported him in October.
    const flows = computeEmploymentFlows({
      periods: [
        month(8, [row("A"), row("B")]),
        month(9, [row("A"), row("B", { terminationDate: "2026-09-18" })]),
        month(10, [row("A")]),
      ],
    });

    expect(flows.perPeriod.map((p) => p.leavers)).toEqual([0, 1, 0]);
    expect(flows.perPeriod[1]?.leaverBasis).toBe("termination_date");
    expect(flows.leaverTotal).toBe(1);
  });

  /**
   * The headline failure: June is the last upload, so nothing follows it to be
   * absent from, and the leaver was never counted at all.
   */
  it("counts a leaver in the final uploaded period", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(5, [row("A"), row("B")]),
        month(6, [row("A"), row("B", { terminationDate: "2026-06-11" })]),
      ],
    });

    expect(flows.perPeriod.map((p) => p.leavers)).toEqual([0, 1]);
    expect(flows.leaverTotal).toBe(1);
  });

  it("counts a spell once even when the terminated row repeats", () => {
    // Some registers keep carrying the terminated employee with the date on it.
    const flows = computeEmploymentFlows({
      periods: [
        month(8, [row("A"), row("B")]),
        month(9, [row("A"), row("B", { terminationDate: "2026-09-18" })]),
        month(10, [row("A"), row("B", { terminationDate: "2026-09-18", gross: 0 })]),
      ],
    });

    expect(flows.leaverTotal).toBe(1);
  });

  it("ignores a termination dated outside the range", () => {
    const flows = computeEmploymentFlows({
      periods: [month(8, [row("A", { terminationDate: "2025-03-04" })])],
    });
    expect(flows.leaverTotal).toBe(0);
  });
});

describe("the absence fallback, and what it refuses to claim", () => {
  it("infers a leaver from two following uploads with no termination date", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(7, [row("A"), row("B")]),
        month(8, [row("A")]),
        month(9, [row("A")]),
      ],
    });

    expect(flows.perPeriod[0]?.leavers).toBe(1);
    expect(flows.perPeriod[0]?.leaverBasis).toBe("inferred_from_absence");

    // August and September are the final two, and this register maps no
    // termination date at all — so neither a date nor an absence can say
    // whether anybody left in them. Null, not 0.
    expect(flows.perPeriod[1]?.leavers).toBeNull();
    expect(flows.perPeriod[2]?.leavers).toBeNull();
  });

  it("answers 'not yet known' rather than 0 within the final two periods", () => {
    const flows = computeEmploymentFlows({
      periods: [month(7, [row("A"), row("B")]), month(8, [row("A")])],
    });

    const july = flows.perPeriod[0];
    expect(july?.leavers).toBeNull();
    expect(july?.leaverBasis).toBe("not_yet_known");
    expect(july?.leaversUnknown).toBe(1);
    expect(flows.leaversUnknownTotal).toBe(1);
  });

  /**
   * QH-1030, on unpaid workers' compensation in April 2027: absent from one
   * month with no termination date, back the next. The old diff made that one
   * leaver **plus** one joiner.
   */
  it("is not a leaver when the id returns with the same hire date", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(3, [row("A", { hireDate: "2024-01-08" }), row("B")]),
        month(4, [row("B")]),
        month(5, [row("A", { hireDate: "2024-01-08" }), row("B")]),
        month(6, [row("A", { hireDate: "2024-01-08" }), row("B")]),
      ],
    });

    expect(flows.leaverTotal).toBe(0);
    expect(flows.joinerTotal).toBe(0);
    // The absence is still visible, under its own name.
    expect(flows.perPeriod[1]?.notPaidPossiblyUnpaidLeave).toBe(1);
  });

  it("tolerates three absent periods before the return", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(1, [row("A", { hireDate: "2024-01-08" }), row("B")]),
        month(2, [row("B")]),
        month(3, [row("B")]),
        month(4, [row("B")]),
        month(5, [row("A", { hireDate: "2024-01-08" }), row("B")]),
      ],
    });

    expect(flows.leaverTotal).toBe(0);
    expect(flows.joinerTotal).toBe(0);
  });
});

describe("joiners by hire date", () => {
  it("uses hire dates in the first period of the year", () => {
    // `headcount.ts` reported null for the first period unconditionally, so a
    // January intake showed no joiners at all.
    const flows = computeEmploymentFlows({
      periods: [
        month(7, [row("A", { hireDate: "2020-01-01" }), row("B", { hireDate: "2026-07-06" })]),
      ],
    });

    expect(flows.perPeriod[0]?.joiners).toBe(1);
    expect(flows.perPeriod[0]?.joinerBasis).toBe("hire_date");
  });

  it("falls back to a first appearance when no hire date is mapped", () => {
    const flows = computeEmploymentFlows({
      periods: [month(7, [row("A")]), month(8, [row("A"), row("B")])],
    });

    expect(flows.perPeriod.map((p) => p.joiners)).toEqual([null, 1]);
    expect(flows.perPeriod[1]?.joinerBasis).toBe("first_appearance");
  });

  it("does not count a hire dated before the range as this year's joiner", () => {
    const flows = computeEmploymentFlows({
      periods: [month(7, [row("A", { hireDate: "2019-05-02" })])],
    });
    expect(flows.joinerTotal).toBe(0);
  });
});

describe("turnover", () => {
  it("is leavers over average headcount", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(7, [row("A"), row("B"), row("C")]),
        month(8, [row("A"), row("B"), row("C", { terminationDate: "2026-08-20" })]),
      ],
    });

    // avg employed = (3 + 2) / 2 = 2.5; 1 / 2.5 = 40%
    expect(flows.avgHeadcount).toBe(2.5);
    expect(flows.turnoverRate).toBeCloseTo(40, 6);
  });

  it("annualises over the periods elapsed, not the periods uploaded", () => {
    const periods = [
      month(1, [row("A"), row("B"), row("C"), row("D")]),
      // February and March were never uploaded; April is the latest.
      month(4, [row("A"), row("B"), row("C", { terminationDate: "2026-04-10" }), row("D")]),
    ];

    const overUploaded = computeEmploymentFlows({ periods, periodsPerYear: 12 });
    const overElapsed = computeEmploymentFlows({
      periods,
      periodsPerYear: 12,
      periodsElapsed: 4,
    });

    // Two uploads scaled by 12/2 is six times the truth.
    expect(overUploaded.annualisedTurnoverRate).toBeCloseTo(
      (overUploaded.turnoverRate ?? 0) * 6,
      6,
    );
    expect(overElapsed.annualisedTurnoverRate).toBeCloseTo((overElapsed.turnoverRate ?? 0) * 3, 6);
  });

  it("reports a complete year as complete, so one figure is shown", () => {
    const flows = computeEmploymentFlows({
      periods: [month(7, [row("A")]), month(8, [row("A")])],
      periodsPerYear: 2,
      periodsElapsed: 2,
    });

    expect(flows.complete).toBe(true);
    expect(flows.annualisedTurnoverRate).toBe(flows.turnoverRate);
  });

  it("is null with no headcount at all", () => {
    const flows = computeEmploymentFlows({ periods: [] });
    expect(flows.turnoverRate).toBeNull();
    expect(flows.annualisedTurnoverRate).toBeNull();
  });
});

describe("rehires and recycled ids", () => {
  it("counts a returning employee as a joiner and a rehire", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(7, [row("A", { hireDate: "2024-01-08", terminationDate: "2026-07-20" })]),
        month(8, []),
        month(9, [row("A", { hireDate: "2026-09-01" })]),
      ],
    });

    expect(flows.perPeriod[2]?.joiners).toBe(1);
    expect(flows.rehireTotal).toBe(1);
    expect(flows.idReuseTotal).toBe(0);
  });

  /** QH-1018: Darren Pike, then Mia Fonoti. Two people, not one returning. */
  it("counts a different name under the same id as an id reuse, not a rehire", () => {
    const flows = computeEmploymentFlows({
      periods: [
        month(7, [
          {
            ...row("QH-1018", { hireDate: "2023-02-13", terminationDate: "2026-07-18" }),
            employeeName: "Darren Pike",
          },
        ]),
        month(8, []),
        month(9, [
          { ...row("QH-1018", { hireDate: "2026-09-01" }), employeeName: "Mia Fonoti" },
        ]),
      ],
    });

    expect(flows.perPeriod[2]?.joiners).toBe(1);
    expect(flows.idReuseTotal).toBe(1);
    expect(flows.rehireTotal).toBe(0);
  });
});

describe("employment spells", () => {
  const slot = (
    index: number,
    name: string,
    hireDate: string | null,
    terminationDate: string | null = null,
  ) => ({ index, label: `M${index}`, name, hireDate, terminationDate });

  it("is one spell for a run sharing a hire date", () => {
    const spells = employmentSpells([
      slot(1, "Ada Byron", "2024-03-01"),
      slot(2, "Ada Byron", "2024-03-01"),
      slot(3, "Ada Byron", "2024-03-01"),
    ]);

    expect(spells).toHaveLength(1);
    expect(spells[0]?.fromIndex).toBe(1);
    expect(spells[0]?.toIndex).toBe(3);
    expect(spells[0]?.startedBy).toBe("first");
  });

  it("splits QH-1018 into two spells and calls the second an id reuse", () => {
    const spells = employmentSpells([
      slot(1, "Darren Pike", "2023-02-13"),
      slot(2, "Darren Pike", "2023-02-13"),
      slot(3, "Darren Pike", "2023-02-13", "2026-09-18"),
      slot(8, "Mia Fonoti", "2027-02-01"),
      slot(9, "Mia Fonoti", "2027-02-01"),
    ]);

    expect(spells).toHaveLength(2);

    const current = currentSpell(spells);
    expect(current?.latestName).toBe("Mia Fonoti");
    expect(current?.hireDate).toBe("2027-02-01");
    expect(current?.startedBy).toBe("id_reuse");
    expect(current?.terminationDate).toBeNull();

    const prior = priorSpells(spells);
    expect(prior).toHaveLength(1);
    expect(prior[0]?.latestName).toBe("Darren Pike");
    expect(prior[0]?.terminationDate).toBe("2026-09-18");
    // Nothing in the current spell reaches back into the previous one.
    expect(current?.fromIndex).toBe(8);
  });

  it("calls the same name after a termination a rehire", () => {
    const spells = employmentSpells([
      slot(1, "Ada Byron", "2024-03-01", "2026-01-31"),
      slot(5, "Ada Byron", "2026-05-01"),
    ]);

    expect(spells).toHaveLength(2);
    expect(currentSpell(spells)?.startedBy).toBe("rehire");
  });

  it("does not open a spell for a gap in uploads alone", () => {
    // A missing month is not a departure, and a hire date that never changed
    // says the employment never broke.
    const spells = employmentSpells([
      slot(1, "Ada Byron", "2024-03-01"),
      slot(4, "Ada Byron", "2024-03-01"),
    ]);

    expect(spells).toHaveLength(1);
  });

  it("does not open a spell for a rename", () => {
    // Marriage, or a re-transliteration. One person throughout.
    const spells = employmentSpells([
      slot(1, "Mariam Haddad", "2024-03-01"),
      slot(2, "Mariam Khoury", "2024-03-01"),
    ]);

    expect(spells).toHaveLength(1);
    expect(spells[0]?.names).toEqual(["Mariam Khoury", "Mariam Haddad"]);
  });

  it("is empty for an id never paid in range", () => {
    expect(employmentSpells([])).toEqual([]);
    expect(currentSpell([])).toBeNull();
    expect(priorSpells([])).toEqual([]);
  });
});
