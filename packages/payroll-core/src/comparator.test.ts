import { describe, it, expect } from "vitest";
import { runComparison, DuplicateEmployeeIdsError } from "./comparator";
import type { EmployeeRecord, AggregatedSummary } from "./types";
import type { Category } from "./annual/types";

function emp(
  id: string,
  name: string,
  dept: string | null,
  components: Record<string, number | null>,
  gross: number,
  net: number,
): EmployeeRecord {
  return { externalId: id, name, department: dept, components, grossSalary: gross, netSalary: net };
}

describe("runComparison - per-currency minor units", () => {
  // The plan's case: one fils on a KWD payroll. A real movement the payslip
  // shows, which the fixed two-decimal rounding erased.
  const previous = [emp("E1", "Fahad", "Ops", { base: 1172.839 }, 1172.839, 1172.839)];
  const current = [emp("E1", "Fahad", "Ops", { base: 1172.84 }, 1172.84, 1172.84)];

  it("keeps a one-fils movement on a three-decimal currency", () => {
    const { results, summary } = runComparison(current, previous, { currency: "KWD" });
    const row = results[0]!;

    expect(row.netDelta).toBeCloseTo(0.001, 6);
    expect(row.status).toBe("increased");
    expect(summary.totalNet.absolute).toBeCloseTo(0.001, 6);
    expect(summary.employeesAffected.increased).toBe(1);
  });

  it("loses it without the currency, which is the old behaviour made explicit", () => {
    // Not a defect to fix here: two decimals is right for most currencies and
    // is the documented default. The defect was that there was no way to say
    // otherwise, so this asserts the default rather than endorsing it for KWD.
    const { results } = runComparison(current, previous);
    expect(results[0]!.netDelta).toBe(0);
    expect(results[0]!.status).toBe("unchanged");
  });

  it("treats a sub-unit movement as unchanged on a zero-decimal currency", () => {
    const jpyPrev = [emp("E1", "Aiko", "Ops", { base: 300_000 }, 300_000, 300_000)];
    const jpyCurr = [emp("E1", "Aiko", "Ops", { base: 300_000.4 }, 300_000.4, 300_000.4)];

    const { results } = runComparison(jpyCurr, jpyPrev, { currency: "JPY" });
    // Below one yen, which is the smallest amount yen can express.
    expect(results[0]!.status).toBe("unchanged");
  });

  it("is byte-identical to the default for a two-decimal currency", () => {
    const withCode = runComparison(current, previous, { currency: "USD" });
    const without = runComparison(current, previous);
    expect(withCode.summary).toEqual(without.summary);
    expect(withCode.results).toEqual(without.results);
  });
});

describe("runComparison - integration", () => {
  it("returns results and summary for matched employees", () => {
    const current: EmployeeRecord[] = [
      emp("1", "Alice", "Engineering", { salary: 6000, bonus: 500 }, 6500, 5500),
      emp("2", "Bob", "Engineering", { salary: 5000, bonus: 200 }, 5200, 4600),
      emp("3", "Carol", "Sales", { salary: 4500 }, 4500, 4000),
    ];

    const previous: EmployeeRecord[] = [
      emp("1", "Alice", "Engineering", { salary: 5500, bonus: 500 }, 6000, 5000),
      emp("2", "Bob", "Engineering", { salary: 5000, bonus: 200 }, 5200, 4600),
      emp("4", "Dave", "Sales", { salary: 4000 }, 4000, 3500),
    ];

    const { results, summary } = runComparison(current, previous);

    expect(results).toHaveLength(4);

    const alice = results.find((r) => r.employeeExternalId === "1")!;
    expect(alice.status).toBe("increased");
    expect(alice.netDelta).toBe(500);
    expect(alice.grossDelta).toBe(500);
    expect(alice.componentDeltas).toHaveLength(2);
    expect(alice.anomalyFlags).toBeNull();

    const bob = results.find((r) => r.employeeExternalId === "2")!;
    expect(bob.status).toBe("unchanged");

    const carol = results.find((r) => r.employeeExternalId === "3")!;
    expect(carol.status).toBe("new");

    const dave = results.find((r) => r.employeeExternalId === "4")!;
    expect(dave.status).toBe("departed");

    expect(summary.employeesAffected.total).toBe(4);
    expect(summary.employeesAffected.increased).toBe(1);
    expect(summary.employeesAffected.decreased).toBe(0);
    expect(summary.employeesAffected.unchanged).toBe(1);
    expect(summary.newEmployees).toBe(1);
    expect(summary.departedEmployees).toBe(1);

    expect(summary.totalPayrollVariance.absolute).toBe(1000);
    expect(summary.largestIncrease?.employeeName).toBe("Alice");
    expect(summary.largestIncrease?.amount).toBe(500);
    expect(summary.largestDecrease).toBeNull();

    expect(summary.departmentBreakdown).toHaveLength(2);
    expect(summary.componentBreakdown.length).toBeGreaterThan(0);
    expect(summary.topMovers.length).toBeGreaterThan(0);
  });

  it("handles large dataset with all statuses", () => {
    const current: EmployeeRecord[] = [
      emp("1", "Alice", "Eng", { salary: 7000, bonus: 1000 }, 8000, 7000),
      emp("2", "Bob", "Eng", { salary: 5000 }, 5000, 4500),
      emp("3", "Carol", "Sales", { salary: 4000, commission: 500 }, 4500, 4000),
      emp("5", "Eve", "Eng", { salary: 6000 }, 6000, 5200),
    ];

    const previous: EmployeeRecord[] = [
      emp("1", "Alice", "Eng", { salary: 5000, bonus: 1000 }, 6000, 5200),
      emp("2", "Bob", "Eng", { salary: 5000 }, 5000, 4500),
      emp("3", "Carol", "Sales", { salary: 4000, commission: 300 }, 4300, 3800),
      emp("4", "Dave", "Sales", { salary: 4500 }, 4500, 4000),
    ];

    const { results, summary } = runComparison(current, previous);

    expect(results).toHaveLength(5);

    const alice = results.find((r) => r.employeeExternalId === "1")!;
    expect(alice.status).toBe("increased");
    expect(alice.netDelta).toBe(1800);
    expect(alice.grossDelta).toBe(2000);

    const bob = results.find((r) => r.employeeExternalId === "2")!;
    expect(bob.status).toBe("unchanged");

    const carol = results.find((r) => r.employeeExternalId === "3")!;
    expect(carol.status).toBe("increased");

    const dave = results.find((r) => r.employeeExternalId === "4")!;
    expect(dave.status).toBe("departed");

    const eve = results.find((r) => r.employeeExternalId === "5")!;
    expect(eve.status).toBe("new");

    expect(summary.employeesAffected.total).toBe(5);
    expect(summary.employeesAffected.increased).toBe(2);
    expect(summary.employeesAffected.unchanged).toBe(1);
    expect(summary.newEmployees).toBe(1);
    expect(summary.departedEmployees).toBe(1);

    expect(summary.largestIncrease?.employeeName).toBe("Alice");
    expect(summary.largestDecrease).toBeNull();

    // Net: 17,500 -> 20,700, excluding departed Dave from the current side and
    // new Eve from the previous side.
    expect(summary.totalPayrollVariance.absolute).toBe(3200);
    expect(summary.totalNet).toEqual({ previous: 17_500, current: 20_700, absolute: 3200, percentage: 18.29 });

    // Gross: 19,800 -> 23,500. This assertion used to read 3,700 under the
    // name "totalPayrollVariance" — the component sum, which in this fixture
    // equals gross exactly, because there are no deduction columns in it. The
    // headline was reporting gross while being read as net.
    expect(summary.totalGross).toEqual({ previous: 19_800, current: 23_500, absolute: 3700, percentage: 18.69 });

    expect(summary.distribution).toHaveLength(5);
  });

  it("handles empty lists", () => {
    const { results, summary } = runComparison([], []);
    expect(results).toHaveLength(0);
    expect(summary.employeesAffected.total).toBe(0);
    expect(summary.totalPayrollVariance.absolute).toBe(0);
  });

  it("handles employees with component changes triggering anomalies", () => {
    const current: EmployeeRecord[] = [
      emp("1", "Alice", "Eng", { salary: 5000 }, 5000, 5000),
      emp("2", "Bob", "Eng", { salary: 0 }, 0, 0),
    ];

    const previous: EmployeeRecord[] = [
      emp("1", "Alice", "Eng", { salary: 5000 }, 5000, 4000),
      emp("2", "Bob", "Eng", { salary: 5000 }, 5000, 4500),
    ];

    const { results } = runComparison(current, previous);

    const bob = results.find((r) => r.employeeExternalId === "2")!;
    expect(bob.anomalyFlags).not.toBeNull();
    const types = bob.anomalyFlags!.map((f) => f.type);

    // This asserted `zero_salary_component`, retired in step 5: it fired on any
    // component equal to zero and produced 3,166 flags across samples/2025,
    // none critical. Bob's pay going from 5,000 to nothing is a real exception,
    // and the rules that replaced it say so in terms a payroll manager can act
    // on rather than noting that a cell contains zero.
    expect(types).toContain("base_rate_change");
    expect(types).toContain("net_change_beyond_tolerance");

    const net = bob.anomalyFlags!.find((f) => f.type === "net_change_beyond_tolerance")!;
    expect(net.description).toMatch(/fell 100\.0%/);
    expect(net.description).toMatch(/salary/i);

    // Alice's net rose 4,000 -> 5,000 with no component movement at all, which
    // is the gross-or-net-disagrees-with-the-columns case.
    const alice = results.find((r) => r.employeeExternalId === "1")!;
    const aliceNet = alice.anomalyFlags!.find((f) => f.type === "net_change_beyond_tolerance")!;
    expect(aliceNet.description).toMatch(/no component movement to explain it/);
  });
});

/**
 * Step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md — a duplicate employee ID blocks.
 *
 * `matchEmployees` keeps the first row per ID and `runComparison` used to throw
 * the duplicate list away, so a second payment vanished: measured on the
 * fixture below, 5,000.00 paid twice reported `totalPayrollVariance 0.00`,
 * `totalNet {previous: 5000, current: 5000, absolute: 0}` and an empty
 * `anomalies` array. No flag of any kind, under a headline saying nothing moved.
 *
 * The comparison now refuses. Summing the rows instead would guess at intent:
 * two rows for one ID may be a genuine off-cycle second payment (sum is right),
 * a duplicated export (sum double-counts) or a reused ID for two people (sum
 * merges two people's pay), and nothing in the register says which.
 */
describe("runComparison - a duplicate employee ID refuses the comparison", () => {
  const one = (gross: number, net: number) =>
    emp("E001", "A. One", "Ops", { base_salary: gross }, gross, net);

  /**
   * Runs the comparison and returns the refusal.
   *
   * A returned summary is reported first, and with its figures, because the
   * defect this pins is not "no error was thrown" but "a wrong total was
   * reported": the measured behaviour was `totalNet {previous: 5000, current:
   * 5000, absolute: 0}` with an empty `anomalies` array while 5,000.00 of real
   * money had been paid.
   */
  function refusalFrom(current: EmployeeRecord[], previous: EmployeeRecord[]) {
    let caught: unknown;
    let leaked: AggregatedSummary | null = null;
    try {
      leaked = runComparison(current, previous).summary;
    } catch (e) {
      caught = e;
    }

    if (leaked) {
      throw new Error(
        "runComparison reported on a register carrying a duplicate employee ID " +
          "instead of refusing it: " +
          `totalNet=${JSON.stringify(leaked.totalNet)} ` +
          `totalGross=${JSON.stringify(leaked.totalGross)} ` +
          `anomalies=${leaked.anomalies.length}`,
      );
    }
    expect(caught).toBeInstanceOf(DuplicateEmployeeIdsError);
    return caught as DuplicateEmployeeIdsError;
  }

  it("refuses a duplicate in the current period, naming the ID and its rows", () => {
    const err = refusalFrom([one(5000, 5000), one(5000, 5000)], [one(5000, 5000)]);

    expect(err.duplicates).toEqual([
      { externalId: "E001", currentRows: 2, previousRows: 1 },
    ]);
    expect(err.message).toContain("E001");
    expect(err.message).toContain("2 rows in the current register, 1 in the previous");
  });

  it("refuses a duplicate in the previous period only", () => {
    const err = refusalFrom([one(5000, 5000)], [one(5000, 5000), one(5000, 5000)]);

    expect(err.duplicates).toEqual([
      { externalId: "E001", currentRows: 1, previousRows: 2 },
    ]);
    expect(err.message).toContain("1 row in the current register, 2 in the previous");
  });

  it("counts all three rows when the same ID appears three times", () => {
    const err = refusalFrom(
      [one(5000, 5000), one(5000, 5000), one(5000, 5000)],
      [one(5000, 5000)],
    );

    expect(err.duplicates).toEqual([
      { externalId: "E001", currentRows: 3, previousRows: 1 },
    ]);
    expect(err.message).toContain("3 rows in the current register");
  });

  it("names every duplicated ID, in ID order", () => {
    const dup = (id: string) => emp(id, id, "Ops", { base_salary: 1000 }, 1000, 900);
    const err = refusalFrom(
      [dup("E009"), dup("E009"), dup("E002"), dup("E002")],
      [dup("E009"), dup("E002")],
    );

    expect(err.duplicates.map((d) => d.externalId)).toEqual(["E002", "E009"]);
    expect(err.message).toContain("2 employee IDs appear more than once");
  });

  it("reports +5,000.00 once the register is corrected, which is what the refusal protects", () => {
    // The payroll manager's own fix: one row for E001 carrying both payments.
    // 10,000 paid this period against 5,000 last = +5,000.00. That is the
    // figure the plan measured as 0.00, and it is reachable the moment the
    // register says what it means.
    const { summary } = runComparison([one(10_000, 10_000)], [one(5000, 5000)]);

    expect(summary.totalNet).toEqual({
      previous: 5000, current: 10_000, absolute: 5000, percentage: 100,
    });
    expect(summary.totalGross.absolute).toBe(5000);
    expect(summary.totalPayrollVariance.absolute).toBe(5000);
  });

  it("still compares a register whose IDs are unique", () => {
    const { summary } = runComparison(
      [one(5000, 5000), emp("E002", "B. Two", "Ops", { base_salary: 3000 }, 3000, 2700)],
      [one(5000, 5000), emp("E002", "B. Two", "Ops", { base_salary: 3000 }, 3000, 2700)],
    );
    expect(summary.totalNet.absolute).toBe(0);
    expect(summary.employeesAffected.total).toBe(2);
  });
});

/**
 * **A company-wide note must not hide an individual outlier.**
 *
 * One register, built so the three cases sit side by side: overtime falls for
 * four of five people, so the note's direction is `down` and its median
 * movement is 500. E1 moves with the company by an ordinary amount, E4 moves
 * the other way, and E5 moves four times the median.
 */
describe("runComparison - the company note does not silence an outlier", () => {
  /** Unambiguous, so the test does not depend on the built-in vocabulary. */
  const categoryOf = (key: string): Category => (key === "Overtime" ? "overtime" : "base_salary");

  const row = (id: string, name: string, base: number, overtime: number) =>
    emp(id, name, "Site", { "Base Pay": base, Overtime: overtime }, base + overtime, base + overtime);

  const previous = [
    row("E1", "Ana", 1000, 1000),
    row("E2", "Ben", 1000, 1000),
    row("E3", "Cal", 1000, 1000),
    row("E4", "Dia", 1000, 1000),
    row("E5", "Eli", 1000, 2500),
  ];

  const current = [
    row("E1", "Ana", 1000, 500), // down 500 — with the company, ordinary size
    row("E2", "Ben", 1000, 500), // down 500
    row("E3", "Cal", 1000, 500), // down 500
    row("E4", "Dia", 1000, 1600), // up 600 — against the company
    row("E5", "Eli", 1000, 500), // down 2000 — four times the median
  ];

  const run = () => runComparison(current, previous, { currency: "AUD", categoryOf });

  const netFlagOf = (results: ReturnType<typeof run>["results"], id: string) =>
    results
      .find((r) => r.employeeExternalId === id)!
      .anomalyFlags?.find((f) => f.type === "net_change_beyond_tolerance");

  it("raises one company note, carrying the median movement", () => {
    const { summary } = run();
    const note = summary.companyNotes.find((n) => n.component === "Overtime");

    expect(note).toBeDefined();
    expect(note!.direction).toBe("down");
    // E1, E2, E3 and E5 fell; E4 rose.
    expect(note!.employeeCount).toBe(4);
    // |−500|, |−500|, |−500|, |+600|, |−2000| -> median 500.
    expect(note!.medianAbsMove).toBe(500);
  });

  it("downgrades an ordinary movement in the company's own direction", () => {
    const flag = netFlagOf(run().results, "E1");

    expect(flag).toBeDefined();
    expect(flag!.severity).toBe("info");
    expect(flag!.description).toContain("company-wide change");
  });

  it("keeps a warning when the person moved the other way", () => {
    // Overtime fell for the company and rose tenfold for this person: the
    // keying error the old rule downgraded alongside the fall it hid behind.
    const flag = netFlagOf(run().results, "E4");

    expect(flag).toBeDefined();
    expect(flag!.severity).toBe("warning");
    expect(flag!.description).not.toContain("company-wide change");
  });

  it("keeps a warning for a movement far above the median", () => {
    const flag = netFlagOf(run().results, "E5");

    expect(flag).toBeDefined();
    expect(flag!.severity).toBe("warning");
    expect(flag!.description).not.toContain("company-wide change");
  });

  it("leaves exposure alone whichever way it goes", () => {
    // Only the severity and the sentence change. `net_change_beyond_tolerance`
    // carries no amount by design (review PR 9.3), and a downgrade must not be
    // the thing that starts inventing one.
    const { results } = run();
    for (const id of ["E1", "E4", "E5"]) {
      expect(netFlagOf(results, id)!.exposure).toBeNull();
    }
  });
});
