import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { annualRouter } from "@/server/routers/annual";
import { comparisonsRouter } from "@/server/routers/comparisons";
import { suggestColumnRole } from "@saas/payroll-core";

/**
 * **A whole payroll year through the routers, the way a customer would.**
 *
 * `au-payroll.test.ts` proves two fortnights pass the gate. This runs twelve
 * consecutive months of one company — every `checkData`, every `ingest`, every
 * consecutive `comparisons.run` and the annual summary — because that is how
 * the review in `docs/` found what it found, and none of it is reproducible
 * from a two-period fixture.
 *
 * **Two things make this file different from the other router tests.** It maps
 * the columns the way a *new customer* would: identity columns by hand, and
 * everything else through `suggestColumnRole` with **no category answers at
 * all**. And it asserts against a register whose answers are written down
 * (`samples/au-construction-fy2027/ANSWER_KEY.md`), so an assertion that moves
 * is a change in behaviour rather than a change of mind.
 *
 * **The US year is here too**, as `samples/us-biweekly-2025-2026/`: 48
 * bi-weekly registers with Gusto/ADP headings, a fictional Illinois
 * distributor, with the period of 9–22 Aug 2026 left out on purpose. What this
 * file pins of it today is the **first upload**, because that is where the
 * review found the worst failure and it needs no category answers to
 * reproduce. The rest of the US year — all 48 files, the annual summary, the
 * 47 comparisons — is PR 1's `describe.todo` at the foot of this file: PR 3
 * taught the classifier the vocabulary that lands them, and PR 3.3 and 3.4 are
 * what the comparisons across them still need.
 *
 * ## How to use this file
 *
 * Each acceptance criterion from the review is its own `it(...)`. Where today's
 * code fails one, it is `it.fails(...)` with a comment naming the PR that fixes
 * it, and that PR flips it back to `it`. The assertions in "what is true today"
 * pass now and must keep passing.
 */

const SAMPLES = path.resolve(import.meta.dirname, "../../../samples/au-construction-fy2027");

/** July 2026 to June 2027, in order. The fiscal year starts in July. */
const AU_MONTHS = [
  { file: "payroll_2026_07_july.csv", start: "2026-07-01", end: "2026-07-31" },
  { file: "payroll_2026_08_august.csv", start: "2026-08-01", end: "2026-08-31" },
  { file: "payroll_2026_09_september.csv", start: "2026-09-01", end: "2026-09-30" },
  { file: "payroll_2026_10_october.csv", start: "2026-10-01", end: "2026-10-31" },
  { file: "payroll_2026_11_november.csv", start: "2026-11-01", end: "2026-11-30" },
  { file: "payroll_2026_12_december.csv", start: "2026-12-01", end: "2026-12-31" },
  { file: "payroll_2027_01_january.csv", start: "2027-01-01", end: "2027-01-31" },
  { file: "payroll_2027_02_february.csv", start: "2027-02-01", end: "2027-02-28" },
  { file: "payroll_2027_03_march.csv", start: "2027-03-01", end: "2027-03-31" },
  // April is ingested from `corrected/`: the original carries a negative net
  // (answer key, mistake 6) and the gate refuses it, which is asserted below.
  { file: "corrected/payroll_2027_04_april_corrected.csv", start: "2027-04-01", end: "2027-04-30" },
  { file: "payroll_2027_05_may.csv", start: "2027-05-01", end: "2027-05-31" },
  { file: "payroll_2027_06_june.csv", start: "2027-06-01", end: "2027-06-30" },
] as const;

const APRIL_ORIGINAL = "payroll_2027_04_april.csv";

let ctx: TestDb;

/** Loaded once: twelve files parsed per test would dominate the run. */
const rowsByFile = new Map<string, Record<string, unknown>[]>();
const headersByFile = new Map<string, string[]>();

/** What each month's `checkData` said, keyed by file, filled during setup. */
type CheckResult = Awaited<ReturnType<ReturnType<typeof periodsCaller>["checkData"]>>;
const checks = new Map<string, CheckResult>();

/** The period ids, in month order, for the comparisons. */
const periodIds: string[] = [];

const AU_USER = "clerk_review_au";

function periodsCaller(clerkUserId: string = AU_USER) {
  return payrollPeriodsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
function annualCaller(clerkUserId: string = AU_USER) {
  return annualRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
function comparisonsCaller(clerkUserId: string = AU_USER) {
  return comparisonsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}

function load(file: string): void {
  const raw = readFileSync(path.join(SAMPLES, file), "utf8");
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headers = lines[0]!.split(",").map((h) => h.trim());
  headersByFile.set(file, headers);
  rowsByFile.set(
    file,
    lines.slice(1).map((line) => {
      const cells = line.split(",").map((c) => c.trim());
      return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]));
    }),
  );
}

const rows = (file: string) => rowsByFile.get(file)!;

const BASE = {
  mappedComponent: "",
  isEmployeeId: false,
  isEmployeeName: false,
  isDepartment: false,
  isGrossSalary: false,
  isNetSalary: false,
};

/**
 * The mapping the upload modal builds: identity by hand, then
 * `suggestColumnRole`, then the column is pay.
 *
 * **No category answers.** `checkData` and `ingest` see exactly what a company
 * uploading for the first time would send, which is the only way to measure
 * what a new customer actually gets.
 */
function mappingsFor(file: string) {
  const identity: Record<string, Partial<typeof BASE>> = {
    "Employee ID": { isEmployeeId: true },
    "Full Name": { isEmployeeName: true },
    Department: { isDepartment: true },
    "Gross Earnings": { isGrossSalary: true },
    "Net Pay": { isNetSalary: true },
  };

  return headersByFile.get(file)!.map((header) => {
    const ident = identity[header];
    if (ident) return { ...BASE, ...ident, sourceColumn: header };
    const role = suggestColumnRole(header, { australian: true });
    if (role?.kind === "snapshotField") {
      return { ...BASE, sourceColumn: header, snapshotField: role.field };
    }
    if (role?.kind === "dimension") {
      return { ...BASE, sourceColumn: header, dimensionName: role.name };
    }
    return { ...BASE, sourceColumn: header, mappedComponent: header };
  });
}

/** The register's own totals, summed from the file rather than hard-coded. */
function controlTotals(file: string) {
  const num = (v: unknown) => {
    const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let gross = 0;
  let net = 0;
  for (const row of rows(file)) {
    gross += num(row["Gross Earnings"]);
    net += num(row["Net Pay"]);
  }
  return {
    controlTotalGross: Math.round(gross * 100) / 100,
    controlTotalNet: Math.round(net * 100) / 100,
  };
}

/* ----------------------------- the US register ---------------------------- */

const US_SAMPLES = path.resolve(import.meta.dirname, "../../../samples/us-biweekly-2025-2026");
const US_USER = "clerk_review_us";

/**
 * The US files are loaded on demand rather than in the shared `beforeAll`:
 * only the first one is exercised today, and parsing 48 registers to assert
 * against one of them would dominate the run for nothing.
 */
function loadUs(file: string): void {
  const raw = readFileSync(path.join(US_SAMPLES, file), "utf8");
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headers = lines[0]!.split(",").map((h) => h.trim());
  headersByFile.set(file, headers);
  rowsByFile.set(
    file,
    lines.slice(1).map((line) => {
      const cells = line.split(",").map((c) => c.trim());
      return Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]));
    }),
  );
}

const usRows = (file: string) => rowsByFile.get(file)!;

/** The same modal logic as the AU mapping, with the US identity headings. */
function usMappingsFor(file: string) {
  const identity: Record<string, Partial<typeof BASE>> = {
    "Employee ID": { isEmployeeId: true },
    "Employee Name": { isEmployeeName: true },
    Department: { isDepartment: true },
    "Gross Pay": { isGrossSalary: true },
    "Net Pay": { isNetSalary: true },
  };

  return headersByFile.get(file)!.map((header) => {
    const ident = identity[header];
    if (ident) return { ...BASE, ...ident, sourceColumn: header };
    // `australian: false` — a US company, so the AU-only rules stay off.
    const role = suggestColumnRole(header, { australian: false });
    if (role?.kind === "snapshotField") {
      return { ...BASE, sourceColumn: header, snapshotField: role.field };
    }
    if (role?.kind === "dimension") {
      return { ...BASE, sourceColumn: header, dimensionName: role.name };
    }
    return { ...BASE, sourceColumn: header, mappedComponent: header };
  });
}

function usControlTotals(file: string) {
  const num = (v: unknown) => {
    const n = Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let gross = 0;
  let net = 0;
  for (const row of usRows(file)) {
    gross += num(row["Gross Pay"]);
    net += num(row["Net Pay"]);
  }
  return {
    controlTotalGross: Math.round(gross * 100) / 100,
    controlTotalNet: Math.round(net * 100) / 100,
  };
}

beforeAll(async () => {
  ctx = await createTestDb();

  for (const month of AU_MONTHS) load(month.file);
  load(APRIL_ORIGINAL);

  const user = await ensureUser(ctx.db, AU_USER, { email: "review-au@example.test" });

  // An Australian company reporting in AUD, on a July fiscal year. `country`
  // lives in `companies.settings`; PR 5.1 is about the two places that read the
  // currency instead of it.
  await ctx.db.execute(sql`
    UPDATE companies
       SET currency_code = 'AUD',
           settings = COALESCE(settings, '{}'::jsonb) || '{"country":"AU"}'::jsonb
     WHERE id = ${user.companyId}
  `);
  await annualCaller().setFiscalStartMonth({ month: 7 });

  for (const month of AU_MONTHS) {
    const common = {
      rows: rows(month.file),
      mappings: mappingsFor(month.file),
      currencyCode: "AUD",
      periodStart: month.start,
      periodEnd: month.end,
      ...controlTotals(month.file),
    };

    checks.set(month.file, await periodsCaller().checkData(common));

    const landed = await periodsCaller().ingest({
      ...common,
      periodType: "monthly" as const,
      filename: path.basename(month.file),
    });
    periodIds.push(landed.periodId);
  }
}, 300_000);

afterAll(async () => {
  await ctx.close();
});

/* ------------------------------------------------------------------------ */
/* What is true today, and must stay true                                     */
/* ------------------------------------------------------------------------ */

describe("the Australian year lands with no category answers", () => {
  it("accepts all twelve months", () => {
    expect(periodIds).toHaveLength(12);
    for (const month of AU_MONTHS) {
      const check = checks.get(month.file)!;
      expect(check.valid, `${month.file} was refused`).toBe(true);
      expect(check.errors, `${month.file} had row errors`).toEqual([]);
    }
  });

  /**
   * Mistake 6 in the answer key: fixed deductions taken while Tyler Whitcombe
   * was on unpaid workers' compensation, leaving a negative net. The gate is
   * what catches it, so the **original** April file is checked here while the
   * corrected one is what was ingested above.
   */
  it("refuses the original April file for a negative net", async () => {
    const check = await periodsCaller().checkData({
      rows: rows(APRIL_ORIGINAL),
      mappings: mappingsFor(APRIL_ORIGINAL),
      currencyCode: "AUD",
      periodStart: "2027-04-01",
      periodEnd: "2027-04-30",
      ...controlTotals(APRIL_ORIGINAL),
    });

    expect(check.valid).toBe(false);
    const text = JSON.stringify(check.errors);
    expect(text).toContain("QH-1030");
    expect(text).toContain("-361.33");
  });
});

describe("the Payday Super check finds the three super mistakes", () => {
  /**
   * The counts the review measured, July to June. They are the three planted
   * super mistakes arriving in sequence: QH-1045 never switched on (from
   * August), QH-1008's legacy 11.5% rate (all year), and the January pay item
   * that was never ticked for super (from January, across the site workforce).
   */
  it("reports a below-12% count per month", () => {
    const counts = AU_MONTHS.map((m) => checks.get(m.file)!.paydaySuper?.totals.below ?? -1);

    expect(counts).toEqual([1, 2, 2, 2, 2, 2, 8, 31, 31, 27, 31, 31]);
  });

  /**
   * The money, which is what the owner reads. The answer key puts the three
   * super mistakes at AUD 11,312.46 together, of which the check calls
   * 10,584.31 outright and leaves the rest resting on leave loading.
   */
  it("adds the called shortfalls to the answer key's certain figure", () => {
    const certain = AU_MONTHS.reduce(
      (sum, m) => sum + (checks.get(m.file)!.paydaySuper?.totals.shortfall ?? 0),
      0,
    );

    expect(certain).toBeCloseTo(10_584.31, 2);
  });

  /**
   * January is the month the check refuses to guess. Twenty-one people took
   * shutdown leave, and 12% of their leave loading is larger than the 33.10 the
   * new allowance is short — so whether they are short at all depends on
   * whether leave loading counts towards super. `docs/AU_PAYROLL_SPEC.md`
   * section 5.5 says it does by default; the check still reports them apart
   * rather than calling it.
   */
  it("reports January's leave-loading cases as uncertain rather than short", () => {
    const january = checks.get("payroll_2027_01_january.csv")!;
    expect(january.paydaySuper?.totals.uncertain ?? -1).toBe(21);
  });
});

describe("the annual summary for the fiscal year", () => {
  it("shows twelve actual months and raises no warnings", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    expect(summary.periods).toHaveLength(12);
    expect(summary.periods.every((p) => p.kind === "actual")).toBe(true);
    expect(summary.warnings).toEqual([]);
  });
});

describe("every consecutive pair compares", () => {
  it("runs eleven comparisons", async () => {
    for (let i = 1; i < periodIds.length; i += 1) {
      const run = await comparisonsCaller().run({
        previousPeriodId: periodIds[i - 1]!,
        currentPeriodId: periodIds[i]!,
      });
      expect(run, `pair ${i} did not produce a run`).toBeTruthy();
    }
  });
});

/* ------------------------------------------------------------------------ */
/* The United States: the first upload, which is where it breaks              */
/* ------------------------------------------------------------------------ */

/**
 * **A clean, reconciling Gusto-style register, refused on its first upload.**
 *
 * This is the review's headline finding and the whole reason PR 3 exists. The
 * file is arithmetically perfect — every row's earnings add to Gross Pay, and
 * Gross Pay minus every deduction equals Net Pay to the cent. Clarivo refuses
 * it anyway, because nine standard US columns are in no vocabulary and are
 * counted toward gross as earnings.
 *
 * The cruelty was in the second number: **zero open questions.** The wizard
 * asked only about columns on its ambiguity list, so a column the classifier
 * called `uncategorised` was silently added to gross and the admin was shown
 * dozens of row errors blaming their file. There was nothing in the screen to
 * answer.
 *
 * **PR 3 closed both halves**, and this block now asserts the fix rather than
 * the defect: 3.1 taught the classifier the US vocabulary
 * (`docs/US_PAYROLL_SPEC.md`), so the register goes in with no answers at all;
 * 3.2 gave an unreadable heading a question and a category picker, which is the
 * last test here.
 *
 * Only the first file is exercised. Landing all 48 is PR 1's `describe.todo`
 * below; writing the categories out by hand in this test would measure a
 * customer who already knows the answers, which is the opposite of the point.
 */
describe("the first US register, with no category answers", () => {
  const FIRST_US = "payroll_2024-12-29_to_2025-01-11.csv";

  /** The nine the review named, all counted toward gross today. */
  const UNRECOGNISED = [
    "Regular Earnings",
    "Employee Medicare",
    "401(k) Pre-Tax",
    "Medical Pre-Tax",
    "Dental Pre-Tax",
    "Employer Medicare",
    "Employer FUTA",
    "Employer SUTA",
    "401(k) Employer Match",
  ] as const;

  let check: CheckResult;

  beforeAll(async () => {
    loadUs(FIRST_US);

    const user = await ensureUser(ctx.db, US_USER, { email: "review-us@example.test" });
    await ctx.db.execute(sql`
      UPDATE companies
         SET currency_code = 'USD',
             settings = COALESCE(settings, '{}'::jsonb) || '{"country":"US"}'::jsonb
       WHERE id = ${user.companyId}
    `);

    check = await periodsCaller(US_USER).checkData({
      rows: usRows(FIRST_US),
      mappings: usMappingsFor(FIRST_US),
      currencyCode: "USD",
      periodStart: "2024-12-29",
      periodEnd: "2025-01-11",
      ...usControlTotals(FIRST_US),
    });
  }, 120_000);

  /**
   * PR 3.1 and 3.2. The target: a US register goes in with no answers, or asks
   * a question a payroll manager would also have to ask.
   *
   * The two assertions that stood here recorded what the review measured on
   * 30 Nov 2026 — 84 row errors, no open questions, and an error text blaming
   * the arithmetic of a file that is perfect to the cent. They were written to
   * be deleted when this landed, and this is where they were deleted. The
   * figure reproduced exactly: 42 employees breaching both identities, because
   * nine standard Gusto headings were in no vocabulary and were carried toward
   * gross as earnings — `Employee Medicare` and the two Section 125 lines among
   * them, which are deductions.
   */
  it("PR 3: is accepted with no answers, or asks at most two questions", () => {
    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);
    expect((check.openQuestions ?? []).length).toBeLessThanOrEqual(2);
  });

  /**
   * PR 3.1. Every one of these is a standard US payroll column, and each was
   * added to gross as an earning. Named individually so the PR that fixed them
   * can show which.
   */
  it("PR 3: recognises the nine standard US columns", () => {
    const placed = new Set(
      (check.openQuestions ?? []).map((q: { componentKey?: string }) => q.componentKey),
    );
    for (const column of UNRECOGNISED) {
      expect(placed.has(column), `${column} is still unrecognised`).toBe(false);
    }
    expect(check.valid).toBe(true);
  });

  /**
   * PR 3.2, and the half of it that 3.1 cannot fix.
   *
   * A vocabulary is always behind the world: another country, or an export
   * nobody here has seen, will produce a heading Clarivo cannot read. Before
   * 3.2 such a column raised **no question at all** — it was counted toward
   * gross and the admin got per-row arithmetic errors about their own
   * employees. So the first register is run again with one heading renamed to
   * something no vocabulary knows, and what comes back is the question, not a
   * verdict on the file: 42 rows, every one of which now fails identity 1 by
   * the renamed column's amount, and **no row errors**.
   */
  it("PR 3: asks about an unknown column, and blames no row for it", async () => {
    const renamed = usRows(FIRST_US).map((row) => {
      const { "Medical Pre-Tax": medical, ...rest } = row;
      return { ...rest, "Wellness Stipend": medical };
    });
    const mappings = usMappingsFor(FIRST_US).map((m) =>
      m.sourceColumn === "Medical Pre-Tax"
        ? { ...m, sourceColumn: "Wellness Stipend", mappedComponent: "Wellness Stipend" }
        : m,
    );

    const unknown = await periodsCaller(US_USER).checkData({
      rows: renamed,
      mappings,
      currencyCode: "USD",
      periodStart: "2024-12-29",
      periodEnd: "2025-01-11",
      ...usControlTotals(FIRST_US),
    });

    expect(unknown.openQuestions.map((q) => q.componentKey)).toEqual(["Wellness Stipend"]);
    expect(unknown.openQuestions[0]?.kind).toBe("unplaced");
    // The picker offers the whole model, grouped, rather than two candidates:
    // this is Clarivo admitting it cannot read a heading, not a payroll
    // question with two answers.
    expect(unknown.openQuestions[0]?.candidates.length).toBeGreaterThan(2);
    // The column's own total and a few of its values, so the admin can answer
    // without reopening the file.
    expect(unknown.openQuestions[0]?.total).toBeGreaterThan(0);
    expect(unknown.openQuestions[0]?.samples?.length).toBeGreaterThan(0);

    // The point of 3.2.4: not one error naming a row.
    expect(unknown.errors.filter((e) => e.row !== undefined)).toEqual([]);
    expect(unknown.errors).toEqual([]);
    // Said once, with the count and the column named.
    expect(unknown.warnings.map((w) => w.message).join(" ")).toContain(
      "We can't check the totals until this column is placed",
    );
  });
});

/**
 * The missing period, which is the one US finding the annual view already
 * reports. It needs the whole year ingested, so it arrives with PR 3.
 *
 * PR 1 acceptance: the slot for 9–22 Aug 2026 is `estimated` and a
 * `MISSING_PERIODS` warning is present.
 */
describe.todo("the US year, once PR 3 supplies the categories to land all 48 files");
