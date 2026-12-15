import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  planBatch,
  importableEntries,
  describeBatch,
  type BatchFileInput,
  type BatchRowResult,
} from "@/components/payroll-periods/upload-batch";

/**
 * **Review PR 12.4 item 4: several files at once.**
 *
 * The thing this must not get wrong is two files silently assigned the same
 * period — invisible in a screenshot and permanent in the database.
 */

const HEADER = ["Employee ID", "Name", "Gross", "Net"];

function file(name: string, rows = 3): BatchFileInput {
  const data = [HEADER];
  for (let i = 0; i < rows; i += 1) data.push([`E${i}`, `Person ${i}`, "1000", "800"]);
  return { name, data };
}

const US_2026 = {
  uploadedPeriods: [
    { periodType: "bi_weekly", periodStart: "2025-12-14", periodEnd: "2025-12-27" },
  ],
  payFrequency: "bi_weekly",
};

describe("planBatch", () => {
  it("reads each file's period from its own name", () => {
    const plan = planBatch(
      [
        file("payroll_2026-01-11_to_2026-01-24.csv"),
        file("payroll_2025-12-28_to_2026-01-10.csv"),
      ],
      US_2026,
    );

    expect(plan.entries).toHaveLength(2);
    // Sorted by period, not by the order the file picker returned them.
    expect(plan.entries[0]!.periodStart).toBe("2025-12-28");
    expect(plan.entries[1]!.periodStart).toBe("2026-01-11");
    for (const e of plan.entries) expect(e.basis).toBe("filename");
  });

  it("puts month-named files in payroll order, not alphabetical order", () => {
    // The whole reason a name beats the sequence: a picker returns these
    // alphabetically, which is April, February, January, March.
    const plan = planBatch(
      [
        file("payroll_2026_04_april.csv"),
        file("payroll_2026_02_february.csv"),
        file("payroll_2026_01_january.csv"),
        file("payroll_2026_03_march.csv"),
      ],
      { uploadedPeriods: [], payFrequency: "monthly" },
    );

    expect(plan.entries.map((e) => e.periodStart)).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
    ]);
  });

  it("never gives two unnamed files the same period", () => {
    // `suggestNextPeriod` alone answers "the period after the last upload" for
    // every file, so twenty rows would read identically with nothing saying
    // they collide.
    const plan = planBatch(
      [file("export-a.csv"), file("export-b.csv"), file("export-c.csv")],
      US_2026,
    );

    const starts = plan.entries.map((e) => e.periodStart);
    expect(new Set(starts).size).toBe(3);
    expect(starts).toEqual(["2025-12-28", "2026-01-11", "2026-01-25"]);
    for (const e of plan.entries) expect(e.basis).toBe("sequence");
  });

  it("steps the sequence on from the named files, not only from the history", () => {
    const plan = planBatch(
      [file("export-later.csv"), file("payroll_2025-12-28_to_2026-01-10.csv")],
      US_2026,
    );

    const named = plan.entries.find((e) => e.basis === "filename")!;
    const guessed = plan.entries.find((e) => e.basis === "sequence")!;
    expect(named.periodStart).toBe("2025-12-28");
    // Not 2025-12-28, which is what stepping on from the company history alone
    // would have produced — the same period as the named file.
    expect(guessed.periodStart).toBe("2026-01-11");
  });

  it("says so rather than inventing a period it cannot derive", () => {
    const plan = planBatch([file("export.csv")], { uploadedPeriods: [] });
    expect(plan.entries[0]!.basis).toBe("unknown");
    expect(plan.entries[0]!.periodStart).toBe("");
    // A made-up period on a row the admin may not read is worse than an empty
    // one they must.
    expect(plan.entries[0]!.basisLabel).toMatch(/enter them/i);
  });

  it("excludes a file whose columns differ, naming it", () => {
    const odd: BatchFileInput = {
      name: "different.csv",
      data: [["Staff No", "Full name", "Pay"], ["1", "A", "10"]],
    };
    const plan = planBatch(
      [file("payroll_2026-01-11_to_2026-01-24.csv"), odd],
      US_2026,
    );

    expect(plan.entries).toHaveLength(1);
    expect(plan.mismatched).toHaveLength(1);
    expect(plan.mismatched[0]!.name).toBe("different.csv");
    // One mapping cannot be right for two different header rows, and a mapping
    // applied to the wrong columns imports plausible nonsense.
    expect(plan.mismatched[0]!.detail).toContain("Staff No");
  });

  it("accepts headers that differ only by case and space", () => {
    const same: BatchFileInput = {
      name: "payroll_2026-01-25_to_2026-02-07.csv",
      data: [[" employee id ", "NAME", "Gross", "net"], ["1", "A", "10", "8"]],
    };
    const plan = planBatch(
      [file("payroll_2026-01-11_to_2026-01-24.csv"), same],
      US_2026,
    );
    expect(plan.mismatched).toEqual([]);
    expect(plan.entries).toHaveLength(2);
  });

  it("treats the same columns in a different order as a mismatch", () => {
    // The mapping is positional by the time it reaches `rowsFromData`.
    const reordered: BatchFileInput = {
      name: "payroll_2026-01-25_to_2026-02-07.csv",
      data: [["Name", "Employee ID", "Gross", "Net"], ["A", "1", "10", "8"]],
    };
    const plan = planBatch(
      [file("payroll_2026-01-11_to_2026-01-24.csv"), reordered],
      US_2026,
    );
    expect(plan.mismatched).toHaveLength(1);
  });

  it("counts rows without the header", () => {
    const plan = planBatch([file("payroll_2026-01-11_to_2026-01-24.csv", 48)], US_2026);
    expect(plan.entries[0]!.rowCount).toBe(48);
  });

  it("infers the cadence from the span when the name gives only dates", () => {
    const plan = planBatch([file("payroll_2026-10-18_to_2026-10-31.csv")], {
      uploadedPeriods: [],
      // The file's own dates are more specific than a setting describing the
      // usual case, so the declared monthly frequency does not win.
      payFrequency: "monthly",
    });
    expect(plan.entries[0]!.periodType).toBe("bi_weekly");
  });
});

describe("planBatch gaps", () => {
  it("names the fortnight missing between two US files", () => {
    const plan = planBatch(
      [
        file("payroll_2026-07-26_to_2026-08-08.csv"),
        file("payroll_2026-08-23_to_2026-09-05.csv"),
      ],
      US_2026,
    );

    expect(plan.gaps).toHaveLength(1);
    expect(plan.gaps[0]!.start).toBe("2026-08-09");
    expect(plan.gaps[0]!.end).toBe("2026-08-22");
  });

  it("reports none for a complete run", () => {
    const plan = planBatch(
      [
        file("payroll_2026-01-11_to_2026-01-24.csv"),
        file("payroll_2026-01-25_to_2026-02-07.csv"),
        file("payroll_2026-02-08_to_2026-02-21.csv"),
      ],
      US_2026,
    );
    expect(plan.gaps).toEqual([]);
  });

  it("measures nothing across mixed cadences", () => {
    // No single slot calendar to count on, so "no gaps" would be a claim
    // rather than a measurement.
    const plan = planBatch(
      [
        file("payroll_2026_01_january.csv"),
        file("payroll_2026-03-08_to_2026-03-21.csv"),
      ],
      { uploadedPeriods: [] },
    );
    expect(plan.gaps).toEqual([]);
  });

  it("measures nothing from one file", () => {
    const plan = planBatch([file("payroll_2026_01_january.csv")], { uploadedPeriods: [] });
    expect(plan.gaps).toEqual([]);
  });
});

describe("importableEntries", () => {
  const plan = planBatch(
    [
      file("payroll_2026-01-11_to_2026-01-24.csv"),
      file("payroll_2026-01-25_to_2026-02-07.csv"),
      file("payroll_2026-02-08_to_2026-02-21.csv"),
    ],
    US_2026,
  );

  it("takes the checked and unblocked, and leaves the rest", () => {
    const results: Record<string, BatchRowResult> = {
      [plan.entries[0]!.id]: { status: "ready" },
      [plan.entries[1]!.id]: { status: "blocked", message: "Net is negative" },
      [plan.entries[2]!.id]: { status: "ready" },
    };

    // A blocked file does not block the others: April of the Australian year
    // fails its check by design and the other eleven months must still land.
    const importable = importableEntries(plan.entries, results);
    expect(importable.map((e) => e.periodStart)).toEqual(["2026-01-11", "2026-02-08"]);

    expect(describeBatch(plan.entries, results)).toEqual({
      ready: 2,
      blocked: 1,
      imported: 0,
      failed: 0,
    });
  });

  it("never imports a row with no period", () => {
    const noDates = planBatch([file("export.csv")], { uploadedPeriods: [] });
    const results = { [noDates.entries[0]!.id]: { status: "ready" as const } };
    expect(importableEntries(noDates.entries, results)).toEqual([]);
  });

  it("treats an unchecked row as not importable", () => {
    expect(importableEntries(plan.entries, {})).toEqual([]);
  });
});

/* ======================================================================== */
/* Acceptance (review PR 12.4): all 22 files of 2026 in one session, with    */
/* the 22 Aug gap shown as missing between the two files either side of it.  */
/* ======================================================================== */

describe("the real 2026 US year", () => {
  const dir = resolve(__dirname, "../../../samples/us-biweekly-2025-2026");

  /**
   * The actual file names and header rows, read off disk in whatever order the
   * directory gives them — which is the closest this can get to what a file
   * picker hands the browser.
   */
  const files: BatchFileInput[] = readdirSync(dir)
    .filter((n) => n.endsWith(".csv") && n.includes("2026"))
    .map((name) => {
      const text = readFileSync(resolve(dir, name), "utf8");
      const lines = text.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim());
      return { name, data: lines.map((l) => l.split(",")) };
    });

  it("plans all 22 in payroll order with one mapping", () => {
    expect(files).toHaveLength(22);

    const plan = planBatch(files, {
      uploadedPeriods: [],
      payFrequency: "bi_weekly",
    });

    // Every file accepted: the headers match across the year, which is the
    // premise of mapping once.
    expect(plan.mismatched).toEqual([]);
    expect(plan.entries).toHaveLength(22);
    for (const e of plan.entries) expect(e.basis).toBe("filename");

    // In period order, not the order the directory listed them.
    const starts = plan.entries.map((e) => e.periodStart);
    expect(starts).toEqual([...starts].sort());
    expect(starts[0]).toBe("2025-12-28");
    expect(starts[21]).toBe("2026-11-01");

    // No two files on the same period — the failure that is invisible in a
    // screenshot and permanent in the database.
    expect(new Set(starts).size).toBe(22);
  });

  it("names 9–22 Aug 2026 as the one missing fortnight", () => {
    const plan = planBatch(files, { uploadedPeriods: [], payFrequency: "bi_weekly" });

    expect(plan.gaps).toHaveLength(1);
    expect(plan.gaps[0]!.start).toBe("2026-08-09");
    expect(plan.gaps[0]!.end).toBe("2026-08-22");

    // It sits between the two files either side of it, and both of those are
    // in the plan — a gap never removes a file.
    const names = plan.entries.map((e) => e.name);
    expect(names).toContain("payroll_2026-07-26_to_2026-08-08.csv");
    expect(names).toContain("payroll_2026-08-23_to_2026-09-05.csv");

    // The dated label, not `BW17`: a reader cannot act on a code.
    expect(plan.gaps[0]!.label).toMatch(/Aug 2026/);
  });

  it("offers every file that passes, and leaves out only the ones that do not", () => {
    const plan = planBatch(files, { uploadedPeriods: [], payFrequency: "bi_weekly" });

    const results: Record<string, BatchRowResult> = {};
    for (const e of plan.entries) results[e.id] = { status: "ready" };
    // One file fails its check, the way April of the Australian year does.
    const failing = plan.entries[8]!;
    results[failing.id] = { status: "blocked", message: "Net is negative" };

    const importable = importableEntries(plan.entries, results);
    expect(importable).toHaveLength(21);
    expect(importable.map((e) => e.name)).not.toContain(failing.name);
    expect(describeBatch(plan.entries, results)).toEqual({
      ready: 21,
      blocked: 1,
      imported: 0,
      failed: 0,
    });
  });
});
