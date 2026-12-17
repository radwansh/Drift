import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { settingsRouter } from "@/server/routers/settings";
import { annualRouter, buildInsightPayload } from "@/server/routers/annual";
import { comparisonsRouter } from "@/server/routers/comparisons";
import { aiRouter } from "@/server/routers/ai";
import { spanNoteOf } from "@/lib/pair-span-note";
import { employeeFileRouter } from "@/server/routers/employee-file";
import {
  applyScenario,
  classifyComponent,
  costPerHeadForecast,
  countWorkingDays,
  EARNING_CATEGORIES,
  flsaStatusOf,
  type DriverBridge,
  type DriverLineId,
  suggestColumnRole,
  workingDayShare,
} from "@saas/payroll-core";
import { formatMoney } from "@/components/annual/annual-utils";
import { statusSentence } from "@/components/employee-file/employee-file-text";
import { listStatus } from "@/components/employee-file/employee-columns";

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
/**
 * Review PR 5.8: the day July's register was paid. Three days after the
 * period end, which is an ordinary Australian monthly arrangement — and a
 * Monday, so the seventh business day is a clean count.
 */
const AU_JULY_PAY_DATE = "2026-08-03";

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

/** Filled by the comparison test below, read by the PR 7.1 assertions. */
const auRuns: Awaited<ReturnType<ReturnType<typeof comparisonsCaller>["run"]>>[] = [];
const auFlags: {
  pair: number;
  employeeId: string;
  type: string;
  severity: string;
  description: string;
}[] = [];

/** The same three, for the US year. */
const usPeriodIds: string[] = [];
/**
 * What each US register's `checkData` said, keyed by file (review PR 5.3).
 *
 * Filled in the same loop that ingests, and **before** each ingest — which
 * is the order the wizard runs in and the order the check needs: every US
 * statutory limit is annual, so the year-to-date figures it reads are the
 * periods already landed. Running all 48 after the fact would hand every
 * period the whole year's totals and report PO-0101 in January.
 */
const usChecks = new Map<string, CheckResult>();
const usFlags: {
  pair: number;
  employeeId: string;
  type: string;
  severity: string;
  description: string;
}[] = [];
let usSummaries: Awaited<ReturnType<ReturnType<typeof comparisonsCaller>["run"]>>[] = [];

const AU_USER = "clerk_review_au";

function periodsCaller(clerkUserId: string = AU_USER) {
  return payrollPeriodsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
function annualCaller(clerkUserId: string = AU_USER) {
  return annualRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
/** Review PR 7.3: the narrative the Dashboard reads. */
function aiCaller(clerkUserId: string = AU_USER) {
  return aiRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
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

/** Every US register, in date order — the file name carries the period. */
const US_FILES: string[] = readdirSync(US_SAMPLES)
  .filter((f) => f.endsWith(".csv"))
  .sort();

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
      /**
       * **Review PR 5.8: July alone carries a pay date.**
       *
       * These registers have no pay-date column, so the wizard's field is the
       * only route — and an admin who filled it in once and then stopped is
       * the realistic case, not a theoretical one. It gives both states in one
       * year: one period with a due date, eleven that read "not known" rather
       * than counting from the period end.
       */
      payDate: month.file === AU_MONTHS[0]?.file ? AU_JULY_PAY_DATE : null,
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

      // Kept for the PR 7.1 assertions below. `i` is the index of the
      // current period, so pair 7 is January to February 2027.
      auRuns.push(run);
      for (const r of run.results) {
        for (const f of r.anomalyFlags ?? []) {
          auFlags.push({
            pair: i,
            employeeId: r.employeeExternalId,
            type: f.type,
            severity: f.severity,
            description: f.description,
          });
        }
      }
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
 * **The whole US year, now that it goes in.**
 *
 * PR 3.1 taught the classifier the US headings, so all 48 registers land with
 * no category answers at all — which is what this ingests. PR 3.3 is the other
 * half: the comparison now asks the *company's* answers what a component is,
 * rather than the built-in vocabulary alone.
 *
 * The review measured this year at **581 `base_rate_change` warnings, 479 of
 * them "Base pay fell 100.0%"**. The assertions below are what it should be
 * instead.
 */
describe("the US year, all 48 registers", () => {
  // Declared at module scope, beside the AU stores.

  beforeAll(async () => {
    for (const file of US_FILES) {
      loadUs(file);
      const [, start, , end] = /payroll_(\d{4}-\d{2}-\d{2})(_to_)(\d{4}-\d{2}-\d{2})\.csv/.exec(
        file,
      )!;
      const common = {
        rows: usRows(file),
        mappings: usMappingsFor(file),
        currencyCode: "USD",
        periodStart: start!,
        periodEnd: end!,
        ...usControlTotals(file),
      };
      usChecks.set(file, await periodsCaller(US_USER).checkData(common));

      const landed = await periodsCaller(US_USER).ingest({
        ...common,
        periodType: "bi_weekly" as const,
        filename: file,
      });
      usPeriodIds.push(landed.periodId);
    }

    usSummaries = [];
    for (let i = 1; i < usPeriodIds.length; i += 1) {
      const run = await comparisonsCaller(US_USER).run({
        previousPeriodId: usPeriodIds[i - 1]!,
        currentPeriodId: usPeriodIds[i]!,
      });
      usSummaries.push(run);
      for (const r of run.results) {
        for (const f of r.anomalyFlags ?? []) {
          usFlags.push({
            pair: i,
            employeeId: r.employeeExternalId,
            type: f.type,
            severity: f.severity,
            description: f.description,
          });
        }
      }
    }
  }, 600_000);

  it("lands all 48 with no category answers", () => {
    expect(usPeriodIds).toHaveLength(48);
    expect(usSummaries).toHaveLength(47);
  });

  /**
   * **PR 3.3's acceptance, and then PR 5.7's.** 581 before, of which 479 said
   * "fell 100.0%". PR 3.3 — base pay read with the company's own categories —
   * took it to **six**. PR 5.7 takes those six to **none**, and that is its
   * acceptance rather than a regression:
   *
   * All six were hours- or payout-driven. With `Regular Hours` mapped, the
   * rate is `Regular Earnings ÷ Regular Hours` and none of this workforce's
   * moves by more than 10%, so there is no rate movement to report; the final-
   * pay cases are `leaving` life events (PR 6.4), which rewrite a pay-movement
   * flag into a note that explains it.
   *
   * Exact, not `<=`, so a change in either direction has to be looked at.
   */
  it("raises no base-pay warning across the 47 comparisons", () => {
    const base = usFlags.filter((f) => f.type === "base_rate_change");
    expect(base).toEqual([]);
  });

  /**
   * **PR 5.7's US acceptance.** Nobody's `Regular Earnings ÷ Regular Hours`
   * moves beyond the tolerance in either year, so no rate flag either — and
   * no duplicate-payment flag for PO-0402, whose 870.00 to 1,740.00 is exactly
   * 2x because his first period was a half period.
   */
  it("raises no rate flag and no duplicate payment anywhere in the US year", () => {
    expect(usFlags.filter((f) => f.type === "possible_duplicate_payment")).toEqual([]);

    // Named so a future change shows which employee it broke for.
    const his = usFlags.filter((f) => f.employeeId === "PO-0402");
    expect(his.map((f) => f.type)).not.toContain("possible_duplicate_payment");
  });

  it("never says a base pay fell 100%", () => {
    const hundred = usFlags.filter((f) => f.description.includes("100.0%"));
    expect(hundred).toEqual([]);
  });

  /**
   * PO-0101 is the salaried CEO. He is paid the same every period, so a base
   * movement for him is the bug and nothing else — 158 of the 479 were for
   * salaried staff like him.
   */
  it("raises no base-pay warning for the salaried CEO in any period", () => {
    const his = usFlags.filter((f) => f.employeeId === "PO-0101" && f.type === "base_rate_change");
    expect(his).toEqual([]);
  });

  /**
   * **PR 3.4's acceptance.** `Regular Hours` and `Overtime Hours` are
   * `other_quantity`, so they belong to `quantityBreakdown` and must be
   * nowhere near a chart with a currency axis.
   */
  it("keeps every hours column out of the money breakdown", () => {
    for (const [i, run] of usSummaries.entries()) {
      const money = run.summary.componentBreakdown.map((c) => c.component);
      expect(
        money.filter((c) => c.endsWith("Hours")),
        `pair ${i + 1}`,
      ).toEqual([]);
    }
  });

  it("puts the hours in the quantity breakdown instead", () => {
    const quantities = new Set(
      usSummaries.flatMap((r) => r.summary.quantityBreakdown.map((q) => q.component)),
    );
    expect(quantities.has("Regular Hours")).toBe(true);
    expect(quantities.has("Overtime Hours")).toBe(true);
  });

  /**
   * The annual view's one US finding, and the reason a period is missing from
   * the fixtures on purpose: 9–22 Aug 2026 was never uploaded.
   */
  /**
   * **PR 8.2 — what is a tax, and what is a benefit the employer chose.**
   *
   * The "Taxes and social security" KPI added *every* employer cost, so it
   * read 1,327,381.42 while the Statutory panel on the same page read
   * 893,580.69. The difference is 334,480.00 of health insurance and
   * 79,010.17 of 401(k) match — 413,490.17 of benefits counted as tax.
   *
   * Every figure below is the review's, and every one reproduced to the
   * cent on the first run.
   */
  it("separates what is compelled from what the employer chose", async () => {
    const { statutory } = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(statutory.statutoryEmployerTotal).toBeCloseTo(239_302.05, 2);
    expect(statutory.benefitsAndRetirementEmployer).toBeCloseTo(413_490.17, 2);
    expect(statutory.taxesAndSocialSecurity).toBeCloseTo(913_891.25, 2);
  });

  /**
   * The rate said 7.4% against costs that were 22.13% of gross, because the
   * total was every employer cost while the rate was employer social
   * security alone. Same numerator now.
   */
  it("rates every employer cost against gross, not social security alone", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(summary.statutory.employerOnCostRate).toBeCloseTo(22.13, 2);
    expect(summary.statutory.employerOnCostTotal).toBeCloseTo(652_792.22, 2);
  });

  /**
   * The two screens cannot disagree any more, because there is one field
   * and both read it. Asserted as the identity rather than as two numbers:
   * a figure can move, but these two must move together.
   */
  it("gives the KPI card and the Statutory panel the same number", async () => {
    const { statutory, categories } = await annualCaller(US_USER).getSummary({ year: 2026 });
    const cat = categories.byCategory;

    expect(statutory.taxesAndSocialSecurity).toBeCloseTo(
      (cat.income_tax ?? 0) +
        (cat.social_security_employee ?? 0) +
        statutory.statutoryEmployerTotal,
      2,
    );

    // And it is strictly less than the old sum, by the benefits bill.
    const oldWay =
      (cat.income_tax ?? 0) + (cat.social_security_employee ?? 0) + statutory.employerOnCostTotal;
    expect(oldWay - statutory.taxesAndSocialSecurity).toBeCloseTo(413_490.17, 2);
  });
  it("marks the period nobody uploaded as estimated, names its dates, and warns", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });

    const estimated = summary.periods.filter((p) => p.kind === "estimated");
    expect(estimated, "exactly one slot was never uploaded").toHaveLength(1);
    expect(summary.warnings.map((w) => w.code)).toContain("MISSING_PERIODS");

    /**
     * **By date now, not by count** (review PR 10 item 2).
     *
     * This read `BW17` before — a number with no dates in it anywhere on the
     * screen or in the workbook, so the one fortnight of the US year nobody
     * uploaded exported as "BW17, estimated" and a reader could not tell which
     * two weeks that was, let alone whether they still had the file. The
     * counted form is still there as `code`, for a chart axis that cannot fit
     * 26 dated labels.
     */
    const slot = estimated[0]!;
    expect(slot.start).toBe("2026-08-09");
    expect(slot.end).toBe("2026-08-22");
    expect(slot.label).toBe("9–22 Aug 2026");
    expect(slot.code).toMatch(/^BW[0-9]+$/);

    // And the warning that names it names the dates too, because the warning
    // is what a reader acts on.
    const missing = summary.warnings.find((w) => w.code === "MISSING_PERIODS");
    expect(missing?.items ?? []).toContain("9–22 Aug 2026");
  });
});

/* ======================================================================== */
/* PR 10 — a calendar month of a payroll that does not run in months        */
/*                                                                          */
/* The engine's own arithmetic is pinned in                                 */
/* `payroll-core/src/annual/monthly.test.ts`, against the US register's own  */
/* fortnight grosses. These two assert it through the routers: that the US   */
/* year's May is the review's figure once it comes out of the database with  */
/* the estimated slot in it, and that an Australian monthly year is left     */
/* exactly alone — which is the acceptance check that catches an             */
/* apportionment inventing movement where there is none.                     */
/* ======================================================================== */

describe("PR 10: calendar months", () => {
  it("leaves an Australian monthly year exactly as the register has it", async () => {
    const summary = await annualCaller(AU_USER).getSummary({ year: 2027 });
    expect(summary.periodType).toBe("monthly");

    const actual = summary.periods.filter((p) => p.kind === "actual");
    const accrual = summary.monthly.accrual.months;

    // Month for month, to the cent: a monthly payroll's accrual view is the
    // register itself. An apportionment that moved so much as a cent here
    // would be moving money between months for a company whose periods are
    // already months.
    for (const row of actual) {
      const month = accrual.find((m) => m.month === row.end.slice(0, 7));
      expect(month, `a month for ${row.label}`).toBeDefined();
      expect(month!.gross).toBeCloseTo(row.gross, 2);
      expect(month!.net).toBeCloseTo(row.net, 2);
      expect(month!.employerCosts).toBeCloseTo(row.employerCosts, 2);
      // Nothing is in flight: the period ends on the month end it belongs to.
      expect(month!.grossAccrued).toBe(0);
      expect(month!.contributions).toHaveLength(1);
    }

    // And the cash basis is the same again, because no pay date is mapped.
    expect(summary.monthly.cash.payDatesKnown).toBe(false);
    for (const month of summary.monthly.cash.months) {
      const twin = accrual.find((m) => m.month === month.month)!;
      expect(month.gross).toBeCloseTo(twin.gross, 2);
    }

    // The default statutory basis, stated on the summary rather than assumed.
    expect(summary.statutoryYearBasis).toBe("period_end");
  });

  it("reports the US year's May as what May cost, not as its three pay days", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    expect(summary.periodType).toBe("bi_weekly");

    const may = summary.monthly.accrual.months.find((m) => m.month === "2026-05")!;
    const mayCash = summary.monthly.cash.months.find((m) => m.month === "2026-05")!;

    // The review's acceptance figure, +/-1% in its words. Exact in fact: the
    // three fortnights wholly inside May plus a tenth of the one that starts
    // on 19 April, because one of that fortnight's ten weekdays is 1 May.
    expect(may.gross).toBeCloseTo(268_357.43, 2);

    // And what every screen in the product said before: the periods whose end
    // date lands in May, which is three of them.
    expect(mayCash.gross).toBeCloseTo(388_535.1, 2);
    expect(mayCash.contributions).toHaveLength(3);

    // The 49% "rise" from April only exists in the second of those.
    const aprCash = summary.monthly.cash.months.find((m) => m.month === "2026-04")!;
    expect(aprCash.gross).toBeCloseTo(260_786.19, 2);
    expect((mayCash.gross / aprCash.gross - 1) * 100).toBeGreaterThan(45);
    const aprAccrual = summary.monthly.accrual.months.find((m) => m.month === "2026-04")!;
    expect(Math.abs((may.gross / aprAccrual.gross - 1) * 100)).toBeLessThan(10);

    /**
     * The month-end accrual at 30 September: 8 of the 20 Sep – 3 Oct
     * fortnight's 10 weekdays fall on or before the 30th, and that fortnight
     * is 145,479.51 — so 116,383.61, the review's second acceptance figure.
     */
    const sep = summary.monthly.accrual.months.find((m) => m.month === "2026-09")!;
    expect(sep.grossAccrued).toBeCloseTo(116_383.61, 2);
    expect(sep.grossPaid + sep.grossAccrued).toBeCloseTo(sep.gross, 2);

    // August holds the slot nobody uploaded, so its month is not presented as
    // fact — the estimated fortnight reaches the month that contains it.
    const aug = summary.monthly.accrual.months.find((m) => m.month === "2026-08")!;
    expect(aug.kind).toBe("estimated");
  });
});

/* ======================================================================== */
/* PR 6 — headcount, joiners and leavers from employment dates              */
/*                                                                          */
/* Appended as its own blocks. Nothing above is touched: that setup is the   */
/* model (identity columns by hand, everything else through                 */
/* `suggestColumnRole`, no category answers, the corrected April file), and  */
/* every figure below is the register's own, checked against                */
/* `samples/au-construction-fy2027/README.md` and `ANSWER_KEY.md` before    */
/* any of it was coded to.                                                  */
/* ======================================================================== */

function employeeFileCaller(clerkUserId: string = AU_USER) {
  return employeeFileRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}

describe("PR 6.1: employed at the period end, and how many were paid", () => {
  /**
   * **The series the review measured, and it reproduces exactly.**
   *
   * July to June: 44, 47, 46, 48, 48, 48, 48, 50, 47, 47, 50, 49. Three of
   * those differ from the register's row count, and each difference is a final
   * pay: September has 47 rows and Darren Pike left on the 18th; March has 50
   * and the three redundancies are dated the 25th; June has 50 and Kieran Doyle
   * left on the 11th.
   */
  it("counts the employed series, not the row counts", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });
    const actual = summary.periods.filter((p) => p.kind === "actual");

    expect(actual.map((p) => p.headcount)).toEqual([
      44, 47, 46, 48, 48, 48, 48, 50, 47, 47, 50, 49,
    ]);
    // Everyone on every register was paid something, so "paid" is the row count.
    expect(actual.map((p) => p.paid)).toEqual([44, 47, 47, 48, 48, 48, 48, 50, 50, 47, 50, 50]);
  });

  it("averages 47.67, which is the turnover denominator", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });
    expect(summary.avgHeadcountYtd).toBeCloseTo(47.6667, 3);
  });

  /**
   * **The KPI card and the Employee File list now agree: 49.**
   *
   * This is the headline defect. The card led with June's row count, 50, while
   * the list counted 49 currently employed from the same rows on the same day.
   */
  it("shows 49 for June, the same as the Employee File list", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });
    const actual = summary.periods.filter((p) => p.kind === "actual");
    const june = actual[actual.length - 1];

    expect(june?.headcount).toBe(49);
    expect(june?.paid).toBe(50);

    const list = await employeeFileCaller().list({
      year: 2026,
      range: "ytd",
      scope: "currently_employed",
      pageSize: 100,
    });

    expect(list.counts.currentlyEmployed).toBe(49);
    expect(june?.headcount).toBe(list.counts.currentlyEmployed);
  });
});

describe("PR 6.2: joiners, leavers and turnover by date", () => {
  /**
   * **Five leavers, in the months they left.**
   *
   * The register holds five terminations: Darren Pike on 18 September, the
   * three March redundancies on the 25th, and Kieran Doyle on 11 June. The
   * presence diff found four, put each a month late, and missed Kieran
   * entirely — June is the last upload, so nothing follows it to be absent
   * from.
   */
  it("counts five leavers, in September, March and June", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    expect(summary.headcount.perPeriod.map((p) => p.leavers)).toEqual([
      0, 0, 1, 0, 0, 0, 0, 0, 3, 0, 0, 1,
    ]);
    expect(summary.headcount.leaverTotal).toBe(5);
    // Every one of them from a date on the row, not from an absence.
    expect(summary.headcount.perPeriod.every((p) => p.leaverBasis === "termination_date")).toBe(
      true,
    );
    expect(summary.headcount.terminationDatesMapped).toBe(true);
    expect(summary.headcount.leaversUnknownTotal).toBe(0);
  });

  it("reports turnover of 10.5%, as one figure for a complete year", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    // 5 / 47.6667 = 10.4895%, which prints as 10.5%.
    expect(summary.headcount.turnoverRate).toBeCloseTo(10.4895, 3);
    // A complete year annualises to itself, so the UI shows one figure rather
    // than "10.5% · 10.5% annualised".
    expect(summary.headcount.complete).toBe(true);
    expect(summary.headcount.annualisedTurnoverRate).toBeCloseTo(
      summary.headcount.turnoverRate ?? 0,
      6,
    );
  });

  /**
   * Joiners by hire date: three site workers on 3 August, a project engineer
   * and a scaffolder in October, two apprentices on 1 February, three on 4 May.
   * **July is 0, not "not known"** — the first period of a year reads hire
   * dates like any other.
   */
  it("counts joiners by hire date, the first period included", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    expect(summary.headcount.perPeriod.map((p) => p.joiners)).toEqual([
      0, 3, 0, 2, 0, 0, 0, 2, 0, 0, 3, 0,
    ]);
    expect(summary.headcount.joinerTotal).toBe(10);
    expect(summary.headcount.perPeriod[0]?.joiners).toBe(0);
  });

  /**
   * **QH-1018's February is an id reuse, not a rehire.** Mia Fonoti is a
   * different person from Darren Pike, so she counts as a joiner but not as
   * somebody returning.
   */
  it("separates the one recycled id from rehires", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    expect(summary.headcount.idReuseTotal).toBe(1);
    expect(summary.headcount.rehireTotal).toBe(0);
    expect(summary.headcount.perPeriod[7]?.idReuses).toBe(1);
  });
});

describe("PR 6.5: the department drill-down shows the fiscal year", () => {
  /**
   * **The drill-down read the calendar year.** `validPeriodsCte` was called
   * without the fiscal start month, so an Australian company on a July year got
   * January–December 2026: 49 employees with at most six periods each and AUD
   * 2,554,293.38, under a dialog header stating the full-year figure. All five
   * 2027 joiners were missing.
   */
  it("sums to the fiscal year's gross, not a calendar slice of it", async () => {
    const result = await annualCaller().drillDownEmployees({
      year: 2026,
      periodType: "monthly",
      currency: "AUD",
      limit: 500,
    });

    const total = result.employees.reduce((sum, e) => sum + e.gross, 0);
    expect(total).toBeCloseTo(5_279_764.71, 2);
  });

  /**
   * Period counts prove the window: Jarrah Williams was made redundant in
   * March, so he has nine of the twelve months, and Rhys Calder joined on 3
   * August, so he has eleven.
   */
  it("gives Jarrah Williams nine periods and Rhys Calder eleven", async () => {
    const result = await annualCaller().drillDownEmployees({
      year: 2026,
      periodType: "monthly",
      currency: "AUD",
      limit: 500,
    });

    const byName = new Map(result.employees.map((e) => [e.employeeName, e]));
    expect(byName.get("Jarrah Williams")?.periodCount).toBe(9);
    expect(byName.get("Rhys Calder")?.periodCount).toBe(11);
  });

  /**
   * **One row per person.** Grouping by department as well split anybody who
   * transferred into two rows, so the rows stopped summing to the year — and
   * the name came from `MAX(employee_name)`, which is the *alphabetical*
   * maximum rather than the latest.
   */
  it("lists each employee once, under their latest name", async () => {
    const result = await annualCaller().drillDownEmployees({
      year: 2026,
      periodType: "monthly",
      currency: "AUD",
      limit: 500,
    });

    const ids = result.employees.map((e) => e.employeeExternalId);
    expect(new Set(ids).size).toBe(ids.length);

    // QH-1018 is Mia Fonoti now. Alphabetically, "Darren Pike" is the maximum.
    const reused = result.employees.find((e) => e.employeeExternalId === "QH-1018");
    expect(reused?.employeeName).toBe("Mia Fonoti");
  });
});

/**
 * **An unpaid month is not a departure.**
 *
 * Last, because it mutates the register. Tyler Whitcombe (QH-1030) worked 1–2
 * April and then went off on an insurer-paid workers' compensation claim, so he
 * is in the corrected April file and this year never exercises the absence
 * path. Deleting that one row makes it: he vanishes for a month with no
 * termination date and is back in May, which the presence diff scored as one
 * leaver **plus** one joiner. The answer must stay five leavers and ten
 * joiners.
 */
describe("PR 6.2: an absence with no termination date, on the register itself", () => {
  it("still finds five leavers with QH-1030's April row deleted", async () => {
    const april = periodIds[9];
    expect(april).toBeTruthy();

    const before = await ctx.db.execute(sql`
      SELECT employee_name AS "employeeName", department, gross_salary AS "grossSalary",
             net_salary AS "netSalary", currency_code AS "currencyCode", components,
             hire_date AS "hireDate", termination_date AS "terminationDate",
             fte, dimensions
        FROM employee_snapshots
       WHERE payroll_period_id = ${april} AND employee_external_id = 'QH-1030'
    `);
    expect(before.rows).toHaveLength(1);

    await ctx.db.execute(sql`
      DELETE FROM employee_snapshots
       WHERE payroll_period_id = ${april} AND employee_external_id = 'QH-1030'
    `);

    try {
      // A different `forecastMethod` is a different memo key, so the 30-second
      // per-input memo cannot answer with a summary computed before the delete.
      const summary = await annualCaller().getSummary({
        year: 2026,
        forecastMethod: "average",
      });

      expect(summary.headcount.leaverTotal).toBe(5);
      expect(summary.headcount.joinerTotal).toBe(10);
      // April now has 46 rows, and he is still employed through it.
      expect(summary.headcount.perPeriod[9]?.notPaidPossiblyUnpaidLeave).toBe(1);
      expect(summary.headcount.perPeriod[9]?.leavers).toBe(0);
      expect(summary.headcount.perPeriod[10]?.joiners).toBe(3);
    } finally {
      const row = before.rows[0] as Record<string, unknown>;
      await ctx.db.execute(sql`
        INSERT INTO employee_snapshots
          (payroll_period_id, employee_external_id, employee_name, department,
           gross_salary, net_salary, currency_code, components, hire_date,
           termination_date, fte, dimensions)
        VALUES (${april}, 'QH-1030', ${row.employeeName}, ${row.department},
                ${row.grossSalary}, ${row.netSalary}, ${row.currencyCode},
                ${JSON.stringify(row.components)}::jsonb, ${row.hireDate},
                ${row.terminationDate}, ${row.fte},
                ${JSON.stringify(row.dimensions)}::jsonb)
      `);
    }
  });
});

describe("PR 6.3: a recycled id is two people", () => {
  /**
   * **Answer key mistake 7.** QH-1018 was Darren Pike, a labourer who resigned
   * on 18 September 2026, and is Mia Fonoti, an apprentice carpenter hired on 1
   * February 2027.
   *
   * The file called this "Rehired" and then compared the two of them: a change
   * log reading "Base rate · Ordinary Hours 3,856.19 → 2,988.77 (−22.49%)" and
   * "Labourer → Apprentice Carpenter", and a February flag blaming a 39.9% net
   * fall on "Unused Annual Leave on Termination" — which was Darren's final pay
   * set against Mia's first.
   */
  it("reads 'Mia Fonoti · hired 1 Feb 2027', and not 'Rehired'", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    expect(file.latestName).toBe("Mia Fonoti");
    expect(file.currentSpellHireDate).toBe("2027-02-01");
    expect(file.presence.status.kind).not.toBe("rehired");
    // Darren is not a prior *name* of Mia's — he is a previous holder.
    expect(file.priorNames).toEqual([]);

    /**
     * The header reads its dates off the current spell's slots, so the hire
     * date on the card is Mia's. It took the **first** slot in the range with a
     * hire date, which is Darren's July, and printed "hired 2021-04-12" above
     * her name — and the last slot with a termination date, which is his
     * resignation, as hers.
     */
    const currentSpell = file.spells[file.spells.length - 1];
    const spellSlots = file.slots.filter((s) => s.slot.index >= (currentSpell?.fromIndex ?? 0));
    expect(spellSlots.find((s) => s.hireDate !== null)?.hireDate).toBe("2027-02-01");
    expect(spellSlots.some((s) => s.terminationDate !== null)).toBe(false);
  });

  it("lists Darren Pike as a previous holder, to 18 Sep 2026", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    expect(file.spells).toHaveLength(2);
    expect(file.priorSpells).toHaveLength(1);

    const previous = file.priorSpells[0];
    expect(previous?.latestName).toBe("Darren Pike");
    expect(previous?.terminationDate).toBe("2026-09-18");
    expect(previous?.hireDate).toBe("2021-04-12");
  });

  /** Critical, because year-to-date and STP figures under one id merge two people. */
  it("raises a critical id-reuse flag naming both people and both dates", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    const flag = file.flags.find((f) => f.type === "id_reused_by_another_person");
    expect(flag?.severity).toBe("critical");
    expect(flag?.description).toBe(
      "Employee ID QH-1018 was Darren Pike until 18 Sep 2026 and is Mia Fonoti from 1 Feb 2027. " +
        "Year-to-date and STP figures under this ID merge two people.",
    );
  });

  /**
   * **Nothing is compared across the spells.** Every change-log entry and
   * every flag sits inside Mia's own run of months, so none of them can reach
   * back to September.
   */
  it("compares nothing between February and September", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    const current = file.spells[1];
    expect(current?.fromIndex).toBe(8);

    // Mia's spell starts at slot 8 (February). Nothing derived may name a
    // slot before it.
    for (const entry of file.changeLog) {
      expect(entry.toIndex, JSON.stringify(entry)).toBeGreaterThanOrEqual(8);
      if (entry.fromIndex !== null) {
        expect(entry.fromIndex, JSON.stringify(entry)).toBeGreaterThanOrEqual(8);
      }
    }
    for (const flag of file.flags) {
      if (flag.slotIndex === null) continue;
      expect(flag.slotIndex, JSON.stringify(flag)).toBeGreaterThanOrEqual(8);
    }

    /**
     * The specific entries the review named are gone.
     *
     * Asserted on the **values**, not on the entry kinds: Mia is a first-year
     * apprentice whose own rate moves during her five months, so a `base_rate`
     * entry inside her spell is a real change and must survive. What must not
     * survive is any entry carrying Darren's figures — his 3,856.19 base, his
     * name, or his job title.
     */
    const serialised =
      JSON.stringify(file.changeLog) +
      // Every flag **except** the id-reuse one, which exists precisely to name
      // the previous holder and is the one thing allowed across the boundary.
      JSON.stringify(file.flags.filter((f) => f.type !== "id_reused_by_another_person"));

    expect(serialised).not.toContain("Darren");
    expect(serialised).not.toContain("3856.19");
    expect(serialised).not.toContain("Labourer");
    // His final pay is a termination component, so if anything reached across
    // the boundary it would be this.
    expect(serialised).not.toContain("Unused Annual Leave on Termination");
  });

  it("counts averages and tenure on the current spell only", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    // Mia was paid February to June: five slots, not the id's eight.
    expect(file.kpis.coverage.paid).toBe(5);

    const average = file.kpis.averageGrossPerPaidPeriod;
    expect(average.ok).toBe(true);
    if (average.ok) {
      // Darren's final pay of 7,000-odd would pull this up if it were included.
      expect(average.value.periods).toBeLessThanOrEqual(5);
    }

    // Tenure is Mia's, from 1 February — not Darren's from 2021.
    expect(file.presence.tenureMonths).toBeLessThanOrEqual(5);
  });

  /** Spells are computed from rows the file already loads, not a new query. */
  it("stays within the 3-round-trip budget", async () => {
    ctx.resetRoundTrips();
    await employeeFileCaller().get({ externalId: "QH-1018", year: 2026, range: "ytd" });
    expect(ctx.roundTrips()).toBe(3);
  });
});

describe("PR 6.4: leaving and first full period, said as life events", () => {
  /** Run one consecutive pair and return its comparison. */
  async function pairAt(index: number) {
    const previous = periodIds[index - 1];
    const current = periodIds[index];
    expect(previous && current).toBeTruthy();
    return comparisonsCaller().run({
      previousPeriodId: previous!,
      currentPeriodId: current!,
    });
  }

  /**
   * **February to March 2027: three people left, and none of them is a
   * warning.** Jarrah Williams, Sione Tupou and Samuel Ng were made redundant
   * on 25 March, paid notice and unused leave. Their nets move by tens of
   * percent, which the comparison reported the same way it reports mistake 4 —
   * a rate keyed as 64.50 instead of 46.50.
   */
  it("reports three leaving in Feb→Mar, with no warning on any of them", async () => {
    const { summary, results } = await pairAt(8);

    expect(summary.leftByDate).toBe(3);
    expect(summary.lifeEvents.leaving).toBe(3);

    const leaving = results.filter((r) => r.lifeEvent === "leaving");
    expect(leaving.map((r) => r.employeeName).sort()).toEqual([
      "Jarrah Williams",
      "Samuel Ng",
      "Sione Tupou",
    ]);

    for (const person of leaving) {
      const severities = (person.anomalyFlags ?? []).map((f) => f.severity);
      expect(
        severities,
        `${person.employeeName}: ${JSON.stringify(person.anomalyFlags)}`,
      ).not.toContain("warning");
      expect(severities, person.employeeName).not.toContain("critical");
    }

    // And the note explains the movement rather than reporting it.
    const note = (leaving[0]?.anomalyFlags ?? []).find(
      (f) => f.type === "net_change_beyond_tolerance",
    );
    if (note) {
      expect(note.severity).toBe("info");
      expect(note.description).toMatch(/Final pay includes/);
    }
  });

  /**
   * **May to June 2027: one leaving.** Kieran Doyle resigned on 11 June, and
   * "Departed" was 0 — June is the last upload, so presence had nothing to
   * compare against.
   */
  it("reports one leaving in May→Jun, where departed was 0", async () => {
    const { summary, results } = await pairAt(11);

    expect(summary.leftByDate).toBe(1);
    expect(summary.departedEmployees).toBe(0);

    const leaving = results.filter((r) => r.lifeEvent === "leaving");
    expect(leaving.map((r) => r.employeeName)).toEqual(["Kieran Doyle"]);
  });

  /**
   * **October to November 2026: two first full periods.** Ella Whitford
   * started on 6 October and Nathan Bose on 12 October, so November is their
   * first whole month — up 15.8% and 46.7%, and neither is a mistake.
   */
  it("reports two first full periods in Oct→Nov", async () => {
    const { summary, results } = await pairAt(4);

    expect(summary.lifeEvents.firstFullPeriod).toBe(2);

    const first = results.filter((r) => r.lifeEvent === "first_full_period");
    expect(first.map((r) => r.employeeName).sort()).toEqual(["Ella Whitford", "Nathan Bose"]);

    for (const person of first) {
      const movement = (person.anomalyFlags ?? []).find(
        (f) => f.type === "net_change_beyond_tolerance",
      );
      if (movement) expect(movement.severity).toBe("info");
    }
  });

  /**
   * **The five statuses are unchanged**, which is the point of keeping the
   * life events separate: `status` is a stored column and the distribution's
   * buckets, and a leaver is still whatever their pay movement makes them.
   */
  it("leaves the five statuses alone", async () => {
    const { results } = await pairAt(8);

    const statuses = new Set(results.map((r) => r.status));
    for (const status of statuses) {
      expect(["unchanged", "increased", "decreased", "new", "departed"]).toContain(status);
    }

    const jarrah = results.find((r) => r.employeeName === "Jarrah Williams");
    expect(jarrah?.lifeEvent).toBe("leaving");
    // Still in March's register, so not "departed".
    expect(jarrah?.status).not.toBe("departed");
  });

  /**
   * **Mistake 4 is still a warning.** Ethan Marsh's rate was keyed as 64.50
   * instead of 46.50 for November and December. He is not leaving and not
   * starting, so nothing about him is downgraded — which is the test that the
   * downgrade is per flag and per life event rather than blanket.
   */
  it("still raises Ethan Marsh's keyed rate as a warning in Oct→Nov", async () => {
    const { results } = await pairAt(4);

    const ethan = results.find((r) => r.employeeName === "Ethan Marsh");
    expect(ethan?.lifeEvent).toBeNull();
    const severities = (ethan?.anomalyFlags ?? []).map((f) => f.severity);
    expect(severities).toContain("warning");
  });

  /**
   * **The one review figure for this PR that does not reproduce.**
   *
   * The review asks that the Jan→Feb 2027 comparison show QH-1018 as an id
   * reuse rather than "new". It cannot, and the answer key says why itself:
   * "In the month-to-month comparisons this looks like an ordinary new
   * starter." Darren Pike's last row is September, so QH-1018 is **absent from
   * October, November, December and January**. A comparison of two registers
   * sees no row on the previous side — the same thing it sees for a genuine
   * new starter — and the evidence that distinguishes them is four months
   * earlier, outside both inputs.
   *
   * Inferring it would mean reading the id's whole history inside a pairwise
   * comparison, which is the Employee File's job and is where the critical
   * flag above is raised. What the comparison *can* do is catch a reuse inside
   * one consecutive pair, where both rows are present and the name and hire
   * date both differ; `packages/payroll-core/src/life-events.test.ts` pins
   * that, and this test records the gap rather than hiding it.
   */
  it("cannot see QH-1018's reuse in Jan→Feb, because January has no row for it", async () => {
    const { results } = await pairAt(7);

    const reused = results.find((r) => r.employeeExternalId === "QH-1018");
    expect(reused?.employeeName).toBe("Mia Fonoti");
    expect(reused?.previousNet).toBeNull();
    expect(reused?.status).toBe("new");
    // Her hire date is in February, so she reads as a joiner by date — which
    // is true of her, and says nothing about the id's previous holder.
    expect(reused?.joinedInPeriod).toBe(true);
    expect(reused?.lifeEvent).toBeNull();

    // The Employee File is where the reuse is caught.
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });
    expect(file.flags.some((f) => f.type === "id_reused_by_another_person")).toBe(true);
  });
});

/**
 * **PR 3.3 proper: an answer the vocabulary cannot give.**
 *
 * The US year above does not exercise this, and saying so matters. It uploads
 * with **no category answers**, so `component_categories` is empty and there is
 * nothing for the comparison to honour — its 581 → 6 improvement came from PR
 * 3.1 teaching the classifier the US headings, not from this change. Measured:
 * disabling the `categoryOf` pass-through leaves that year at 6 either way.
 *
 * What 3.3 fixes is the case the vocabulary will never cover, whatever is added
 * to `classify.ts` — a company's own pay item, answered once in the wizard. The
 * upload gate and the annual engine have always honoured that answer. The
 * comparison did not.
 */
describe("PR 3.3: the comparison honours an answer only the company could give", () => {
  const USER = "clerk_saved_categories";
  const HEADING = "Wellness Stipend";

  /** Two periods where the whole of someone's pay is the unknown heading. */
  const sheet = (amount: number) => {
    const row = {
      "Employee ID": "E1",
      "Employee Name": "Dana Okafor",
      Department: "Operations",
      [HEADING]: String(amount),
      "Gross Pay": String(amount),
      "Net Pay": String(amount),
    };
    return {
      rows: [row],
      mappings: [
        { ...BASE, sourceColumn: "Employee ID", isEmployeeId: true },
        { ...BASE, sourceColumn: "Employee Name", isEmployeeName: true },
        { ...BASE, sourceColumn: "Department", isDepartment: true },
        { ...BASE, sourceColumn: "Gross Pay", isGrossSalary: true },
        { ...BASE, sourceColumn: "Net Pay", isNetSalary: true },
        { ...BASE, sourceColumn: HEADING, mappedComponent: HEADING },
      ],
      currencyCode: "USD",
    };
  };

  let flagTypes: string[] = [];

  beforeAll(async () => {
    const user = await ensureUser(ctx.db, USER, { email: "saved-cat@example.test" });

    // The vocabulary genuinely does not know it — the premise of the test.
    expect(classifyComponent(HEADING)).toBe("uncategorised");

    // The answer a payroll admin gives in the wizard, stored the way
    // `saveResolvedCategories` stores it.
    await ctx.db.execute(sql`
      INSERT INTO component_categories (company_id, component_key, category)
      VALUES (${user.companyId}, ${HEADING}, 'base_salary')
    `);

    const first = await periodsCaller(USER).ingest({
      ...sheet(4000),
      periodType: "monthly" as const,
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      filename: "jan.csv",
    });
    const second = await periodsCaller(USER).ingest({
      ...sheet(6000),
      periodType: "monthly" as const,
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      filename: "feb.csv",
    });

    const run = await comparisonsCaller(USER).run({
      previousPeriodId: first.periodId,
      currentPeriodId: second.periodId,
    });
    flagTypes = (run.results[0]?.anomalyFlags ?? []).map((f) => f.type);
  }, 120_000);

  /**
   * A 50% rise in the one thing this employee is paid. Without the saved
   * answer the detector sees no base pay on either side and reports no base
   * movement at all — the silence that let 479 "fell 100.0%" warnings be the
   * *other* half of the same bug.
   */
  it("reports the base movement, because the company said it is base pay", () => {
    expect(flagTypes).toContain("base_rate_change");
  });
});

function usSummariesWithNote(component: string) {
  return usSummaries
    .flatMap((r) => r.summary.companyNotes)
    .filter((n) => n.component === component);
}

/**
 * **PR 7.1 — variable pay is not an anomaly every period.**
 *
 * The US sales team is paid commission monthly on a fortnightly payroll, so
 * their net swings every other period by design. The review measured **345**
 * `net_change_beyond_tolerance` warnings across the 47 comparisons, of which
 * 320 were at least 80% explained by bonus and commission. A payroll manager
 * stops reading a list that fires every fortnight.
 */
describe("PR 7.1: a movement explained by variable pay is a note, not a warning", () => {
  const usNet = () => usFlags.filter((f) => f.type === "net_change_beyond_tolerance");

  it("cuts the US net-change warnings from 345 to no more than 25", () => {
    const warnings = usNet().filter((f) => f.severity === "warning");
    expect(warnings.length).toBeLessThanOrEqual(25);
  });

  /**
   * They are not deleted. A reader who wants the whole picture still has
   * every movement; what changed is which ones demand attention.
   */
  it("keeps them as info notes rather than dropping them", () => {
    expect(usNet().filter((f) => f.severity === "info").length).toBeGreaterThan(200);
  });

  it("says why, naming the component that moved", () => {
    const note = usNet().find((f) => f.severity === "info");
    expect(note?.description).toMatch(/Variable pay moves between periods|company-wide change/);
  });

  /**
   * The annual bonus: paid to everybody, so it is one event. It is also
   * larger than any commission in the six periods before it, which is why
   * the spike guard escalated it back to a warning for all 43 and why the
   * company-level roll-up is what finally quiets it.
   */
  it("raises one company-level note for the annual bonus, not one per person", () => {
    const bonusRuns = usSummariesWithNote("Bonus");
    expect(bonusRuns.length).toBeGreaterThanOrEqual(2);

    for (const note of bonusRuns) {
      expect(note.employeeCount).toBeGreaterThan(note.comparedCount / 2);
    }
  });
});

/**
 * **The AU year must not go quiet.** Two of the planted mistakes are net
 * movements, and neither is variable pay — they must still be warnings.
 */
describe("PR 7.1: the real Australian problems are still warnings", () => {
  /** Mistake 5: a month's salary paid twice, January to February 2027. */
  it("still warns about the doubled salary", () => {
    const his = auFlags.filter((f) => f.employeeId === "QH-1004" && f.pair === 7);
    expect(his.some((f) => f.severity === "warning" || f.severity === "critical")).toBe(true);
  });

  /** Tyler Whitcombe returning from unpaid workers' compensation. */
  it("still warns about the return from leave", () => {
    const his = auFlags.filter((f) => f.employeeId === "QH-1030" && f.pair === 10);
    expect(his.some((f) => f.severity === "warning" || f.severity === "critical")).toBe(true);
  });

  /** Nothing in the AU year is variable pay, so nothing is rolled up to info. */
  it("does not silence a movement that no bonus explains", () => {
    const auNet = auFlags.filter((f) => f.type === "net_change_beyond_tolerance");
    expect(auNet.filter((f) => f.severity === "warning").length).toBeGreaterThan(0);
  });
});

/* ======================================================================== */
/* PR 8.1 — recurring pay that is not paid every period                     */
/*                                                                          */
/* `splitRunRate` tested for spikes per **category** against the median of   */
/* the other periods. US commission is paid on the first pay date of each    */
/* month — 11 of the 22 uploaded periods of 2026 — so for every one of those */
/* eleven the median of the others is 0, and 0 x 3 is a bar any payment      */
/* clears. Every payment was called a one-off: 184,697.82 excluded, 100% of  */
/* bonus and commission, where the only real one-off was the March bonus.    */
/* ======================================================================== */

describe("PR 8.1: a one-off is decided per column, not per category", () => {
  /**
   * The review's figure, to the cent: the Bonus column (80,090.00, paid
   * twice in the year) and Retro Pay (4,261.20) are one-offs; the Commission
   * column, paid every month, is not.
   */
  it("excludes the bonus and the retro pay, and nothing else", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const { oneOffsExcluded } = summary;

    expect(oneOffsExcluded.total).toBeCloseTo(84_351.2, 2);
    expect(oneOffsExcluded.byKey.map((o) => o.key).sort()).toEqual(["Bonus", "Retro Pay"]);
    expect(oneOffsExcluded.byKey.find((o) => o.key === "Bonus")?.amount).toBeCloseTo(80_090.0, 2);
    expect(oneOffsExcluded.byKey.find((o) => o.key === "Retro Pay")?.amount).toBeCloseTo(
      4_261.2,
      2,
    );

    // Not 184,697.82, and not any part of the commission.
    expect(oneOffsExcluded.total).toBeLessThan(100_000);
  });

  /**
   * **Placed, not smeared.** The spread reading charges 4,754.90 of commission
   * to each of the three remaining slots; the company pays about 9,509.80
   * once, on the first pay date of December. The mean of the eleven payments
   * is 9,509.80, which is the review's own figure for the band 7,000-10,600.
   */
  it("forecasts one commission payment, not a third of one in every period", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });

    const projected = summary.categoryForecast.bonus_commission ?? 0;
    expect(projected).toBeGreaterThan(7_000);
    expect(projected).toBeLessThan(10_600);
  });

  /**
   * The exclusion is now disclosed twice: a headline warning above 2% of
   * year-to-date gross, and the assumption sentence on every cut. US 2026
   * excludes 2.9%, so both fire, and both name the columns.
   */
  it("names the columns it held back", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });

    const warning = summary.warnings.find((w) => w.code === "ONE_OFFS_MATERIAL");
    expect(warning, "2.9% of gross is over the 2% threshold").toBeDefined();
    expect(warning!.items).toContain("Bonus");
    expect(warning!.items).toContain("Retro Pay");
    expect(warning!.severity).toBe("info");

    const assumptions = summary.assumptions.join(" ");
    expect(assumptions).toContain("not projected forward");
    expect(assumptions).toContain("Bonus");
  });

  /**
   * **The AU February cut is the case the thresholds disagree about**, and it
   * is recorded rather than tuned away. The engine holds back 25,765.71 of
   * November overtime — the review's figure, reproduced — which is 0.83% of
   * the 3,434,133.68 paid by February, so the 2% warning correctly does not
   * fire. The review's acceptance ("overtime is not excluded unless a warning
   * names it") is met by the assumption sentence, which carries no threshold
   * and now names the two overtime columns rather than the category.
   *
   * Asserted on the full AU year, where there is nothing to forecast and so
   * nothing to exclude: the invariant that holds at every cut is that an
   * exclusion is never silent.
   */
  it("never excludes anything silently", async () => {
    const summary = await annualCaller().getSummary({ year: 2026 });

    if (summary.oneOffsExcluded.total === 0) {
      expect(summary.assumptions.join(" ")).not.toContain("One-offs in");
      expect(summary.warnings.map((w) => w.code)).not.toContain("ONE_OFFS_MATERIAL");
      return;
    }
    const named = summary.oneOffsExcluded.byKey.map((o) => o.key);
    expect(named.length).toBeGreaterThan(0);
    expect(summary.assumptions.join(" ")).toContain(named[0]!);
  });

  /**
   * Step 4: a line that swings by more than a quarter of its own level period
   * to period gets last year's seasonality offered beside the run rate. US
   * commission and bonus both qualify; the figure is a second opinion and
   * moves no total, so the bridge is asserted unchanged against the 8.2 run.
   */
  it("offers last year beside the run rate for the lines that move", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(
      summary.forecastAlternative,
      "2025 is uploaded, so prior year is available",
    ).not.toBeNull();
    expect(summary.forecastAlternative!.method).toBe("prior_year");
    expect(summary.forecastAlternative!.categories).toContain("bonus_commission");
    // It is an offer, not a substitution: the chosen method is still run rate.
    expect(summary.forecastMethod).toBe("run_rate");
    expect(summary.statutory.taxesAndSocialSecurity).toBeCloseTo(913_891.25, 2);
  });
});

/* ======================================================================== */
/* PR 8.3 — budget phasing, budget-to-date and an honest "used" bar         */
/* ======================================================================== */

describe("PR 8.3: the budget has a to-date position, on one population", () => {
  /** The editor role the budget write needs; the US company's owner has it. */
  async function setUsBudget(
    amount: number | null,
    basis: "gross" | "employer_cost" | "net" = "employer_cost",
    mode: "pay_periods" | "prior_year" | "custom" = "pay_periods",
    phasing?: { month: number; amount: number }[],
  ) {
    await annualCaller(US_USER).setBudget({
      year: 2026,
      currency: "USD",
      amount,
      basis,
      mode,
      ...(phasing ? { phasing } : {}),
    });
  }

  /**
   * **The bug the bar had.** `used` was `bridge.actual` — the uploaded periods
   * only — over the budget, while `elapsed` counted every row that is not a
   * forecast, which includes the 22 August slot nobody uploaded and the engine
   * estimated at 152,681.76. With a budget equal to the year's true cost that
   * read 85.0% used against 88.5% elapsed: an apparent underspend of one whole
   * period, in a year that is on plan.
   */
  it("measures used and elapsed over the same periods", async () => {
    await setUsBudget(4_238_187.84);
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const budget = summary.budget;

    expect(budget).not.toBeNull();
    expect(budget!.used! * 100).toBeCloseTo(88.6, 1);
    expect(budget!.elapsed * 100).toBeCloseTo(88.5, 1);

    // Within a tenth of a period of each other, where it was a whole period out.
    expect(Math.abs(budget!.used! - budget!.elapsed) * 26).toBeLessThan(0.1);
  });

  /**
   * Budget-to-date is the phasing summed over the **elapsed slots**: 23 of 26,
   * being the 22 uploaded plus the one estimated. 4,200,000 x 23/26 is
   * 3,715,384.62, which is the review's figure to the cent.
   *
   * **The review's year-to-date figure is 795.79 away from the product's, and
   * the difference is the review's, not a defect.** It gives "actual including
   * the 22 Aug estimate" as 3,754,992.40, which is the 3,602,310.64 of
   * uploaded total employment cost — reproduced here to the cent — plus
   * **152,681.76**, the figure the same document gives for what that register
   * actually came to. Clarivo does not have that register: nobody uploaded it,
   * and the whole point of an estimated slot is that the engine projects it.
   * The projection is 153,477.55 on a gross of 125,138.76 — and 125,138.76 is
   * the review's own figure for the estimate, to the cent, so the two agree
   * about the estimate and differ about whether the year to date may contain a
   * number the product cannot see.
   *
   * So this asserts the product's figure, 3,755,788.19, and records the
   * estimate's error against the truth: 795.79, or 0.52% of one period, which
   * is the forecast being good rather than the budget being wrong.
   */
  it("sums the phasing to the elapsed slots, and says how far over", async () => {
    await setUsBudget(4_200_000);
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const budget = summary.budget!;

    expect(budget.toDate).toBeCloseTo(3_715_384.62, 2);
    expect(summary.bridge.actual.totalEmploymentCost).toBeCloseTo(3_602_310.64, 2);
    expect(budget.elapsedActual).toBeCloseTo(3_755_788.19, 2);
    expect(budget.varianceToDate).toBeCloseTo(40_403.57, 2);
    expect(budget.varianceToDate).toBeCloseTo(budget.elapsedActual - budget.toDate, 2);

    // The estimate, against what that register in fact came to.
    const TRUE_MISSING_PERIOD = 152_681.76;
    const estimated = budget.elapsedActual - summary.bridge.actual.totalEmploymentCost;
    expect(estimated).toBeCloseTo(153_477.55, 2);
    expect(Math.abs(estimated - TRUE_MISSING_PERIOD) / TRUE_MISSING_PERIOD).toBeLessThan(0.01);
  });

  /**
   * The default shape is the number of pay periods in each month, which is
   * arithmetic rather than a judgement: a month with three pay dates carries
   * three periods' worth. The twelve figures are reported for the card and the
   * workbook, and they add up to the annual amount.
   */
  it("phases by pay periods, and the months add up to the year", async () => {
    await setUsBudget(4_200_000);
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const budget = summary.budget!;

    expect(budget.mode).toBe("pay_periods");
    expect(budget.phasing).toHaveLength(12);
    const total = budget.phasing.reduce((a, m) => a + m.amount, 0);
    expect(total).toBeCloseTo(4_200_000, 0);

    // A three-pay-date month is half again as large as a two-pay-date one.
    const largest = Math.max(...budget.phasing.map((m) => m.amount));
    const smallest = Math.min(...budget.phasing.map((m) => m.amount));
    expect(largest / smallest).toBeCloseTo(1.5, 1);
  });

  /** A stored monthly shape is used, and the mode comes back as it was saved. */
  it("uses a monthly shape when the company gives one", async () => {
    const phasing = Array.from({ length: 12 }, (_, i) => ({
      month: i + 1,
      // December double-weighted, everything else flat.
      amount: i === 11 ? 200 : 100,
    }));
    await setUsBudget(4_200_000, "employer_cost", "custom", phasing);
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const budget = summary.budget!;

    expect(budget.mode).toBe("custom");
    const dec = budget.phasing.find((m) => m.month === 12)!.amount;
    const nov = budget.phasing.find((m) => m.month === 11)!.amount;
    expect(dec).toBeGreaterThan(nov);
    // December is back-weighted, so less of the year is spent by November.
    expect(budget.toDate).toBeLessThan(3_715_384.62);
  });

  /** Removing the budget removes the whole comparison, rather than zeroing it. */
  it("reports no budget when none is set", async () => {
    await setUsBudget(null);
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    expect(summary.budget).toBeNull();
  });
});

/**
 * The budget was in neither the workbook nor the written insights: it existed
 * only inside one React component, so a board pack built from the export could
 * not say whether the year was on plan.
 */
describe("PR 8.3: the budget reaches the workbook", () => {
  it("adds a Budget sheet, with the phasing that was used", async () => {
    await annualCaller(US_USER).setBudget({
      year: 2026,
      currency: "USD",
      amount: 4_200_000,
      basis: "employer_cost",
      mode: "pay_periods",
    });

    const result = await annualCaller(US_USER).exportWorkbook({ year: 2026 });
    expect(result.sheets).toContain("Budget");

    const wb = XLSX.read(Buffer.from(result.base64, "base64"), { type: "buffer" });
    expect(wb.SheetNames).toContain("Budget");

    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Budget!, { header: 1 });
    const flat = rows.map((r) => (r as unknown[])[0]);
    expect(flat).toContain("Budget to date");
    expect(flat).toContain("Year to date vs budget");
    // Twelve months, labelled rather than numbered.
    expect(flat).toContain("Jan");
    expect(flat).toContain("Dec");

    const toDate = rows.find((r) => (r as unknown[])[0] === "Budget to date") as
      | [string, number]
      | undefined;
    expect(toDate?.[1]).toBeCloseTo(3_715_384.62, 2);

    await annualCaller(US_USER).setBudget({
      year: 2026,
      currency: "USD",
      amount: null,
      basis: "employer_cost",
      mode: "pay_periods",
    });
    const without = await annualCaller(US_USER).exportWorkbook({ year: 2026 });
    expect(without.sheets).not.toContain("Budget");
  });
});

/* ======================================================================== */
/* PR 8.4 — the year-on-year and per-head figures that were already there   */
/* ======================================================================== */

describe("PR 8.4: cost per head is a whole-year figure against a whole-year peer", () => {
  /**
   * **The comparison the column invited.** `costPerHead` was cost *to date*
   * over average heads, in a row beside a column headed "Full year": US
   * Warehouse 2026 read 56,446.93 for 22 of 26 periods against 2025's
   * full-year 66,271.46, which looks like a 14.8% fall in what a warehouse
   * employee costs. It is flat.
   *
   * The review's annualised figure is 66,017 and this engine says 66,208.38 —
   * 0.28% apart, which is the review rounding somewhere in its own working.
   * Its figure implies 18.28 heads against the 18.23 the card itself shows,
   * and a cost per head that disagreed with the headcount printed beside it
   * would be a worse bug than the one being fixed. Both figures make the
   * point the review asks for: against last year's 66,271.46 this is flat,
   * not -14.8%.
   */
  it("annualises the department cost before dividing by heads", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const warehouse = summary.departments.find((d) => d.department === "Warehouse");

    expect(warehouse).toBeDefined();
    expect(warehouse!.costPerHeadYtd).toBeCloseTo(56_446.93, 2);
    expect(warehouse!.costPerHeadFullYear).toBeCloseTo(66_208.38, 2);

    /**
     * The identity, so the two figures on screen cannot drift apart. Relative
     * rather than to the cent: the engine divides by the unrounded average
     * while `avgHeadcount` is published to two decimals, so re-deriving from
     * the printed figure is 0.015% out. Rounding a headcount for display is
     * unavoidable; the figures still have to agree to within it.
     */
    const reDerived = warehouse!.fullYear / warehouse!.avgHeadcount;
    expect(
      Math.abs(warehouse!.costPerHeadFullYear - reDerived) / warehouse!.costPerHeadFullYear,
    ).toBeLessThan(0.001);

    // Against last year's full-year 66,271.46: flat, not a 14.8% fall.
    const vsLastYear = (warehouse!.costPerHeadFullYear / 66_271.46 - 1) * 100;
    expect(Math.abs(vsLastYear)).toBeLessThan(1);
    const asItRead = (warehouse!.costPerHeadYtd / 66_271.46 - 1) * 100;
    expect(asItRead).toBeCloseTo(-14.8, 1);
  });

  /**
   * Employer cost and cost per head were computed in `yoy.ts` and shown
   * nowhere. Cost per head is the one a board asks about, because it
   * separates "we are paying more people" from "people are costing more": US
   * 2026 is +4.38% gross and +4.19% per head on 0.21% **fewer** people, so
   * the rise is not headcount.
   */
  it("carries total employment cost, employer cost and cost per head", async () => {
    const { yoy } = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(yoy.available).toBe(true);
    expect(yoy.changePct.costPerHead).toBeCloseTo(4.19, 2);
    expect(yoy.changePct.employerCost).toBeCloseTo(2.19, 2);
    expect(yoy.changePct.headcount).toBeLessThan(0);

    // Total employment cost is gross plus employer cost, in both years.
    expect(yoy.current.totalEmploymentCost).toBeCloseTo(
      yoy.current.gross + yoy.current.employerCost,
      2,
    );
    expect(yoy.previous.totalEmploymentCost).toBeCloseTo(3_464_576.97, 2);
    expect(yoy.current.totalEmploymentCost).toBeCloseTo(3_602_310.64, 2);
  });

  /** Both per-head figures reach the workbook, each with its period named. */
  it("exports both per-head figures", async () => {
    const result = await annualCaller(US_USER).exportWorkbook({ year: 2026 });
    const wb = XLSX.read(Buffer.from(result.base64, "base64"), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets.Departments!, { header: 1 });
    const header = rows[0] as string[];

    expect(header).toContain("Cost per head");
    expect(header).toContain("Cost per head (year to date)");

    const yoyRows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Year on year"]!, {
      header: 1,
    });
    expect(yoyRows.map((r) => (r as unknown[])[0])).toContain(
      "Total employment cost (like for like)",
    );
  });
});

/* ======================================================================== */
/* PR 8.5 — a scenario changes the future, and prints its amounts           */
/* ======================================================================== */

describe("PR 8.5: a scenario changes the future only", () => {
  /**
   * **The slot it was changing had already happened.** `scenario.ts` treated
   * `estimated` and `missing` as changeable alongside `forecast`, and both are
   * *past* slots: `estimated` is a period the company ran that nobody uploaded.
   * US 2026 is 26 bi-weekly slots — 22 actual, the 9-22 Aug register estimated
   * at slot 17, and three forecast — so "+2 people from period 17" charged two
   * hires to August as well, a decision taken in December changing what August
   * cost. It reported 23,723.95 of extra gross where the three periods a hire
   * can actually start in come to 17,903.54.
   */
  it("leaves the estimated period alone and charges the three forecast ones", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const result = applyScenario(summary, {
      headcountChange: { fromSlotIndex: 17, people: 2 },
    });

    // Slot 17 is the register nobody uploaded, and it is past.
    expect(summary.periods[16]!.kind).toBe("estimated");
    const august = result.periods[16]!;
    expect(august.scenarioGross).toBe(august.baselineGross);

    const moved = result.periods.filter((r) => r.scenarioGross !== r.baselineGross);
    expect(moved).toHaveLength(3);
    expect(moved.every((r) => r.kind === "forecast")).toBe(true);
    expect(result.difference.gross).toBeCloseTo(17_903.54, 2);

    // What it used to charge: the same hires again, in August.
    const estimated = summary.periods[16]!;
    const toAugust = 2 * (estimated.gross / estimated.headcount!);
    expect(toAugust).toBeCloseTo(5_820.41, 2);
    expect(result.difference.gross + toAugust).toBeCloseTo(23_723.95, 2);
  });

  /**
   * **The review's figure is two of the three, and the third is PR 8.1.** It
   * gives "the three forecast periods each rise by 5,820.41", which is two
   * heads at the recurring rate of 2,910.20 — and that is exactly what BW24
   * and BW26 charge. BW25 charges 6,262.72, because PR 8.1 schedules the
   * fortnightly sales commission into the slot it falls due in rather than
   * smearing it across the year, so that slot's projected gross is 9,509.80
   * higher and a head hired into it earns a share of it.
   *
   * Which is the behaviour `forecast.backtest.test.ts` already pins as
   * "prices each slot from its own projection, not one rate for the year": a
   * commission paid every month is recurring pay, not a one-off, so a new
   * salesperson gets it. The difference is asserted as that identity rather
   * than as a number, so it cannot drift away from its cause.
   */
  it("prices each hire at its own period's rate", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const result = applyScenario(summary, {
      headcountChange: { fromSlotIndex: 17, people: 2 },
    });
    const delta = (slot: number) =>
      result.periods[slot - 1]!.scenarioGross - result.periods[slot - 1]!.baselineGross;

    expect(delta(24)).toBeCloseTo(5_820.41, 2);
    expect(delta(26)).toBeCloseTo(5_820.41, 2);
    expect(delta(25)).toBeCloseTo(6_262.72, 2);

    // The whole of the difference is the commission scheduled into BW25. The
    // deltas are differences of figures already rounded to the cent, so the
    // identity holds to a tenth rather than to the cent.
    const heads = summary.periods[24]!.headcount!;
    const commission = summary.periods[24]!.gross - summary.periods[23]!.gross;
    expect(commission).toBeCloseTo(9_509.8, 2);
    expect(delta(25) - delta(24)).toBeCloseTo(2 * (commission / heads), 1);
  });

  /**
   * `costPerHeadForecast` is the figure printed beside the controls, so it has
   * to come from a period a hire could start in. It took the first *projected*
   * slot, which on this year is the estimated August register.
   */
  it("takes the headline per-head from a forecast period", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const firstForecast = summary.periods.find((p) => p.kind === "forecast")!;

    expect(costPerHeadForecast(summary)).toBeCloseTo(
      firstForecast.totalEmploymentCost / firstForecast.headcount!,
      2,
    );
  });

  /**
   * **The bonus amount printed raw**, as `5000`, in a card whose other figures
   * are all `USD 4.2M` and `USD 125,138.76`. `payroll-core` has no currency to
   * format with, so the formatter is injected — the default is the currency's
   * own decimals, and the card passes `formatMoney`.
   */
  it("formats the amount in the assumption it prints", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const bonus = { slotIndex: 24, amountPerHead: 5000 };

    const formatted = applyScenario(
      summary,
      { oneOffBonus: bonus },
      {
        formatMoney: (n) => formatMoney(n, summary.currency),
      },
    );
    // `formatMoney` separates the code from the figure with a non-breaking
    // space, so the sentence is checked against the formatter rather than
    // against a literal typed here.
    const house = formatMoney(5000, summary.currency);
    expect(house).toContain("5,000.00");
    expect(house.startsWith("USD")).toBe(true);
    expect(formatted.assumptions[0]).toContain(house);
    expect(formatted.assumptions[0]).not.toContain("of 5000 ");

    // Pure caller, no formatter: the currency's own decimals, not a bare integer.
    const plain = applyScenario(summary, { oneOffBonus: bonus });
    expect(plain.assumptions[0]).toContain("5000.00");

    // And the bonus still lands in the one forecast period it was asked for.
    const moved = formatted.periods.filter((r) => r.scenarioGross !== r.baselineGross);
    expect(moved).toHaveLength(1);
    expect(moved[0]!.kind).toBe("forecast");
  });
});

/* ======================================================================== */
/* PR 8.6 — a written read with no AI key, and every number in it checkable */
/* ======================================================================== */

/**
 * Flatten every number in the payload: the numeric fields, and the numbers
 * written inside its strings (the forecast assumptions carry counts and
 * cadences in prose).
 */
function payloadNumbers(value: unknown, out: number[] = []): number[] {
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) payloadNumbers(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) payloadNumbers(item, out);
  }
  return out;
}

describe("PR 8.6: the written read, with no AI key", () => {
  /**
   * **It could not reach a reader.** `getInsights` served the cache and
   * nothing else, and only `generateInsights` could fill the cache — an
   * editor-gated mutation behind a button disabled whenever no Anthropic key
   * is configured. So every company without one saw the empty state forever,
   * while `ruleBasedInsights` sat in `@saas/ai` needing nothing but the
   * payload. There is no key in this test run, which is the case being fixed.
   */
  it("writes the bullets from the figures when no model is available", async () => {
    const insights = await annualCaller(US_USER).getInsights({ year: 2026 });

    expect(insights.canGenerate).toBe(false);
    expect(insights.bullets.length).toBeGreaterThanOrEqual(4);
    expect(insights.source).toBe("rules");
    // Rule-based text is never labelled with a model name (finding U7).
    expect(insights.model).toBeNull();
  });

  /**
   * The review's three acceptance sentences, to the cent.
   *
   * The old text said the opposite of the first ("forecasts extend them
   * rather than estimate missing actuals") and the wrong figure for the
   * second: it summed income tax, employee social security and **every**
   * employer cost into a statutory burden, so the US year counted 334,480.00
   * of health insurance and 79,010.17 of 401(k) match as tax.
   */
  it("names the estimated period, the real tax figure and the commission schedule", async () => {
    const { bullets } = await annualCaller(US_USER).getInsights({ year: 2026 });
    const text = bullets.join(" ").replace(/\u00a0/g, " ");

    // The 9-22 Aug register nobody uploaded, by date and by amount.
    expect(text).toContain("22 Aug 2026");
    expect(text).toContain("USD 125,138.76");
    expect(text).toContain("estimated");
    expect(text).not.toContain("rather than estimate missing actuals");

    // Taxes and social security, PR 8.2's figure rather than every employer cost.
    expect(text).toContain("Taxes and social security come to USD 913,891.25");
    expect(text).toContain("USD 413,490.17");

    // PR 8.1 schedules the commission; PR 8.6 is what says so.
    expect(text).toContain("Commission is paid about every 2 periods");
    expect(text).toContain("1 payment is projected");
  });

  /**
   * **A complete year is not a forecast.** The rules read "2025 salaries are
   * forecast at $2,368,178" for a US year with all 26 registers uploaded.
   * 2025 is complete here, and 2026 is not.
   */
  it("calls a complete year actuals and a part year a projection", async () => {
    const complete = await annualCaller(US_USER).getInsights({ year: 2025 });
    const partial = await annualCaller(US_USER).getInsights({ year: 2026 });

    expect(complete.bullets[0]).toContain("are uploaded, so these are actuals");
    expect(complete.bullets.join(" ")).not.toContain("is forecast at");
    expect(partial.bullets[0]).toContain("The full year is projected at");
  });

  /**
   * **Every number in a bullet is a payload figure, printed.**
   *
   * Rounded to the precision it is printed at, which is the honest reading of
   * "appears in the payload": the text may select and order facts, never
   * compute new ones. The defect this closes is a total that existed in no
   * field — 913,891.25 of tax plus 413,490.17 of benefits added into one
   * figure the reader cannot find anywhere else on the page.
   */
  it("prints no number that is not in the payload", async () => {
    const summary = await annualCaller(US_USER).getSummary({ year: 2026 });
    const payload = buildInsightPayload(summary, "Review US");
    const { bullets } = await annualCaller(US_USER).getInsights({ year: 2026 });

    const numbers = payloadNumbers(payload);
    // The assumptions carry counts and cadences in prose, and those are
    // payload figures too.
    for (const sentence of payload.assumptions) {
      for (const match of sentence.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
        numbers.push(Number(match[0].replace(/,/g, "")));
      }
    }

    const unexplained: string[] = [];
    for (const bullet of bullets) {
      for (const match of bullet.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
        const token = match[0].replace(/,/g, "");
        const value = Number(token);
        if (!Number.isFinite(value)) continue;
        const decimals = (token.split(".")[1] ?? "").length;
        const printed = (v: number) => Number(v.toFixed(decimals));
        const found = numbers.some((v) => printed(v) === value || printed(Math.abs(v)) === value);
        if (!found) unexplained.push(match[0]);
      }
    }

    expect(unexplained).toEqual([]);
  });

  /**
   * **And every money figure goes through `formatMoney`.** The rules printed
   * `$2,368,178` and `A$…` through `style: "currency"` with no decimals, in a
   * product whose every other figure is `USD 2,428,496.00`. The formatter is
   * injected by the router, so there is one implementation on this path.
   */
  it("prints every money figure in the house style", async () => {
    const { bullets } = await annualCaller(US_USER).getInsights({ year: 2026 });
    const text = bullets.join(" ");

    // No symbol anywhere, in any currency.
    expect(text).not.toMatch(/[$£€¥]/);

    const money = [...text.matchAll(/-?USD\u00a0[\d,]+(?:\.\d+)?/g)].map((m) => m[0]);
    expect(money.length).toBeGreaterThan(3);
    for (const token of money) {
      const value = Number(token.replace(/USD\u00a0/, "").replace(/,/g, ""));
      expect(token, `${token} is not formatMoney output`).toBe(formatMoney(value, "USD"));
    }
  });

  /**
   * The budget reached neither the workbook nor this text (review PR 8.3), so
   * a board pack built from either could not say whether the year was on plan.
   */
  it("says where the year stands against a budget, once one is set", async () => {
    await annualCaller(US_USER).setBudget({
      year: 2026,
      currency: "USD",
      amount: 4_200_000,
      basis: "employer_cost",
    });
    const { bullets } = await annualCaller(US_USER).getInsights({ year: 2026 });
    const line = bullets.find((b) => b.includes("budget of"))!;

    expect(line).toBeDefined();
    expect(line.replace(/\u00a0/g, " ")).toContain("USD 4,200,000.00");
    // The phased budget to this point: the figure PR 8.3 asserts.
    expect(line.replace(/\u00a0/g, " ")).toContain("USD 3,715,384.62");
  });
});

/**
 * **Review PR 5.1: the country decides, and the currency is only the proxy.**
 *
 * Onboarding step 1 stores `companies.settings.country` and the two places
 * that decide a jurisdiction ignored it. `checkData` selected
 * `companies.currency_code` alone and handed `{ currencyCode }` to the Payday
 * Super check, so `isAustralianCompany` — which reads `country` first and has
 * always been right — fell through to the proxy every time. Every basis line
 * on this Australian company's twelve months read "Clarivo has no country
 * setting yet", and the two failures that follow are opposite and both real.
 */
describe("PR 5.1: the jurisdiction comes from the country the company chose", () => {
  /** The company in this harness answered Australia in onboarding. */
  it("states the stored country as the basis, every month", () => {
    const bases = AU_MONTHS.map((m) => checks.get(m.file)!.paydaySuper?.basis);

    expect(bases).toHaveLength(12);
    for (const basis of bases) {
      expect(basis).toBe("Based on this company being set to Australia.");
    }
    expect(bases.join(" ")).not.toContain("no country setting yet");
  });

  /**
   * The failure that costs an employer money: `companies.currency_code` is
   * `NOT NULL DEFAULT 'USD'`, so an Australian company that never set the
   * currency got no super check at all and no sentence saying why.
   */
  it("runs the check for a company set to Australia that reports in USD", async () => {
    const user = await ensureUser(ctx.db, "clerk_review_au_usd", {
      email: "review-au-usd@example.test",
    });
    await ctx.db.execute(sql`
      UPDATE companies
         SET currency_code = 'USD',
             settings = COALESCE(settings, '{}'::jsonb) || '{"country":"AU"}'::jsonb
       WHERE id = ${user.companyId}
    `);

    const july = AU_MONTHS[0]!;
    const check = await periodsCaller("clerk_review_au_usd").checkData({
      rows: rows(july.file),
      mappings: mappingsFor(july.file),
      currencyCode: "USD",
      periodStart: july.start,
      periodEnd: july.end,
      ...controlTotals(july.file),
    });

    expect(check.paydaySuper?.status).toBe("ran");
    expect(check.paydaySuper?.basis).toBe("Based on this company being set to Australia.");
    // The same July finding as the AUD company: QH-1008's legacy rate.
    expect(check.paydaySuper?.totals.below).toBe(1);
  });

  /**
   * And the other direction, which the proxy got wrong in the other way: a
   * New Zealand company reporting in AUD is not subject to Payday Super, and
   * the refusal says which signal closed the gate rather than telling an
   * employer to set a currency that is already set.
   */
  it("does not run the check for a company set to New Zealand reporting in AUD", async () => {
    const user = await ensureUser(ctx.db, "clerk_review_nz", {
      email: "review-nz@example.test",
    });
    await ctx.db.execute(sql`
      UPDATE companies
         SET currency_code = 'AUD',
             settings = COALESCE(settings, '{}'::jsonb) || '{"country":"NZ"}'::jsonb
       WHERE id = ${user.companyId}
    `);

    const july = AU_MONTHS[0]!;
    const check = await periodsCaller("clerk_review_nz").checkData({
      rows: rows(july.file),
      mappings: mappingsFor(july.file),
      currencyCode: "AUD",
      periodStart: july.start,
      periodEnd: july.end,
      ...controlTotals(july.file),
    });

    expect(check.paydaySuper?.status).toBe("not_australian");
    expect(check.paydaySuper?.totals.below).toBe(0);
    expect(check.paydaySuper?.basis).toContain("set to NZ, not Australia");
    // It has a super column, so the loud warning fires — naming the country,
    // not the currency, which is correct here.
    expect(check.paydaySuper?.warnings[0]?.code).toBe("super_column_not_australian");
    expect(check.paydaySuper?.warnings[0]?.message).toContain("set to NZ, not Australia");
  });
});

/**
 * **Review PR 5.6: a pay item that carries a place word is still pay.**
 *
 * `suggestColumnRole` mapped any header containing `site` to the Location
 * dimension, so `Site Allowance` — a common Australian construction pay item —
 * left earnings for a dimension. The money is still inside Gross Earnings, so
 * the earnings no longer sum to gross and the upload is **refused**: the
 * loudest possible way to lose a column, and the hardest to diagnose from the
 * message.
 */
describe("PR 5.6: a Site Allowance column lands as an allowance", () => {
  it("is accepted, inside earnings, and classified as an allowance", async () => {
    const july = AU_MONTHS[0]!;
    // The wizard asks the classifier first, and it must not claim this one.
    expect(suggestColumnRole("Site Allowance", { australian: true })).toBeNull();
    expect(classifyComponent("Site Allowance")).toBe("allowance");

    // One employee is paid a site allowance, and it is inside gross and net the
    // way a real register carries it.
    const EXTRA = 150;
    const num = (v: unknown) => Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0;
    const modified: Record<string, string>[] = rows(july.file).map((row, index) =>
      index === 0
        ? {
            ...row,
            "Site Allowance": EXTRA.toFixed(2),
            "Gross Earnings": (num(row["Gross Earnings"]) + EXTRA).toFixed(2),
            "Net Pay": (num(row["Net Pay"]) + EXTRA).toFixed(2),
          }
        : { ...row, "Site Allowance": "0.00" },
    );

    let gross = 0;
    let net = 0;
    for (const row of modified) {
      gross += num(row["Gross Earnings"]);
      net += num(row["Net Pay"]);
    }

    const check = await periodsCaller().checkData({
      rows: modified,
      mappings: [
        ...mappingsFor(july.file),
        { ...BASE, sourceColumn: "Site Allowance", mappedComponent: "Site Allowance" },
      ],
      currencyCode: "AUD",
      periodStart: july.start,
      periodEnd: july.end,
      controlTotalGross: Math.round(gross * 100) / 100,
      controlTotalNet: Math.round(net * 100) / 100,
    });

    expect(check.errors).toEqual([]);
    expect(check.valid).toBe(true);
    // It needs no answer from the admin: the classifier placed it.
    expect(
      (check.openQuestions ?? []).map((q: { componentKey?: string }) => q.componentKey),
    ).not.toContain("Site Allowance");
    expect(check.totalGross).toBeCloseTo(gross, 2);
  });
});

/**
 * **Review PR 5.2: paid after the termination date.**
 *
 * Nate Olsen (PO-0218) was terminated on 12 June 2026, inside the fortnight
 * ending the 13th, and then paid twice more: 80 hours and USD 2,358.98 for
 * 14-27 June, 72 hours and USD 2,503.17 for 28 June to 11 July. USD 4,862.15
 * of gross and USD 3,674.47 of net left the account after the date on his own
 * row, and nothing in the product said a word — not the upload check, not the
 * comparison, not his Employee File.
 *
 * One rule in `termination-pay.ts` answers all three now, so the sentence a
 * payroll manager reads is the same wherever they are standing.
 */
describe("PR 5.2: paid after the termination date", () => {
  /** The two fortnights after the date, and nothing on the one containing it. */
  it("raises a critical flag on each period after the date, and none before", async () => {
    const { file } = await employeeFileCaller(US_USER).get({
      externalId: "PO-0218",
      year: 2026,
      range: "full_year",
    });

    const after = file.flags.filter((f) => f.type === "paid_after_termination");
    expect(after).toHaveLength(2);
    expect(after.every((f) => f.severity === "critical")).toBe(true);

    // Both figures are the register's own, and both print in the house style.
    expect(after[0]?.description).toBe(
      `Paid ${formatMoney(2358.98, "USD")} (80 regular hours) for 14\u201327 Jun 2026, ` +
        "after the termination date of 12 Jun 2026.",
    );
    expect(after[1]?.description).toBe(
      `Paid ${formatMoney(2503.17, "USD")} (72 regular hours) for 28 Jun \u2013 11 Jul 2026, ` +
        "after the termination date of 12 Jun 2026.",
    );

    /**
     * **Not the period that contains the date.** 31 May to 13 June is his final
     * pay, and it carries the termination date on the row like every period
     * after it: a rule that fired on the date alone would call the final pay an
     * overpayment, which is the one thing it must never do.
     */
    const containing = file.slots.find((slot) =>
      slot.runs.some((run) => run.periodStart <= "2026-06-12" && "2026-06-12" <= run.periodEnd),
    );
    expect(containing).toBeDefined();
    expect(after.map((f) => f.slotIndex)).not.toContain(containing?.slot.index);
  });

  /**
   * **The date outranks presence.** `Left <slot>` alone named the last
   * fortnight he was wrongly paid for, and the date that makes those payments
   * wrong was nowhere on the screen.
   */
  it("reads 'Left 12 Jun 2026' and names the period he was last paid in", async () => {
    const { file } = await employeeFileCaller(US_USER).get({
      externalId: "PO-0218",
      year: 2026,
      range: "full_year",
    });

    expect(file.presence.status.kind).toBe("left");
    expect(file.presence.status.terminationDate).toBe("2026-06-12");

    // The slot label is the register's, not this test's: the bi-weekly grid is
    // anchored on the uploaded periods.
    const lastPaid = [...file.slots].reverse().find((slot) => slot.gross !== null);
    expect(file.presence.status.slotLabel).toBe(lastPaid?.slot.label);
    expect(statusSentence(file.presence.status)).toBe(
      `Left 12 Jun 2026 · last paid ${lastPaid?.slot.label}`,
    );
  });

  /**
   * **The final settlement is the period with the date in it**, not the last
   * one paid. Taking the last paid slot excluded a fortnight nobody should
   * have been paid for from K5-K8 and left his real final pay averaged in with
   * eleven ordinary ones.
   */
  it("settles in the period containing the date, not the last one paid", async () => {
    const { file } = await employeeFileCaller(US_USER).get({
      externalId: "PO-0218",
      year: 2026,
      range: "full_year",
    });

    const containing = file.slots.find((slot) =>
      slot.runs.some((run) => run.periodStart <= "2026-06-12" && "2026-06-12" <= run.periodEnd),
    );
    const lastPaid = [...file.slots].reverse().find((slot) => slot.gross !== null);

    expect(file.presence.finalSettlementIndex).toBe(containing?.slot.index);
    expect(file.presence.finalSettlementIndex).not.toBe(lastPaid?.slot.index);
  });

  /**
   * The upload check raises it **before the period lands**, as a warning that
   * does not block: the file is still the admin's to upload, and the figure is
   * either money to recover or a date keyed wrongly.
   */
  it("warns at upload without refusing the file", async () => {
    const file = "payroll_2026-06-14_to_2026-06-27.csv";
    loadUs(file);

    const check = await periodsCaller(US_USER).checkData({
      rows: usRows(file),
      mappings: usMappingsFor(file),
      currencyCode: "USD",
      periodStart: "2026-06-14",
      periodEnd: "2026-06-27",
      ...usControlTotals(file),
    });

    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);

    const found = check.paidAfterTermination ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.employeeId).toBe("PO-0218");
    expect(found[0]?.severity).toBe("critical");
    expect(found[0]?.description).toContain(
      `Paid ${formatMoney(2358.98, "USD")} (80 regular hours)`,
    );

    // And the same sentence is in the warnings the modal shows, prefixed with
    // the id, so it is read before anybody clicks Upload.
    expect(
      (check.warnings ?? []).some(
        (w: { message: string }) =>
          w.message.includes("PO-0218") && w.message.includes("after the termination date"),
      ),
    ).toBe(true);
  });

  /**
   * **The Australian year's one leaver in range, where nothing is wrong.**
   *
   * Kieran Doyle's termination date is 11 June 2027 and his final pay is the
   * June register, so there is no payment after the date and no flag — but the
   * date is still what the status says, on the file and in the list, which
   * disagreed about the same person while only the file had it.
   */
  it("names the date for an ordinary leaver, on the file and in the list", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1013",
      year: 2026,
      range: "ytd",
    });

    expect(file.presence.status.kind).toBe("left");
    expect(file.presence.status.terminationDate).toBe("2027-06-11");
    expect(statusSentence(file.presence.status)).toContain("Left 11 Jun 2027");
    expect(file.flags.some((f) => f.type === "paid_after_termination")).toBe(false);

    const list = await employeeFileCaller().list({
      year: 2026,
      range: "ytd",
      scope: "everyone_on_record",
      pageSize: 100,
    });
    const row = list.employees.find((e) => e.externalId === "QH-1013");
    expect(row).toBeDefined();
    expect(row?.terminationDate).toBe("2027-06-11");
    expect(listStatus(row!).label).toBe("Left 11 Jun 2027");
  });

  /**
   * **A recycled id is not a leaver.** QH-1018's earlier holder resigned on 18
   * September 2026 and the register carries that date on every row of his
   * spell, so reading it off the whole range would report Mia Fonoti — hired
   * the following February and paid every month since — as having left.
   */
  it("does not read the previous holder's termination date as Mia's", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1018",
      year: 2026,
      range: "ytd",
    });

    expect(file.presence.status.terminationDate).toBeNull();
    expect(file.presence.status.kind).not.toBe("left");
    expect(file.flags.some((f) => f.type === "paid_after_termination")).toBe(false);
  });
});

/**
 * **Review PR 5.5: overtime paid to an employee marked Exempt.**
 *
 * U4: PO-0106 is FLSA Exempt and was paid overtime of 1,104.48 in each of the
 * three periods ending 3, 17 and 31 October 2026 — 3,313.44 in all. Paying it
 * is allowed (29 CFR 541.604(a)), so this is never a breach and never blocks
 * an upload; it usually means the FLSA status or the pay item is wrong, and
 * until now the register said "Exempt" in a column nothing read.
 */
describe("PR 5.5: overtime paid to an employee marked Exempt", () => {
  /** The pair whose **current** period is the one ending on this date. */
  const pairEnding = (end: string) => US_FILES.findIndex((f) => f.endsWith(`_to_${end}.csv`));

  it("flags PO-0106 in those three periods and nowhere else", () => {
    const exempt = usFlags.filter((f) => f.type === "exempt_overtime");

    expect(exempt).toHaveLength(3);
    expect([...new Set(exempt.map((f) => f.employeeId))]).toEqual(["PO-0106"]);
    expect(exempt.every((f) => f.severity === "warning")).toBe(true);

    expect(exempt.map((f) => f.pair).sort((a, b) => a - b)).toEqual(
      ["2026-10-03", "2026-10-17", "2026-10-31"].map(pairEnding).sort((a, b) => a - b),
    );
  });

  it("says it is allowed, and names the amount in the house style", () => {
    const exempt = usFlags.filter((f) => f.type === "exempt_overtime");
    expect(exempt[0]?.description).toBe(
      `Overtime of ${formatMoney(1104.48, "USD")} paid to an employee marked Exempt. ` +
        "This is allowed, but check the FLSA status and the pay item.",
    );
  });

  /**
   * The upload check raises the same sentence before the period lands, and
   * does not refuse the file: there is nothing wrong with the arithmetic.
   */
  it("warns at upload without refusing the file", async () => {
    const file = "payroll_2026-10-04_to_2026-10-17.csv";
    loadUs(file);

    const check = await periodsCaller(US_USER).checkData({
      rows: usRows(file),
      mappings: usMappingsFor(file),
      currencyCode: "USD",
      periodStart: "2026-10-04",
      periodEnd: "2026-10-17",
      ...usControlTotals(file),
    });

    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);

    const found = check.exemptOvertime ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.employeeId).toBe("PO-0106");
    expect(found[0]?.overtime).toBeCloseTo(1104.48, 2);
    expect(found[0]?.overtimeKeys).toEqual(["Overtime Earnings"]);
  });

  /**
   * **The Australian year produces none of this.** There is no AU version of
   * the rule, and no AU register carries an FLSA column — so the gate is the
   * register rather than the country, and nothing had to be turned off.
   */
  it("raises nothing on the Australian year", async () => {
    const july = AU_MONTHS[0]!;
    const check = await periodsCaller().checkData({
      rows: rows(july.file),
      mappings: mappingsFor(july.file),
      currencyCode: "AUD",
      periodStart: july.start,
      periodEnd: july.end,
      ...controlTotals(july.file),
    });

    expect(check.exemptOvertime).toEqual([]);
  });

  /**
   * **`Pay Type` is not an exemption** and `Exempt Status` is the same column
   * under ADP's name. Salaried non-exempt staff are owed overtime, so reading
   * `Salary` as an exemption would flag every salaried employee who worked an
   * extra hour and miss the one case the rule exists for.
   */
  it("reads the FLSA column under either heading, and Pay Type as neither", () => {
    expect(suggestColumnRole("FLSA Status", { australian: false })).toEqual({
      kind: "dimension",
      name: "FLSA Status",
    });
    expect(suggestColumnRole("Exempt Status", { australian: false })).toEqual({
      kind: "dimension",
      name: "FLSA Status",
    });
    expect(suggestColumnRole("Pay Type", { australian: false })).toEqual({
      kind: "dimension",
      name: "Pay Type",
    });

    expect(flsaStatusOf({ "Pay Type": "Salary" })).toBe("unknown");
    expect(flsaStatusOf({ "FLSA Status": "Non-exempt" })).toBe("non_exempt");
  });

  /** Every period of his it touches, on the file page as well. */
  it("flags the three periods on the Employee File too", async () => {
    const { file } = await employeeFileCaller(US_USER).get({
      externalId: "PO-0106",
      year: 2026,
      range: "full_year",
    });

    const exempt = file.flags.filter((f) => f.type === "exempt_overtime");
    expect(exempt).toHaveLength(3);
    expect(exempt.every((f) => f.severity === "warning")).toBe(true);
  });
});

/**
 * **Review PR 5.7: the Australian year, which has no hours column.**
 *
 * Xero's `Ordinary Hours` is a **money** column and the only quantities on
 * these registers are `Overtime Hours` and `FTE`, so there is no rate to
 * compute and the base-pay rule is what applies. It now says what it can — the
 * FTE either side and whether leave is on the register — and the two planted
 * mistakes it catches are no longer worded like noise.
 */
describe("PR 5.7: the Australian base-pay rule says what it can", () => {
  /**
   * **Mistake 5: a month's salary paid twice**, January to February 2027.
   * 13,173.33 becomes 26,346.66, and the only flag was "Base pay rose 100.0%,
   * from 13173.33 to 26346.66" — a warning among hundreds.
   */
  it("calls QH-1004's doubled salary a critical duplicate payment", () => {
    const his = auFlags.filter((f) => f.employeeId === "QH-1004" && f.pair === 7);
    const flag = his.find((f) => f.type === "possible_duplicate_payment");

    expect(flag?.severity).toBe("critical");
    expect(flag?.description).toContain("Possible duplicate payment");
    expect(flag?.description).toContain("exactly 2x");
    expect(flag?.description).toContain(formatMoney(26346.66, "AUD"));

    // One account of the movement: the duplicate outranks the base-pay rule.
    expect(his.map((f) => f.type)).not.toContain("base_rate_change");
  });

  /**
   * **Mistake 4: a rate keyed 64.50 instead of 46.50**, October to November
   * 2026. The figures are the register's own; "7656.999999999999" was the
   * binary subtraction printed raw.
   */
  it("reads QH-1020's warning in money, with no raw float", () => {
    const his = auFlags.filter((f) => f.employeeId === "QH-1020" && f.pair === 4);
    const flag = his.find((f) => f.type === "base_rate_change");

    expect(flag?.severity).toBe("warning");
    expect(flag?.description).toContain(
      `from ${formatMoney(7657, "AUD")} to ${formatMoney(10621, "AUD")}`,
    );
    expect(flag?.description).toContain("with FTE unchanged at 1.0");
    // 10621 - 7657 is 2963.9999999999995 in binary, and 7656.999999999999
    // is what the subtraction used to print.
    expect(flag?.description).not.toMatch(/\d\.\d{3,}/);
  });

  /**
   * **No duplicate flag anywhere else in the year.** Every other employee is
   * paid the same month after month, which is exactly the series a median is
   * taken over — so a rule that fired on it would fire on everybody.
   */
  it("raises the duplicate flag for nobody else", () => {
    const duplicates = auFlags.filter((f) => f.type === "possible_duplicate_payment");
    expect([...new Set(duplicates.map((f) => f.employeeId))]).toEqual(["QH-1004"]);
  });

  /**
   * **And no rate flag at all**, because no AU register maps an hours quantity
   * the rate could be computed from. The pairing answers null rather than
   * dividing `Ordinary Hours` — which is money — by itself.
   */
  it("computes no hourly rate from an Australian register", () => {
    const rates = auFlags.filter((f) => f.description.includes("Hourly rate"));
    expect(rates).toEqual([]);
  });
});

/**
 * **Review PR 5.3: the US statutory checks.**
 *
 * U1, and the review's own summary of it: Social Security keeps being
 * withheld and matched for the CEO, PO-0101, after he passes the 2026 wage
 * base — and he passes it in the fortnight **nobody uploaded**. Clarivo had no
 * US statutory checks at all, so 3,979.60 of over-withholding each side sat on
 * the registers with nothing in the product looking at it.
 *
 * These assertions read `usChecks`, which is what `checkData` said about each
 * register **before** it landed. That is the wizard's own order and the only
 * one the checks mean anything in: year-to-date means the periods uploaded so
 * far, not the whole year.
 */
describe("PR 5.3: the Social Security wage base, and the year nobody finished", () => {
  type UsReport = NonNullable<CheckResult["usStatutory"]>;
  type Finding = UsReport["findings"][number];

  const reportFor = (file: string): UsReport => usChecks.get(file)!.usStatutory!;

  /** Every finding of a code, in upload order, with the file that raised it. */
  const found = (code: Finding["code"]) =>
    US_FILES.flatMap((file) =>
      reportFor(file)
        .findings.filter((f) => f.code === code)
        .map((f) => ({ file, ...f })),
    );

  const yearOf = (year: string) => US_FILES.filter((file) => reportFor(file).taxYear === year);

  it("runs on all 48 registers, and says which country and which year", () => {
    expect(US_FILES.filter((f) => reportFor(f).status === "ran")).toHaveLength(48);

    // Review item 6: the panel carries a basis line, as the Payday Super
    // report does, and item 4: it says the year was decided by period end.
    const first = reportFor(US_FILES[0]!);
    expect(first.basis).toBe("Based on this company being set to the United States.");
    expect(first.yearNote).toContain("placed by its end date");
    expect(first.yearNote).toContain("the pay date is what decides");
  });

  /**
   * **The review's acceptance, to the period.** The first register over the
   * base is the one ending 5 Sep 2026 — the fortnight *after* the missing one
   * — and every register after it is over too, because a year-to-date total
   * does not come back down.
   */
  it("flags PO-0101 in every uploaded 2026 period from the one ending 5 Sep", () => {
    const his = found("social_security_over_maximum");

    expect(his.map((f) => f.file)).toEqual([
      "payroll_2026-08-23_to_2026-09-05.csv",
      "payroll_2026-09-06_to_2026-09-19.csv",
      "payroll_2026-09-20_to_2026-10-03.csv",
      "payroll_2026-10-04_to_2026-10-17.csv",
      "payroll_2026-10-18_to_2026-10-31.csv",
      "payroll_2026-11-01_to_2026-11-14.csv",
    ]);
    expect([...new Set(his.map((f) => f.employeeId))]).toEqual(["PO-0101"]);
    expect([...new Set(his.map((f) => f.severity))]).toEqual(["critical"]);
  });

  /**
   * **USD 3,979.60, counted once.** `over` is the share of the excess this
   * period added, so the six periods sum to the real figure visible in the
   * uploaded registers (15,418.60 less the 11,439.00 maximum). The cumulative
   * `overYearToDate` would sum to 13,835.40, which is the same money counted
   * six times, and it is the figure a per-period total gets wrong.
   */
  it("puts USD 3,979.60 on the year, counting each period's share once", () => {
    const his = found("social_security_over_maximum");
    const over = his.reduce((sum, f) => sum + f.over, 0);

    expect(Math.round(over * 100) / 100).toBe(3979.6);
    expect(his[0]?.over).toBeCloseTo(632.2, 2);
    expect(his[his.length - 1]?.overYearToDate).toBeCloseTo(3979.6, 2);
  });

  /**
   * **The missing fortnight, named.** Every year-to-date figure Clarivo can
   * compute from an incomplete year is a floor, so the sentence says "at
   * least" — and it says *which* period is absent, because 9–22 Aug is where
   * the base was actually crossed and that is the fact a payroll manager needs
   * to go and look at.
   */
  it("names 9–22 Aug 2026 as the fortnight nobody uploaded", () => {
    const first = found("social_security_over_maximum")[0]!;

    expect(first.message).toBe(
      `Social Security withheld this year in the uploaded periods is ${formatMoney(12_071.2, "USD")}, ` +
        `above the 2026 maximum of ${formatMoney(11_439, "USD")} — at least ${formatMoney(632.2, "USD")} over. ` +
        "The period 9–22 Aug 2026 is not uploaded and is the likely crossing point.",
    );
    expect(first.incomplete).toBe(true);
    expect(reportFor(first.file).gaps).toEqual([{ start: "2026-08-09", end: "2026-08-22" }]);

    // And it reaches the panel, as a warning rather than an error: the figures
    // are the employer's own and the file is theirs to upload.
    const check = usChecks.get(first.file)!;
    expect(check.errors).toEqual([]);
    expect(check.warnings.some((w) => w.message.includes(`PO-0101: ${first.message}`))).toBe(true);
  });

  /**
   * **The employer's half is checked on its own** (review item 2), rather than
   * assumed to match the employee's. On these registers the two do match,
   * which is exactly why assuming it would never have been caught — and the
   * money at stake is both halves, because the employer reclaims both.
   */
  it("checks the employer's own column, for the same 3,979.60", () => {
    const employer = found("employer_social_security_over_maximum");

    expect(employer).toHaveLength(6);
    expect(Math.round(employer.reduce((sum, f) => sum + f.over, 0) * 100) / 100).toBe(3979.6);
    expect(employer[0]?.message).toContain("Employer Social Security for this employee");
    expect(employer[0]?.message).toContain("stops at the same wage base");

    // Both halves on the one period, so `totals.over` is the period's money.
    const report = reportFor("payroll_2026-11-01_to_2026-11-14.csv");
    expect(report.totals.critical).toBe(2);
    expect(report.totals.over).toBeCloseTo(1338.96, 2);
  });

  /**
   * **Nobody is flagged in 2025, and PO-0101 is the reason the tolerance
   * exists.** His 2025 Social Security totals 10,918.21 against a 10,918.20
   * maximum: one cent, across 26 periods of per-period rounding. Half a cent a
   * period is 0.13, so the cent is inside it — and a check without that
   * tolerance would open the year with a critical finding about a cent.
   */
  it("flags nobody in the 2025 tax year, including PO-0101's cent", () => {
    const files = yearOf("2025");
    expect(files).toHaveLength(26);
    for (const file of files) expect(reportFor(file).findings).toEqual([]);
  });

  /**
   * **No 401(k) flag and no Additional Medicare flag in either year**, which is
   * the rest of the review's acceptance. PO-0101's deferrals peak at 22,488.28
   * in 2025 and 20,292.64 in 2026, inside both limits; and the generator
   * withholds the 0.9% correctly once he passes 200,000, which shows up as his
   * Medicare column standing above the employer's.
   */
  it("raises no deferral and no Additional Medicare finding anywhere", () => {
    expect(found("elective_deferral_over_limit")).toEqual([]);
    expect(found("additional_medicare_not_withheld")).toEqual([]);
  });

  /**
   * **No cross-over, both directions** — the review's last acceptance line.
   * The two checks gate on the company first, so an Australian year produces
   * no US output and an American one produces no Payday Super output, with no
   * register-shaped coincidence able to turn either on.
   */
  it("produces no Payday Super output for the US year", () => {
    for (const file of US_FILES) {
      expect(usChecks.get(file)!.paydaySuper?.status).toBe("not_australian");
      expect(usChecks.get(file)!.paydaySuper?.employees).toEqual([]);
    }
  });

  it("produces no US statutory output for the Australian year", () => {
    for (const month of AU_MONTHS) {
      const report = checks.get(month.file)!.usStatutory;
      expect(report?.status).toBe("not_american");
      expect(report?.findings).toEqual([]);
      // And no warning either: the AU register carries no OASDI, Medicare or
      // 401(k) column, so there is nothing a wrong jurisdiction would hide.
      expect(report?.warnings).toEqual([]);
      expect(report?.basis).toBe(
        "Based on this company being set to Australia, not the United States.",
      );
    }
  });
});

/**
 * **Review PR 5.4: the employer match stopped while the employee kept
 * deferring.**
 *
 * U3: PO-0104 defers 118.27 in five consecutive periods, 19 Apr to 27 Jun
 * 2026, and the 401(k) match is 0.00 after months of a match. Nothing looked
 * at it — the detector's `employer_contribution_missing` pairs **social
 * security** and nothing else, which is a different rule for a different
 * thing: a column that was never mapped, rather than a figure that went to
 * zero in a company that was contributing a fortnight ago.
 *
 * The rule has two halves because one period of the gap looks different from
 * the other four. Pairwise, only the period it stopped in has a non-zero
 * previous match; the remaining four are zero on both sides and look
 * ordinary. The Employee File's series is what sees those.
 */
describe("PR 5.4: the employer 401(k) match that stopped", () => {
  /** The pair whose **current** period is the one ending on this date. */
  const pairEnding = (end: string) => US_FILES.findIndex((f) => f.endsWith(`_to_${end}.csv`));

  it("flags PO-0104 once in the comparison, in the period it stopped", () => {
    const stopped = usFlags.filter((f) => f.type === "employer_match_stopped");

    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.employeeId).toBe("PO-0104");
    expect(stopped[0]?.severity).toBe("warning");
    expect(stopped[0]?.pair).toBe(pairEnding("2026-05-02"));
  });

  it("names both figures in the house style, with no raw float", () => {
    const flag = usFlags.find((f) => f.type === "employer_match_stopped");

    expect(flag?.description).toBe(
      `The employee is still deferring ${formatMoney(118.27, "USD")} to a retirement plan, ` +
        `but the employer contribution has gone from ${formatMoney(122.27, "USD")} to ` +
        `${formatMoney(0, "USD")}. Check the plan's match formula and the pay item.`,
    );
    expect(flag?.description).not.toMatch(/\d\.\d{3,}/);
  });

  /**
   * **All five periods**, which is the review's acceptance and the half the
   * comparison cannot give. Four of them are zero on both sides, so a pairwise
   * rule sees nothing in them at all.
   */
  it("flags all five periods on the Employee File", async () => {
    const { file } = await employeeFileCaller(US_USER).get({
      externalId: "PO-0104",
      year: 2026,
      range: "full_year",
    });

    const gaps = file.flags.filter((f) => f.type === "employer_match_stopped");
    expect(gaps).toHaveLength(5);
    expect(gaps.every((f) => f.severity === "warning")).toBe(true);
    expect(gaps[0]?.description).toBe(
      `The employee deferred ${formatMoney(118.27, "USD")} to a retirement plan in this ` +
        "period with no employer contribution beside it, in a range where other periods have both.",
    );
  });

  /**
   * **Nobody else, in either year.** Twenty of the fifty US employees never
   * defer at all, and a rule that fired on them would be a rule about
   * somebody else's plan design — which is what the "other periods had both"
   * condition is for.
   */
  it("flags nobody else in the US year, and nobody at all in the Australian one", async () => {
    const stopped = usFlags.filter((f) => f.type === "employer_match_stopped");
    expect([...new Set(stopped.map((f) => f.employeeId))]).toEqual(["PO-0104"]);

    // No AU version of the pairing, and nothing to turn off: salary sacrifice
    // is `other_deduction` and the compulsory guarantee is
    // `social_security_employer`, so an Australian register pairs nothing.
    expect(auFlags.filter((f) => f.type === "employer_match_stopped")).toEqual([]);

    const { file } = await employeeFileCaller().get({
      externalId: "QH-1045",
      year: 2026,
      range: "full_year",
    });
    expect(file.flags.filter((f) => f.type === "employer_match_stopped")).toEqual([]);
  });
});

/**
 * **Review PR 5.8: the Payday Super results are kept, and the pay date is
 * recorded.**
 *
 * Only the wizard's `checkData` ran the check and nothing stored it, so the
 * moment the modal closed the year's findings existed nowhere: no panel could
 * read them, and re-opening the page showed nothing. And with no pay date
 * there was no due date either — the spec's section 4.2 starts the clock on
 * the day the employee is **paid**.
 */
describe("PR 5.8: the stored super position, and the pay date", () => {
  const panel = () => annualCaller().getSuperCompliance({ year: 2026 });

  /**
   * The money, which is what the owner reads. The answer key puts the three
   * super mistakes at AUD 11,312.46 together; the check calls 10,584.31
   * outright and leaves 728.15 resting on whether leave loading counts towards
   * qualifying earnings, which the ATO's draft guidance has not finalised.
   *
   * The two are kept apart all the way through — two columns on the check row,
   * two totals here — because they are different claims. `exposure` is the sum,
   * for the tile that asks "how much is at stake".
   */
  it("reports 10,584.31 certain plus up to 728.15, together 11,312.46", async () => {
    const report = await panel();

    expect(report.totals.shortfall).toBeCloseTo(10_584.31, 2);
    expect(report.totals.uncertainShortfall).toBeCloseTo(728.15, 2);
    expect(report.totals.exposure).toBeCloseTo(11_312.46, 2);
  });

  /**
   * **It survives the page reload**, which is the whole point: these figures
   * come from `payday_super_checks`, written at ingest, not from re-running the
   * check on rows the browser happens to still hold.
   */
  it("still shows QH-1008's 57.50 in July, read back from the database", async () => {
    const report = await panel();
    const july = report.periods.find((p) => p.periodEnd === "2026-07-31");

    expect(july?.status).toBe("ran");
    expect(july?.financialYear).toBe("2026-27");
    expect(july?.chargePercentage).toBe(12);

    const his = report.findings.filter(
      (f) => f.payrollPeriodId === july?.payrollPeriodId && f.employeeExternalId === "QH-1008",
    );
    expect(his).toHaveLength(1);
    expect(his[0]?.shortfall).toBeCloseTo(57.5, 2);
    expect(his[0]?.outcome).toBe("below");
  });

  /** Twelve periods checked, and every one of them actually ran. */
  it("has a stored check for all twelve months and none unchecked", async () => {
    const report = await panel();

    expect(report.totals.periods).toBe(12);
    expect(report.totals.ran).toBe(12);
    expect(report.uncheckedPeriods).toBe(0);
    expect(report.periods.map((p) => p.periodEnd)).toEqual(AU_MONTHS.map((m) => m.end));
  });

  /**
   * **The per-month counts are the same ones `checkData` reported**, from the
   * stored rows rather than the live check. If these two ever disagreed, one of
   * them would be measuring a different register from the one that landed.
   */
  it("agrees with what the wizard showed, month by month", async () => {
    const report = await panel();

    expect(report.periods.map((p) => p.below)).toEqual([1, 2, 2, 2, 2, 2, 8, 31, 31, 27, 31, 31]);
    expect(report.periods[6]?.uncertain).toBe(21);
  });

  /**
   * **The due date, and the three things it refuses to say.** Counting Monday
   * to Friday from Monday 3 August: 4, 5, 6, 7, 10, 11, 12 August. It is the
   * **earliest** the window can close, because a whole-of-State public holiday
   * moves it later and Clarivo has no holiday calendar — so the sentence says
   * so, says "received by the fund", and never says anything was late.
   */
  it("counts seven business days from the pay date, and qualifies it", async () => {
    const report = await panel();
    const july = report.periods.find((p) => p.periodEnd === "2026-07-31");

    expect(july?.payDate).toBe("2026-08-03");
    expect(july?.due?.dueDate).toBe("2026-08-12");
    expect(july?.due?.extendedDueDate).toBe("2026-08-31");
    expect(july?.due?.message).toContain("at the earliest");
    expect(july?.due?.message).toContain("received by the fund");
    expect(july?.due?.message).not.toMatch(/paid late|overdue|breach/i);
  });

  /**
   * **And no due date where no pay date was given**, which is eleven of the
   * twelve here and every period uploaded before migration 0015. A date
   * counted from the period end would be a confident wrong deadline.
   */
  it("reports no due date for the months with no pay date", async () => {
    const report = await panel();

    expect(report.periodsWithoutPayDate).toBe(11);
    for (const period of report.periods) {
      if (period.periodEnd === "2026-07-31") continue;
      expect(period.payDate, `${period.periodEnd} has a pay date`).toBeNull();
      expect(period.due, `${period.periodEnd} has a due date`).toBeNull();
    }
  });

  /**
   * **Every employee row the panel can open**, and only the three outcomes
   * worth storing. An `at_or_above` row is the absence of a finding: it is
   * counted on the check row, and a row a fortnight per employee to record
   * that nothing happened would be the largest table in the product.
   */
  it("stores the below, uncertain and not-checkable rows and nothing else", async () => {
    const report = await panel();

    const outcomes = new Set(report.findings.map((f) => f.outcome));
    expect([...outcomes].sort()).toEqual(["below", "uncertain"]);
    expect(report.findings.filter((f) => f.outcome === "below")).toHaveLength(
      report.periods.reduce((t, p) => t + p.below, 0),
    );
    expect(report.findings.filter((f) => f.outcome === "uncertain")).toHaveLength(21 + 1);

    // The columns the answer rests on travel with it: "uncertain" without them
    // is a figure nobody can act on.
    const uncertain = report.findings.find((f) => f.outcome === "uncertain");
    expect(uncertain?.uncertainKeys.length ?? 0).toBeGreaterThan(0);
  });

  /**
   * **Nothing stored for a company the check does not run for.** The US year
   * has 48 registers, no super column and no Australian anything, so its
   * twelve checks record `no_super_column` and not one finding — which is not
   * the same as a clean position, and reads differently on the panel.
   */
  it("stores the US year's checks as not run, with no findings", async () => {
    const report = await annualCaller(US_USER).getSuperCompliance({ year: 2026 });

    expect(report.findings).toEqual([]);
    expect(report.totals.shortfall).toBe(0);
    expect(report.totals.ran).toBe(0);
    expect(report.totals.periods).toBeGreaterThan(0);
    expect(new Set(report.periods.map((p) => p.status))).toEqual(new Set(["not_australian"]));
  });
});

/**
 * **Review PR 5.9: a joiner or a leaver paid for the whole period.**
 *
 * Every row in both years carries a hire and a termination date, and nothing
 * compared the pay with the days employed. A starter or a leaver paid a full
 * period is one of the commonest overpayments in payroll and the one every
 * other rule here is blind to: for a joiner the amount is *lower* than a full
 * period, so no movement test fires, and the register reconciles because the
 * money really was paid.
 *
 * **The measure is working days, Monday to Friday.** Both sample years prorate
 * on that basis and the arithmetic matches to the cent — 15 part periods in the
 * Australian year, 11 across the 48 US registers, and the rule is silent on all
 * 26. A calendar-day rule would raise three findings against the August 2026
 * joiners alone, who started on a **Monday** and so worked every working day of
 * the month.
 *
 * The rule has two halves because a joiner is invisible pairwise — there is no
 * previous row at all — so `employee/flags.ts` owns the series half and
 * `anomaly-detector.ts` the leaver half, both over `part-period.ts`'s one
 * arithmetic and one sentence.
 */
describe("PR 5.9: a part period paid as a whole one", () => {
  /** The distinct ids behind the Australian year's 15 part periods. */
  const AU_PART_PERIOD_IDS = [
    "QH-1013",
    "QH-1018",
    "QH-1024",
    "QH-1026",
    "QH-1031",
    "QH-1045",
    "QH-1046",
    "QH-1047",
    "QH-1048",
    "QH-1049",
    "QH-1050",
    "QH-1051",
    "QH-1052",
    "QH-1053",
  ] as const;

  /**
   * **The leaver half, across both years.** Eleven Australian comparisons and
   * 47 US ones, every one of them with both period windows supplied, and not
   * one finding — because every final pay in both registers is prorated.
   */
  it("says nothing about either year's comparisons", () => {
    expect(auFlags.filter((f) => f.type === "part_period_overpaid")).toEqual([]);
    expect(usFlags.filter((f) => f.type === "part_period_overpaid")).toEqual([]);
  });

  /**
   * **The review's own reason, pinned.** The three August 2026 joiners started
   * on Monday 3 August; the 1st and 2nd are a Saturday and a Sunday, so they
   * were employed for all 21 of the month's working days. This is the
   * assertion that stops the measure being quietly changed to calendar days:
   * 29/31 would make their share 0.935 and raise three findings against a
   * register that is right.
   */
  it("gives the August 2026 joiners a share of exactly 1", () => {
    const august = { start: "2026-08-01", end: "2026-08-31" };
    expect(countWorkingDays(august.start, august.end)).toBe(21);

    const share = workingDayShare(august, { hireDate: "2026-08-03" });
    expect(share?.employedDays).toBe(21);
    expect(share?.periodDays).toBe(21);
    expect(share?.share).toBe(1);
  });

  /**
   * **The series half, over every part period in the Australian year.** Each
   * id's whole file, so a flag raised on any slot of it would show up here —
   * including QH-1018, whose two spells are a leaver in September 2026 and a
   * different person hired on Monday 1 February 2027.
   */
  it("says nothing on the Employee File for any of the year's part periods", async () => {
    for (const externalId of AU_PART_PERIOD_IDS) {
      const { file } = await employeeFileCaller().get({
        externalId,
        year: 2026,
        range: "full_year",
      });
      expect(
        file.flags.filter((f) => f.type === "part_period_overpaid"),
        `${externalId} raised a part-period flag`,
      ).toEqual([]);
    }
  }, 120_000);

  /**
   * **A modified copy, which is the acceptance criterion.** Ella Whitford
   * (QH-1048) was hired on 6 October 2026 and the register pays her
   * 7,340.91 — `8,500.00 x 19/22`, where 8,500.00 is her November base. Paid
   * the full 8,500.00 for that part month instead, the file states both figures
   * and the days behind them.
   *
   * Its own company, with October and November alone: the point is the rule,
   * not a second copy of the year. PAYG is held at the register's own figure
   * and net moved with gross, so the modified October still reconciles and
   * still passes the gate — a register the gate refused would prove nothing.
   */
  it("flags Ella Whitford's October when her base is a full period's", async () => {
    const PART_USER = "clerk_review_part_period";
    const user = await ensureUser(ctx.db, PART_USER, {
      email: "review-part-period@example.test",
    });
    await ctx.db.execute(sql`
      UPDATE companies
         SET currency_code = 'AUD',
             settings = COALESCE(settings, '{}'::jsonb) || '{"country":"AU"}'::jsonb
       WHERE id = ${user.companyId}
    `);
    await annualCaller(PART_USER).setFiscalStartMonth({ month: 7 });

    const october = AU_MONTHS[3]!;
    const november = AU_MONTHS[4]!;
    expect(october.start).toBe("2026-10-01");
    expect(november.start).toBe("2026-11-01");

    const num = (v: unknown) => Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0;
    const FULL_BASE = 8500;

    // Her November base, in October. Net moves with gross so the row still
    // balances; the super contribution moves with it so the Payday Super check
    // has nothing to say about a change this test is not about.
    const modified = rows(october.file).map((row) =>
      row["Employee ID"] === "QH-1048"
        ? {
            ...row,
            "Ordinary Hours": FULL_BASE.toFixed(2),
            "Gross Earnings": FULL_BASE.toFixed(2),
            "Net Pay": (FULL_BASE - num(row["PAYG Withholding"])).toFixed(2),
            "Superannuation Guarantee Contribution": (FULL_BASE * 0.12).toFixed(2),
          }
        : row,
    );

    let gross = 0;
    let net = 0;
    for (const row of modified) {
      gross += num(row["Gross Earnings"]);
      net += num(row["Net Pay"]);
    }

    const octoberLanded = await periodsCaller(PART_USER).ingest({
      rows: modified,
      mappings: mappingsFor(october.file),
      currencyCode: "AUD",
      periodStart: october.start,
      periodEnd: october.end,
      controlTotalGross: Math.round(gross * 100) / 100,
      controlTotalNet: Math.round(net * 100) / 100,
      periodType: "monthly" as const,
      filename: "october-modified.csv",
      payDate: null,
    });
    expect(octoberLanded.periodId).toBeTruthy();

    await periodsCaller(PART_USER).ingest({
      rows: rows(november.file),
      mappings: mappingsFor(november.file),
      currencyCode: "AUD",
      periodStart: november.start,
      periodEnd: november.end,
      ...controlTotals(november.file),
      periodType: "monthly" as const,
      filename: path.basename(november.file),
      payDate: null,
    });

    const { file } = await employeeFileCaller(PART_USER).get({
      externalId: "QH-1048",
      year: 2026,
      range: "full_year",
    });

    const flags = file.flags.filter((f) => f.type === "part_period_overpaid");
    expect(flags).toHaveLength(1);
    expect(flags[0]?.severity).toBe("warning");

    // The whole sentence, in the house money style: the review's acceptance is
    // the second half of it.
    expect(flags[0]?.description).toBe(
      "Hired 6 Oct 2026, so this period covers 19 of its 22 working days — but base pay is " +
        `${formatMoney(8500, "AUD")}, which is a full period's: 19/22 working days = ` +
        `${formatMoney(7340.91, "AUD")} expected; ${formatMoney(1159.09, "AUD")} over.`,
    );

    // On the October slot, not the November one it measured against.
    const octoberSlot = file.slots.find((slot) =>
      slot.runs.some((run) => run.periodStart === "2026-10-01"),
    );
    expect(flags[0]?.slotIndex).toBe(octoberSlot?.slot.index);
  }, 120_000);
});

/**
 * **Review PR 9.2: lead the Dashboard with what the pay run costs.**
 *
 * The comparison summary carried net and gross, and the headline KPI was net —
 * so on the one screen built to approve a pay run, the employer's own cost was
 * nowhere. The gap is not a rounding: Australian February to March 2027
 * reported a net rise of 64,436.21 against a cost rise of **106,347.21**, the
 * difference being a 72,000.00 bonus's PAYG and super. The US fortnight to 14
 * November reported +8,258.69 of net against **+14,399.22** of cost.
 *
 * Four fields on `AggregatedSummary`, and the endpoints are the registers' own
 * totals: gross plus every employer cost, summed per key and absolute per key
 * exactly as the annual engine's `buildCategoryTotals` does it, so the two
 * cannot disagree about one period.
 */
describe("PR 9.2: the pay run's cost, and the two halves of the movement", () => {
  /** AU_MONTHS index 8 is March 2027; pair 8 is February to March. */
  const febToMar = () => auRuns[7]!;

  it("reports the Australian March 2027 pay run at 609,087.87", () => {
    const { summary } = febToMar();

    // The two endpoints are the registers': 451,178.47 + 51,562.19 of super,
    // and 550,933.68 + 58,154.19.
    expect(summary.totalEmploymentCost.previous).toBeCloseTo(502_740.66, 2);
    expect(summary.totalEmploymentCost.current).toBeCloseTo(609_087.87, 2);
    expect(summary.totalEmploymentCost.absolute).toBeCloseTo(106_347.21, 2);
    // 21.15% stored; the card rounds it to the +21.2% the review quotes.
    expect(summary.totalEmploymentCost.percentage).toBeCloseTo(21.15, 2);

    // Gross plus employer costs, with nothing else in it.
    expect(summary.totalEmployerCosts.previous).toBeCloseTo(51_562.19, 2);
    expect(summary.totalEmployerCosts.current).toBeCloseTo(58_154.19, 2);
    expect(summary.totalEmploymentCost.current).toBeCloseTo(
      summary.totalGross.current + summary.totalEmployerCosts.current,
      2,
    );
  });

  /**
   * **Net is the smaller half of the story, and that is the finding.** Both
   * figures are right; leading with the first one made a 106,347.21 month read
   * as a 64,436.21 month.
   */
  it("keeps net beside it, 64,436.21 against the cost's 106,347.21", () => {
    const { summary } = febToMar();
    expect(summary.totalNet.absolute).toBeCloseTo(64_436.21, 2);
    expect(summary.totalGross.absolute).toBeCloseTo(99_755.21, 2);
    expect(summary.totalEmploymentCost.absolute).toBeCloseTo(106_347.21, 2);
  });

  it("reports the US fortnight to 14 November 2026 at 171,437.42", () => {
    const index = US_FILES.indexOf("payroll_2026-11-01_to_2026-11-14.csv");
    expect(index).toBeGreaterThan(0);
    const { summary } = usSummaries[index - 1]!;

    expect(summary.totalEmploymentCost.previous).toBeCloseTo(157_038.2, 2);
    expect(summary.totalEmploymentCost.current).toBeCloseTo(171_437.42, 2);
    expect(summary.totalEmploymentCost.absolute).toBeCloseTo(14_399.22, 2);
    // 9.17% stored, +9.2% on the card.
    expect(summary.totalEmploymentCost.percentage).toBeCloseTo(9.17, 2);
    expect(summary.totalNet.absolute).toBeCloseTo(8_258.69, 2);
  });

  /**
   * **One figure hides two.** December to January nets to −1,206.21 and reads
   * as a quiet month; 24 people were paid more and 6 were paid less, and the
   * larger of the two movements is the one nobody would have looked at.
   *
   * Continuing employees only: a first or a final pay is not a movement in
   * anybody's pay, and all 50 ids continue across this pair anyway.
   */
  it("splits the Australian December to January movement into 999.44 and -2,205.65", () => {
    // AU_MONTHS index 6 is January 2027; pair 6 is December to January.
    const { summary } = auRuns[5]!;

    expect(summary.increasesTotal).toBeCloseTo(999.44, 2);
    expect(summary.decreasesTotal).toBeCloseTo(-2_205.65, 2);
    // The pair that proves they are the halves and not two more totals.
    expect(summary.increasesTotal + summary.decreasesTotal).toBeCloseTo(
      summary.totalNet.absolute,
      2,
    );
  });
});

/**
 * **Review PR 9.1: a driver bridge, so the screen says why the cost moved.**
 *
 * `AggregatedSummary` had no driver fields at all, and the chart that looked
 * like an explanation was not one: "Variance by pay component" plotted every
 * column on one money axis, so Australian February to March 2027 drew bars
 * summing to 141,940.71 against a gross change of +99,755.21 — PAYG
 * withholding, employer super and overtime **hours** as dollars, all on the
 * same axis.
 *
 * The bridge's one hard property is that its lines sum to the change exactly,
 * and every test below asserts that as well as its own figures. A bridge that
 * nearly adds up is worse than none: a reader who checks it once and finds it
 * 300.00 out stops believing the screen.
 */
describe("PR 9.1: why the pay run cost what it did", () => {
  const lineOf = (summary: { drivers: DriverBridge }, id: DriverLineId) =>
    summary.drivers.lines.find((l) => l.id === id);

  const sumLines = (summary: { drivers: DriverBridge }) =>
    Math.round(summary.drivers.lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;

  /**
   * The Australian month the review costs out line by line. Every figure here
   * is the register's: the bonus is one Project Completion Bonus column, the
   * termination pay is the three payout columns on three leavers' rows, and the
   * base **fall** of 16,928.87 is ordinary hours down 42,721.15 against public
   * holiday pay up 36,202.08 — which is the kind of thing a single "gross is up
   * 99,755.21" headline cannot say.
   */
  it("explains the Australian February to March 2027 rise, to the cent", () => {
    const { summary } = auRuns[7]!;
    const { drivers } = summary;

    expect(drivers.basis).toBe("tec");
    expect(drivers.start).toBeCloseTo(502_740.66, 2);
    expect(drivers.end).toBeCloseTo(609_087.87, 2);
    expect(drivers.change).toBeCloseTo(106_347.21, 2);

    expect(lineOf(summary, "bonus_commission")?.amount).toBeCloseTo(72_000.0, 2);
    expect(lineOf(summary, "other_earnings")?.amount).toBeCloseTo(22_691.61, 2);
    expect(lineOf(summary, "overtime")?.amount).toBeCloseTo(20_865.46, 2);
    expect(lineOf(summary, "allowances")?.amount).toBeCloseTo(1_127.01, 2);
    expect(lineOf(summary, "base")?.amount).toBeCloseTo(-16_928.87, 2);
    expect(lineOf(summary, "employer_costs")?.amount).toBeCloseTo(6_592.0, 2);

    // Nobody joined or left between these two registers, so neither line is
    // raised at all — a zero line is not drawn.
    expect(lineOf(summary, "joiners")).toBeUndefined();
    expect(lineOf(summary, "leavers")).toBeUndefined();

    // Every earnings column of this register is categorised, so there is no
    // residual. `other` appearing here would mean a column nobody mapped.
    expect(lineOf(summary, "other")).toBeUndefined();
    expect(sumLines(summary)).toBeCloseTo(summary.totalEmploymentCost.absolute, 2);
    expect(sumLines(summary)).toBeCloseTo(106_347.21, 2);
  });

  /**
   * **One line, two facts.** The three termination columns are one
   * `other_earning` category and the bridge names each of them, because
   * "22,691.61 of one-off earnings" is not something a payroll manager can
   * check and "10,829.76 of unused annual leave" is.
   */
  it("names the columns behind the Australian termination-pay line", () => {
    const line = lineOf(auRuns[7]!.summary, "other_earnings");
    expect(line?.keys.map((k: { key: string }) => k.key).sort()).toEqual([
      "Annual Leave Loading on Termination",
      "Payment in Lieu of Notice",
      "Unused Annual Leave on Termination",
    ]);
    const total = (line?.keys ?? []).reduce((t: number, k: { amount: number }) => t + k.amount, 0);
    expect(total).toBeCloseTo(line?.amount ?? 0, 2);
  });

  it("explains the US fortnight to 14 November 2026, to the cent", () => {
    const index = US_FILES.indexOf("payroll_2026-11-01_to_2026-11-14.csv");
    const { summary } = usSummaries[index - 1]!;
    const { drivers } = summary;

    expect(drivers.start).toBeCloseTo(157_038.2, 2);
    expect(drivers.end).toBeCloseTo(171_437.42, 2);
    expect(drivers.change).toBeCloseTo(14_399.22, 2);

    // Commission is the only `bonus_commission` column that moved, and the
    // line names it.
    const variable = lineOf(summary, "bonus_commission");
    expect(variable?.amount).toBeCloseTo(10_446.59, 2);
    expect(variable?.keys.map((k: { key: string }) => k.key)).toEqual(["Commission"]);

    expect(lineOf(summary, "overtime")?.amount).toBeCloseTo(2_525.63, 2);
    expect(lineOf(summary, "employer_costs")?.amount).toBeCloseTo(1_427.0, 2);
    // Base did not move at all, so there is no line for it.
    expect(lineOf(summary, "base")).toBeUndefined();

    expect(lineOf(summary, "other")).toBeUndefined();
    expect(sumLines(summary)).toBeCloseTo(14_399.22, 2);
  });

  /**
   * **Across every comparison in both years**, which is the assertion that
   * would catch a line the engine forgets on a register nobody wrote a test
   * for. 11 Australian comparisons and 47 US ones, each reconciling to its own
   * `totalEmploymentCost`.
   */
  it("adds up on all 58 comparisons in both years", () => {
    for (const [i, run] of [...auRuns, ...usSummaries].entries()) {
      expect(sumLines(run.summary), `comparison ${i} does not reconcile`).toBeCloseTo(
        run.summary.totalEmploymentCost.absolute,
        2,
      );
      expect(run.summary.drivers.change).toBeCloseTo(run.summary.totalEmploymentCost.absolute, 2);
    }
  });

  /**
   * **A deduction is never a line.** PAYG withholding moved 35,319.00 between
   * February and March and employee super sacrifice is in the register too;
   * both sit *inside* gross, so a line for either would count the same money
   * twice. This is what the old component chart did.
   */
  it("never raises a line for money that is already inside gross", () => {
    const ids = new Set<string>(auRuns[7]!.summary.drivers.lines.map((l) => l.id));
    for (const forbidden of ["income_tax", "other_deduction", "retirement_employee"]) {
      expect(ids.has(forbidden)).toBe(false);
    }
    // And no quantity: overtime *hours* moved 274.50 in the same month.
    const keys = auRuns[7]!.summary.drivers.lines.flatMap((l) =>
      l.keys.map((k: { key: string }) => k.key),
    );
    expect(keys).not.toContain("Overtime Hours");
  });

  /**
   * **The chart that looked like an explanation, restricted to what it can say.**
   *
   * Review step 3 offered two ways out — replace the component chart or
   * restrict it to earnings — and this is the restriction. `componentBreakdown`
   * carries a `category` on every entry, so the Dashboard filters it to
   * `EARNING_CATEGORIES` and the bars then add to the **gross** movement, which
   * is a figure on the page.
   *
   * Unrestricted they add to something that is no figure at all: gross, plus
   * the tax withheld from that gross, plus the employer's cost on top of it.
   */
  it("restricts the component chart to earnings, so its bars add to gross", () => {
    const { summary } = auRuns[7]!;
    const earningCategories = new Set<string>(EARNING_CATEGORIES);

    const earningsOnly = summary.componentBreakdown
      .filter((c) => earningCategories.has(c.category))
      .reduce((t, c) => t + c.totalChange, 0);
    expect(earningsOnly).toBeCloseTo(summary.totalGross.absolute, 2);
    expect(earningsOnly).toBeCloseTo(99_755.21, 2);

    const everyMoneyColumn = summary.componentBreakdown.reduce((t, c) => t + c.totalChange, 0);
    expect(Math.abs(everyMoneyColumn - summary.totalGross.absolute)).toBeGreaterThan(1);
    expect(Math.abs(everyMoneyColumn - summary.totalNet.absolute)).toBeGreaterThan(1);
    expect(Math.abs(everyMoneyColumn - summary.totalEmploymentCost.absolute)).toBeGreaterThan(1);
  });

  /**
   * **The aggregate half**, which is a different question with a different
   * shape. 2026 is not 2025's workforce with different numbers on it, so a raw
   * category delta reads a headcount change as a pay rise: the headcount comes
   * out first at last year's cost per head, and every other line is stated per
   * head.
   *
   * Over the 22 slot-aligned periods the US years share — 2026 is missing the
   * register for 9–22 August, so 2025's 23 August period is left out of the
   * comparator too — every figure below is the review's own acceptance.
   */
  it("explains the US year against the one before it, to the cent", async () => {
    const { yoy } = await annualCaller(US_USER).getSummary({ year: 2026 });
    const drivers = yoy.drivers!;

    expect(yoy.comparablePeriods).toBe(22);
    expect(drivers.basis).toBe("tec");
    expect(drivers.start).toBeCloseTo(3_464_576.97, 2);
    expect(drivers.end).toBeCloseTo(3_602_310.64, 2);
    expect(drivers.change).toBeCloseTo(137_733.67, 2);

    const line = (id: DriverLineId) => drivers.lines.find((l) => l.id === id);

    /**
     * **Headcount comes out first, and it is priced on the figure the panel
     * prints.** The year-on-year strip shows the mean of the registers' row
     * counts beside "Cost per head" — 43.5 against 43.41 — so the bridge
     * divides by that. The mean of the period-end *employed* counts would give
     * −18,139.15 for the same step, and a reader cannot check a line against a
     * headcount that is nowhere on the screen.
     */
    expect(line("headcount")?.amount).toBeCloseTo(-7_240.5, 2);
    expect(yoy.previous.headcount).toBeCloseTo(43.5, 2);
    expect(yoy.current.headcount).toBeCloseTo(43.41, 2);

    expect(line("base")?.amount).toBeCloseTo(105_514.7, 2);
    expect(line("overtime")?.amount).toBeCloseTo(3_643.44, 2);
    expect(line("employer_costs")?.amount).toBeCloseTo(15_330.46, 2);

    /**
     * **The review's grouping is two categories, and the keys carry it.** It
     * reads "Bonus and retro +14,208.10, Commission +6,277.47" — but Retro Pay
     * classifies as `other_earning` (rule `one-off-earning`) while Bonus and
     * Commission are both `bonus_commission`, so the lines cannot be grouped
     * that way without the classifier lying about one of them. Naming the keys
     * reproduces the review's split exactly and keeps the categories honest.
     */
    const keyOf = (id: DriverLineId, key: string) =>
      line(id)?.keys.find((k: { key: string }) => k.key === key)?.amount;

    expect(keyOf("bonus_commission", "Bonus")).toBeCloseTo(9_946.9, 2);
    expect(keyOf("bonus_commission", "Commission")).toBeCloseTo(6_277.47, 2);
    expect(keyOf("other_earnings", "Retro Pay")).toBeCloseTo(4_261.2, 2);
    expect(
      (keyOf("bonus_commission", "Bonus") ?? 0) + (keyOf("other_earnings", "Retro Pay") ?? 0),
    ).toBeCloseTo(14_208.1, 2);

    // Both sides hold 22 periods, so there is no calendar step.
    expect(line("calendar")).toBeUndefined();

    /**
     * **One cent of rounding, and it is in `other` rather than hidden.** Each
     * line is `(after/HC₁ − before/HC₀) × HC₁` rounded on its own, so seven of
     * them need not add to the change to the cent before the residual is
     * taken. It is the same cent the review's own figures carry: 14,208.10 plus
     * 6,277.47 is 20,485.57 against a category total of 20,485.56. Folding it
     * into the largest line would make the bridge look tidier and the
     * arithmetic invisible.
     */
    expect(Math.abs(line("other")?.amount ?? 0)).toBeLessThanOrEqual(0.05);

    const sum = drivers.lines.reduce((t, l) => t + l.amount, 0);
    expect(Math.round(sum * 100) / 100).toBeCloseTo(137_733.67, 2);
  });

  /**
   * **A deduction is never a line here either.** Federal income tax, employee
   * Social Security and the 401(k) deferral all moved between the two years
   * and all sit inside gross.
   */
  it("raises no year-on-year line for money already inside gross", async () => {
    const { yoy } = await annualCaller(US_USER).getSummary({ year: 2026 });
    const keys = yoy.drivers!.lines.flatMap((l) => l.keys.map((k: { key: string }) => k.key));
    for (const inside of [
      "Federal Income Tax",
      "Employee Social Security",
      "401(k) Pre-Tax",
      "Medical Pre-Tax",
    ]) {
      expect(keys).not.toContain(inside);
    }
    // The employer side is a cost on top of gross, so it *is* a line.
    expect(keys).toContain("Employer Social Security");
  });
});

/**
 * Review PR 9.3: every exception says how much money is at stake.
 *
 * The acceptance is three figures, and each is checked against the thing that
 * actually prints it: the Dashboard tile reads `summary.exposure`, the annual
 * table reads `annual.getExceptions`.
 */
describe("PR 9.3: what each exception costs", () => {
  /**
   * Both year reports, read once. `getExceptions` builds an Employee File per
   * employee — 53 of them for the Australian year and 46 for the US one — so
   * calling it per assertion spent five of these where two will do, and the
   * last test, which needed both, ran long enough to trip the 30s timeout
   * whenever the machine was busy.
   */
  let auReport: Awaited<ReturnType<ReturnType<typeof annualCaller>["getExceptions"]>>;
  let usReport: typeof auReport;

  beforeAll(async () => {
    auReport = await annualCaller().getExceptions({ year: 2026 });
    usReport = await annualCaller(US_USER).getExceptions({ year: 2026 });
  }, 120_000);

  it("prices the Australian February tile at the duplicate payment, to the cent", () => {
    // auRuns[6] is the January → February 2027 pair, where QH-1004's salary
    // was paid twice. The review's acceptance: "the tile is at least
    // 13,173.33". It is exactly that, because the duplicate is the only
    // priced finding in the pair.
    const { summary } = auRuns[6]!;
    expect(summary.exposure.total).toBeGreaterThanOrEqual(13173.33);
    expect(summary.exposure.total).toBeCloseTo(13173.33, 2);
    expect(summary.exposure.byType).toEqual([
      { type: "possible_duplicate_payment", amount: 13173.33, count: 1 },
    ]);
    // The pay above a normal month, not the whole month: one of the two
    // payments was due.
    expect(summary.exposure.counted).toBe(1);
  });

  it("keeps the size of a base movement off the total", () => {
    /**
     * The March pair holds the *reversal* of the same duplicate: base pay
     * falls 13,173.33 as February's double unwinds. Counting it would charge
     * the company twice for one overpayment, which is why
     * `FlagExposure.counted` is false for a base movement — the flag keeps the
     * figure and the total does not take it.
     */
    const { results, summary } = auRuns[7]!;
    const fall = results
      .find((r) => r.employeeExternalId === "QH-1004")
      ?.anomalyFlags?.find((f) => f.type === "base_rate_change");
    expect(fall?.exposure?.amount).toBeCloseTo(13173.33, 2);
    expect(fall?.exposure?.counted).toBe(false);
    expect(summary.exposure.total).toBe(0);
    expect(summary.exposure.uncounted).toBeGreaterThan(0);
  });

  it("adds up the Australian year, with the uncertain super named apart", () => {
    const report = auReport;
    // The acceptance, exactly: 10,584.31 called by the check plus 728.15 that
    // rests on whether leave loading counts towards qualifying earnings.
    expect(report.totals.super).toBeCloseTo(10584.31, 2);
    expect(report.uncertain.super).toBeCloseTo(728.15, 2);
    // Together they are the answer key's 11,312.46 of unpaid super — and the
    // headline is the certain half, because adding the second would settle a
    // question the ATO's draft guidance has not.
    expect(report.totals.super + report.uncertain.super).toBeCloseTo(11312.46, 2);
    expect(report.totals.total).toBeCloseTo(23757.64, 2);
    expect(report.totals.total).toBe(report.totals.flags + report.totals.super);

    const group = (type: string) => report.groups.find((g) => g.type === type);
    // QH-1004's duplicate reaches the year table, which it could not before:
    // `buildEmployeeFlags` never passed the series to the detector, so
    // `checkDuplicatePayment` returned on `sample.length < 2` for every pair
    // and the Employee File — the one view holding the whole year — was the
    // only one that could not see a month's salary paid twice.
    expect(group("possible_duplicate_payment")?.amount).toBeCloseTo(13173.33, 2);
    expect(group("possible_duplicate_payment")?.worst[0]?.externalId).toBe("QH-1004");
    expect(report.totals.flags).toBeCloseTo(13173.33, 2);

    // The uncertain super is a row in the table with its figure, marked out of
    // the total — not folded in and not dropped.
    expect(group("super_guarantee_uncertain")?.inTotal).toBe(false);
    expect(group("super_guarantee_uncertain")?.amount).toBeCloseTo(728.15, 2);
    expect(group("super_guarantee_shortfall")?.inTotal).toBe(true);

    /**
     * The base movements are listed **with** their figures and none of it is in
     * the total: a group is wholly in or wholly out, because
     * `FlagExposure.counted` is a property of the rule. Printing a dash there
     * would hide a number the reader wants; adding it would double-count
     * QH-1004's duplicate (February's rise is already priced, and March's fall
     * is the same money) and would still miss QH-1020's 6,712.08, which is
     * neither of its two steps.
     */
    const movements = group("base_rate_change");
    expect(movements?.inTotal).toBe(false);
    expect(movements?.unquantified).toBe(0);
    expect(movements?.amount).toBeGreaterThan(0);
    expect(movements?.worst.map((w) => w.externalId)).toContain("QH-1004");
    // None of it reaches the headline, which is the duplicate plus the super.
    expect(report.totals.total).toBeCloseTo(23757.64, 2);

    // Every period of this year has a stored check, so the super figure is not
    // a floor for that reason.
    expect(report.uncheckedSuperPeriods).toBe(0);
  });

  it("adds up the US year above the review's floor, with every part traceable", () => {
    const report = usReport;
    const group = (type: string) => report.groups.find((g) => g.type === type);

    // The acceptance: "at least 12,746.54".
    expect(report.totals.total).toBeGreaterThanOrEqual(12746.54);
    expect(report.totals.total).toBeCloseTo(17921.27, 2);

    /**
     * Each of the review's four parts, and why two read higher than the
     * figures it quotes:
     *
     *   - **Paid after termination, 4,862.15 → 6,057.28.** The review's own
     *     item 1 defines this exposure as "gross plus employer cost for the
     *     periods after the date". PO-0218's two periods are 2,358.98 and
     *     2,503.17 of gross — the quoted 4,862.15 exactly — and 1,195.13 of
     *     employer cost on top.
     *   - **Social Security above the base, 3,979.60 → 7,959.20.** The review
     *     quotes the employee half. `UsStatutoryReport.totals.over` counts both
     *     deliberately: the employee's was withheld from them and the
     *     employer's was paid on top, and the employer reclaims both.
     */
    expect(group("paid_after_termination")?.amount).toBeCloseTo(6057.28, 2);
    expect(group("paid_after_termination")?.worst[0]?.externalId).toBe("PO-0218");
    expect(group("exempt_overtime")?.amount).toBeCloseTo(3313.44, 2);
    expect(group("employer_match_stopped")?.amount).toBeCloseTo(591.35, 2);
    expect(group("social_security_over_maximum")?.amount).toBeCloseTo(3979.6, 2);
    expect(group("employer_social_security_over_maximum")?.amount).toBeCloseTo(3979.6, 2);
    expect(report.totals.statutory).toBeCloseTo(7959.2, 2);

    /**
     * The statutory half is run **per period and `over` summed**, never
     * `overYearToDate` off the last register: `runUsStatutoryCheck` iterates
     * the rows it is given, so reading the final period alone would miss every
     * employee who crossed a limit and then left. Six periods carry a share of
     * PO-0101's excess and they add to the cumulative figure exactly once.
     */
    expect(group("social_security_over_maximum")?.flags).toBe(6);
    expect(group("social_security_over_maximum")?.employees).toBe(1);

    // 9–22 Aug 2026 is missing on purpose, and it is the fortnight PO-0101
    // actually crosses the wage base in — so the figure is a floor and says so.
    expect(report.incomplete).toBe(true);
    expect(report.statutoryNote).toContain("not uploaded");
    expect(report.slotsWithoutUpload).toBeGreaterThan(0);
  });

  it("says nothing about Australian super on the US year, and nothing about US limits on the Australian one", () => {
    // Two gates, each the engine's own: `readSuperCompliance` stores
    // `not_australian` for every US period, and `runUsStatutoryCheck` is not
    // called at all for a company Clarivo does not read as American.
    expect(usReport.totals.super).toBe(0);
    expect(usReport.uncertain.super).toBe(0);

    expect(auReport.totals.statutory).toBe(0);
    expect(auReport.statutoryNote).toBeNull();
  });
});

describe("PR 11.2: hours worked and overtime hours are different facts", () => {
  /**
   * **One bucket held both, so it stated neither.**
   *
   * Every hours column classified as `other_quantity`, so the US year reported
   * a single quantity of 76,846.9 — 72,632 regular hours plus 4,214.9 overtime
   * hours. No overtime share can be taken from that, because the numerator and
   * the denominator were already added together.
   */
  it("splits the US year's 76,846.9 into the two figures it was made of", async () => {
    const { hours, quantities } = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(hours.worked).toBeCloseTo(72632, 1);
    expect(hours.overtime).toBeCloseTo(4214.9, 1);
    // The sum is what the single bucket used to report.
    expect((hours.worked ?? 0) + (hours.overtime ?? 0)).toBeCloseTo(76846.9, 1);
    // And nothing is left behind in the catch-all for this register.
    expect(quantities.other_quantity).toBeUndefined();
  });

  it("states the overtime share against hours attended, not against regular alone", async () => {
    const { hours } = await annualCaller(US_USER).getSummary({ year: 2026 });

    // 4,214.9 / 76,846.9 = 5.485%, which prints as 5.5%.
    expect(hours.overtimeShare).toBeCloseTo(5.485, 2);
  });

  /**
   * Overtime belongs to the department that worked it. The 36.0 hours in
   * Operations are all PO-0106, who is marked Exempt — which is review PR 5.5's
   * finding, and it is still a flag; this figure is what makes it visible on
   * the annual view as well.
   */
  it("attributes the US overtime hours by department", async () => {
    const { departments } = await annualCaller(US_USER).getSummary({ year: 2026 });
    const byDept = Object.fromEntries(departments.map((d) => [d.department, d.overtimeHours]));

    expect(byDept["Warehouse"]).toBeCloseTo(2928.5, 1);
    expect(byDept["Transport"]).toBeCloseTo(1008.0, 1);
    expect(byDept["Customer Service"]).toBeCloseTo(242.4, 1);
    expect(byDept["Operations"]).toBeCloseTo(36.0, 1);
  });

  /**
   * The Australian register has an `Overtime Hours` column and an `FTE` column,
   * and `Ordinary Hours` is **money** — pay for ordinary time, which rule 2c
   * reads as base salary. So this year has overtime hours and no regular-hours
   * count, and the share is correctly not stated rather than invented from a
   * denominator that is not there.
   */
  it("reports the Australian overtime hours, and declines the share it cannot state", async () => {
    const { hours, departments } = await annualCaller().getSummary({ year: 2026 });

    expect(hours.overtime).toBeCloseTo(3165.5, 1);
    expect(hours.worked).toBeNull();
    expect(hours.overtimeShare).toBeNull();

    const byDept = Object.fromEntries(departments.map((d) => [d.department, d.overtimeHours]));
    expect(byDept["Site Operations"]).toBeCloseTo(2595.5, 1);
    expect(byDept["Plant & Equipment"]).toBeCloseTo(570.0, 1);
  });

  it("averages the Australian FTE column, and costs the year per FTE", async () => {
    const { hours } = await annualCaller().getSummary({ year: 2026 });

    expect(hours.avgFte).toBeCloseTo(47.48, 2);

    /**
     * **AUD 123,592.23, where the review states 123,593.**
     *
     * The 0.77 is the review's own figure being taken to the nearest currency
     * unit from a numerator rounded before the division; this divides the
     * year's total employment cost by the unrounded mean FTE, which is 47.4832
     * rather than the 47.48 printed above. Everything else in this sub-item
     * agrees exactly — 3,165.5 overtime hours, Site Operations 2,595.5, Plant &
     * Equipment 570.0, average FTE 47.48 — so the difference is a rounding
     * artefact in the stated figure and not in the pipeline. Pinned at the
     * value the pipeline actually produces, because a test that asserted
     * 123,593 would have to loosen its tolerance past the point where it could
     * catch a real change.
     */
    expect(hours.costPerFte).toBeCloseTo(123592.23, 2);
  });

  it("has no FTE figure for a register that maps no FTE column", async () => {
    // The US register has none, and "not mapped" must read as null rather than
    // as a confident zero.
    const { hours } = await annualCaller(US_USER).getSummary({ year: 2026 });

    expect(hours.avgFte).toBeNull();
    expect(hours.costPerFte).toBeNull();
    expect(hours.overtimePerFte).toBeNull();
  });
});

describe("PR 11.1: paid leave was invisible on a payroll product", () => {
  /**
   * **The panel read `absence_deduction` and `absence_days` only**, so both
   * sample companies were told "No absence columns are mapped" — and invited to
   * recategorise, which would have moved paid leave out of base pay and broken
   * the gross-to-net bridge. The leave was there the whole time.
   */
  it("finds the Australian annual and personal leave inside base pay", async () => {
    const { leave, categories } = await annualCaller().getSummary({ year: 2026 });

    expect(leave.byTag.annual).toBeCloseTo(216209.12, 2);
    expect(leave.byTag.personal).toBeCloseTo(56143.54, 2);

    // Still base pay. The tag reports; it does not reclassify.
    expect(categories.byKey["Annual Leave"]?.category).toBe("base_salary");
    expect(categories.byKey["Personal Leave"]?.category).toBe("base_salary");
  });

  it("states paid leave as a share of base", async () => {
    const { leave } = await annualCaller().getSummary({ year: 2026 });

    // Annual plus personal leave against base salary: 5.7%.
    const annualAndPersonal = (leave.byTag.annual ?? 0) + (leave.byTag.personal ?? 0);
    expect(annualAndPersonal).toBeCloseTo(272352.66, 2);
    expect(leave.shareOfBase).not.toBeNull();
  });

  it("counts personal leave in employee-periods, not in people", async () => {
    const { leave } = await annualCaller().getSummary({ year: 2026 });

    // 130 employee-months of personal leave across the year.
    expect(leave.personalOccurrences).toBe(130);
  });

  it("attributes personal leave to the department that took it", async () => {
    const { departments } = await annualCaller().getSummary({ year: 2026 });
    const byDept = Object.fromEntries(
      departments.map((d) => [d.department, d.personalLeaveTotal]),
    );

    expect(byDept["Site Operations"]).toBeCloseTo(23716.14, 2);
    // And it is the highest.
    const highest = [...departments].sort(
      (a, b) => b.personalLeaveTotal - a.personalLeaveTotal,
    )[0];
    expect(highest?.department).toBe("Site Operations");
  });

  it("separates Australian leave loading from the leave it is paid on", async () => {
    const { leave } = await annualCaller().getSummary({ year: 2026 });

    // "Annual Leave Loading" holds both words and is loading, not annual
    // leave — the order of the patterns is what decides that.
    expect(leave.byTag.loading).toBeCloseTo(24923.05, 2);
  });

  it("finds the US PTO that no classifier rule names", async () => {
    const { leave } = await annualCaller(US_USER).getSummary({ year: 2025 });

    /**
     * `PTO Pay` and `Holiday Pay` classify as `base_salary` through
     * `salary-bare` — the fallthrough every unrecognised earnings column takes.
     * A tag derived from the classifier rule alone would have missed every
     * dollar of this while catching the Australian columns.
     */
    expect(leave.byTag.annual).toBeCloseTo(91046.88, 2);
    expect(leave.byTag.public_holiday).toBeCloseTo(79357.04, 2);
  });
});

describe("PR 11.1: a month of leave is not a pay rise", () => {
  /**
   * **29 "Base rate" entries in a year with one real rate change.**
   *
   * Paid leave is base pay, so a month of annual leave moves money out of
   * "Ordinary Hours" and into "Annual Leave" and back the month after, while
   * what QH-1015 is paid does not change. Named per component, each of those
   * months produced two entries claiming the base rate had moved.
   */
  it("leaves QH-1015 with exactly one base-rate entry", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1015",
      year: 2026,
      range: "full_year" as const,
    });

    const baseRate = file.changeLog.filter((e) => e.kind === "base_rate");
    expect(baseRate).toHaveLength(1);

    // And it is the real one: the rate rose between the August and September
    // 2026 registers.
    expect(baseRate[0]?.fromSlot).toContain("Aug");
    expect(baseRate[0]?.toSlot).toContain("Sep");
  });

  it("logs the leave months as leave rather than dropping them", async () => {
    const { file } = await employeeFileCaller().get({
      externalId: "QH-1015",
      year: 2026,
      range: "full_year" as const,
    });

    // The movements are still visible — they are simply not called a rate
    // change. Deleting them would hide a month of leave entirely.
    expect(file.changeLog.some((e) => e.kind === "leave")).toBe(true);
  });
});

describe("PR 11.3: attrition by department, by type, and who left", () => {
  /**
   * **Turnover existed only for the whole company.** Every row carries a hire
   * date and names its department, and three of the five Australian leavers
   * were paid "Payment in Lieu of Notice" — so the data supported all of this
   * before any of it was reported.
   */
  it("gives each Australian department its own turnover", async () => {
    const { departments } = await annualCaller().getSummary({ year: 2026 });
    const byDept = Object.fromEntries(departments.map((d) => [d.department, d]));

    const site = byDept["Site Operations"];
    expect(site?.leavers).toBe(4);
    expect(site?.avgHeadcountEmployed).toBeCloseTo(24.83, 2);
    expect(site?.turnoverRate).toBeCloseTo(16.1, 1);
    expect(site?.smallGroup).toBe(false);
  });

  it("marks a rate taken over two people as a small group", async () => {
    const { departments } = await annualCaller().getSummary({ year: 2026 });
    const safety = departments.find((d) => d.department === "Safety & Quality");

    // 1 leaver over an average of 1.92 people. Arithmetically right, and it
    // says almost nothing about the department — so the figure is shown with
    // a note rather than hidden.
    expect(safety?.leavers).toBe(1);
    expect(safety?.avgHeadcountEmployed).toBeCloseTo(1.92, 2);
    expect(safety?.turnoverRate).toBeCloseTo(52, 0);
    expect(safety?.smallGroup).toBe(true);
  });

  it("infers an involuntary exit from what the final pay contained", async () => {
    const { attrition } = await annualCaller().getSummary({ year: 2026 });

    expect(attrition.byType.involuntary_inferred).toBe(3);
    expect(attrition.byType.voluntary_or_unknown).toBe(2);

    // "Involuntary (inferred)" says what it is: read from a component key, not
    // from a reason anybody recorded. No sample register maps a
    // termination-reason column, and nothing here pretends one did.
    expect(attrition.leavers).toHaveLength(5);
  });

  it("states tenure at exit and tenure of the people still there", async () => {
    const { attrition } = await annualCaller().getSummary({ year: 2026 });

    expect(attrition.tenure.exitAverageMonths).toBeCloseTo(54.2, 1);
    expect(attrition.tenure.currentAverageMonths).toBeCloseTo(70.9, 1);
    expect(attrition.tenure.underTwelveMonths).toBe(10);
    expect(attrition.tenure.currentHeadcount).toBe(49);
  });

  it("names each leaver with the department they left from", async () => {
    const { attrition } = await annualCaller().getSummary({ year: 2026 });

    // A leaver belongs to the department on their **last** row, not their
    // first, so a mid-year move counts against where they actually left.
    for (const leaver of attrition.leavers) {
      expect(leaver.department).not.toBe("");
      expect(leaver.terminationDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    const bySite = attrition.leavers.filter((l) => l.department === "Site Operations");
    expect(bySite).toHaveLength(4);
  });

  it("gives the US departments their own turnover too", async () => {
    const { departments } = await annualCaller(US_USER).getSummary({ year: 2026 });
    const byDept = Object.fromEntries(
      departments.map((d) => [d.department, d.turnoverRate]),
    );

    expect(byDept["Customer Service"]).toBeCloseTo(18.5, 1);
    expect(byDept["Transport"]).toBeCloseTo(17.2, 1);
    expect(byDept["Warehouse"]).toBeCloseTo(5.5, 1);
  });
});

describe("PR 11.3: a viewer sees the counts, not the names", () => {
  /**
   * The leavers table names individuals and states what their final pay was,
   * which is pay detail — so it follows `PAY_DETAIL_ROLES` rather than the
   * summary's own `memberProcedure`. The counts and the tenure averages stay:
   * how many people left and how long they had been there names nobody.
   */
  it("strips the names and the final pay for a viewer", async () => {
    const au = await ensureUser(ctx.db, AU_USER, { email: "review-au@example.test" });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${au.companyId}, 'viewer@review-au.test', 'viewer', 'viewer', 'clerk_review_au_viewer')
      ON CONFLICT (email) DO NOTHING
    `);

    const asViewer = await annualCaller("clerk_review_au_viewer").getSummary({ year: 2026 });

    expect(asViewer.attrition.leavers).toHaveLength(5);
    for (const leaver of asViewer.attrition.leavers) {
      expect(leaver.employeeName).toBeNull();
      expect(leaver.employeeExternalId).toBe("");
      expect(leaver.finalPay).toBe(0);
    }

    // The aggregates a viewer may see are untouched.
    expect(asViewer.attrition.byType.involuntary_inferred).toBe(3);
    expect(asViewer.attrition.tenure.exitAverageMonths).toBeCloseTo(54.2, 1);

    // And an admin still gets the table.
    const asAdmin = await annualCaller().getSummary({ year: 2026 });
    expect(asAdmin.attrition.leavers.every((l) => l.employeeExternalId !== "")).toBe(true);
  });
});

/* ======================================================================== */
/* PR 13 — small-group suppression.                                         */
/*                                                                          */
/* A department with one person in it reports that person's pay to everybody */
/* who can see a total. AU Management is an average headcount of 1 and       */
/* AUD 254,576.04, which is the General Manager's; US Executive is 1 and     */
/* USD 303,185.84, the CEO's. The figures below are the real pipeline's, not */
/* hand-computed, and they are the acceptance for this change.              */
/* ======================================================================== */

describe("PR 13: small-group suppression", () => {
  async function auViewer() {
    const au = await ensureUser(ctx.db, AU_USER, { email: "review-au@example.test" });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${au.companyId}, 'viewer@review-au.test', 'viewer', 'viewer', 'clerk_review_au_viewer')
      ON CONFLICT (email) DO NOTHING
    `);
    return "clerk_review_au_viewer";
  }

  async function usViewer() {
    const us = await ensureUser(ctx.db, US_USER, { email: "review-us@example.test" });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${us.companyId}, 'viewer@review-us.test', 'viewer', 'viewer', 'clerk_review_us_viewer')
      ON CONFLICT (email) DO NOTHING
    `);
    return "clerk_review_us_viewer";
  }

  it("merges the Australian year's two smallest departments for a viewer", async () => {
    const summary = await annualCaller(await auViewer()).getSummary({ year: 2026 });
    const byName = Object.fromEntries(summary.departments.map((d) => [d.department, d]));

    // Management (1 head, AUD 254,576.04) and Safety & Quality (2 heads,
    // AUD 258,420.39) reach 3 between them, so Finance & Admin at exactly 3
    // stays its own row.
    expect(byName["Management"]).toBeUndefined();
    expect(byName["Safety & Quality"]).toBeUndefined();
    expect(byName["Finance & Admin"]).toBeDefined();

    const merged = byName["Other (small teams)"];
    expect(merged).toBeDefined();
    expect(merged?.avgHeadcount).toBe(3);
    expect(merged?.actual).toBeCloseTo(512996.43, 2);
    expect(merged?.smallGroup).toBe(true);

    // A cost per head over a group assembled because its members are too small
    // to name is the one figure that would undo the merge.
    expect(merged?.costPerHeadFullYear).toBe(0);
    expect(merged?.costPerHeadYtd).toBe(0);
    expect(merged?.avgFte).toBeNull();

    expect(summary.smallGroupNote).toEqual({
      label: "Other (small teams)",
      departments: 2,
      headcount: 3,
      belowMinimum: false,
      minGroupSize: 3,
    });
  });

  it("borrows the US year's next smallest, because Executive is alone under 3", async () => {
    const summary = await annualCaller(await usViewer()).getSummary({ year: 2026 });
    const byName = Object.fromEntries(summary.departments.map((d) => [d.department, d]));

    // Executive is the only department under 3. Merging it alone would publish
    // a one-person group under a label claiming it is several, so Operations —
    // the next smallest, at exactly 3 — joins it.
    expect(byName["Executive"]).toBeUndefined();
    expect(byName["Operations"]).toBeUndefined();
    expect(byName["Finance & HR"]).toBeDefined();

    const merged = byName["Other (small teams)"];
    expect(merged?.avgHeadcount).toBe(4);
    expect(merged?.actual).toBeCloseTo(666064.44, 2);
    expect(summary.smallGroupNote?.departments).toBe(2);
  });

  it("leaves an admin exactly what they see today", async () => {
    const asAdmin = await annualCaller().getSummary({ year: 2026 });
    const byName = Object.fromEntries(asAdmin.departments.map((d) => [d.department, d]));

    expect(byName["Management"]?.avgHeadcount).toBe(1);
    expect(byName["Management"]?.actual).toBeCloseTo(254576.04, 2);
    expect(byName["Management"]?.costPerHeadFullYear).toBeCloseTo(254576.04, 2);
    expect(byName["Other (small teams)"]).toBeUndefined();
    expect(asAdmin.smallGroupNote).toBeNull();
  });

  it("keeps the company total, so the table still adds up", async () => {
    const viewer = await annualCaller(await auViewer()).getSummary({ year: 2026 });
    const admin = await annualCaller().getSummary({ year: 2026 });

    const sum = (rows: { actual: number }[]) =>
      Math.round(rows.reduce((t, d) => t + d.actual, 0) * 100) / 100;

    // Suppression merges rows; it never drops money. A table that does not sum
    // to the company total is worse than one that says "these three are
    // grouped because there are only three of them".
    expect(sum(viewer.departments)).toBeCloseTo(sum(admin.departments), 2);
    expect(viewer.departments).toHaveLength(admin.departments.length - 1);
  });

  it("closes the drill-down, which takes a department name", async () => {
    const viewer = await auViewer();

    // Suppressing the table while leaving this open would be theatre: a viewer
    // who knows the department is called "Management" would read the same
    // AUD 254,576.04 from here. `NOT_FOUND`, not `FORBIDDEN` — a refusal that
    // confirms the department exists gives away the fact being withheld.
    await expect(
      annualCaller(viewer).drillDown({ year: 2026, department: "Management" }),
    ).rejects.toThrow(/not found/i);

    // The group a viewer *can* see is still drillable.
    const merged = await annualCaller(viewer).drillDown({
      year: 2026,
      department: "Other (small teams)",
    });
    expect(merged.department?.avgHeadcount).toBe(3);

    // And an admin drills into the real department.
    const asAdmin = await annualCaller().drillDown({ year: 2026, department: "Management" });
    expect(asAdmin.department?.actual).toBeCloseTo(254576.04, 2);
  });

  it("suppresses the workbook, which leaves the product", async () => {
    const viewer = await annualCaller(await auViewer()).exportWorkbook({ year: 2026 });
    const wb = XLSX.read(Buffer.from(viewer.base64, "base64"), { type: "buffer" });
    const sheet = wb.Sheets["Departments"];
    expect(sheet).toBeDefined();
    const text = XLSX.utils.sheet_to_csv(sheet!);

    // "Executive · 1 · USD 303,185.84" in a spreadsheet that can be mailed on is
    // the strongest case for this change, and `exportWorkbook` is a
    // `memberProcedure`.
    expect(text).not.toContain("Management");
    expect(text).not.toContain("Safety & Quality");
    expect(text).toContain("Other (small teams)");

    const asAdmin = await annualCaller().exportWorkbook({ year: 2026 });
    const adminText = XLSX.utils.sheet_to_csv(
      XLSX.read(Buffer.from(asAdmin.base64, "base64"), { type: "buffer" }).Sheets["Departments"]!,
    );
    expect(adminText).toContain("Management");
  });

  it("stops suppressing when the company sets the minimum to 1", async () => {
    const viewer = await auViewer();
    /**
     * Through the real router, not raw SQL. `loadSummaryContext` memoises for
     * thirty seconds keyed on the procedure's inputs, and the context it caches
     * carries `minGroupSize` — so the write has to drop that memo or the table
     * does not move for half a minute. A raw UPDATE here would have passed
     * while the product was broken.
     */
    const settings = settingsRouter.createCaller({ userId: AU_USER, db: ctx.db } as never);
    await settings.updateCompany({ settings: { minGroupSize: 1 } });
    try {
      const summary = await annualCaller(viewer).getSummary({ year: 2026 });
      // 1 is how a company says "we do not want this" — nothing has a headcount
      // below 1 — rather than a separate boolean that could disagree with the
      // number beside it.
      expect(summary.departments.some((d) => d.department === "Management")).toBe(true);
      expect(summary.smallGroupNote).toBeNull();
    } finally {
      await settings.updateCompany({ unsetSettings: ["minGroupSize"] });
    }
  });
});

/* ======================================================================== */
/* PR 7.5 — say when a comparison spans a gap, and refuse a reversed pair.   */
/*                                                                          */
/* The US year holds 22 of the 23 elapsed fortnights: 9-22 Aug 2026 was      */
/* never uploaded. The pair from 26 Jul-8 Aug to 23 Aug-5 Sep 2026 spans it  */
/* and read like any other — a variance covering four weeks, presented as a  */
/* fortnight's movement.                                                     */
/* ======================================================================== */

describe("PR 7.5: the space between the two periods", () => {
  it("labels the one US pair that spans the missing fortnight", async () => {
    const spanning = usSummaries.filter((run) => (run.pairSpan?.skipped.length ?? 0) > 0);

    expect(spanning).toHaveLength(1);
    const skipped = spanning[0]!.pairSpan!.skipped;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.start).toBe("2026-08-09");
    expect(skipped[0]!.end).toBe("2026-08-22");

    // The dated label, not the code: "BW17" does not tell a reader which two
    // weeks are missing, which is the finding behind review PR 11's
    // `ExpectedSlot.label`.
    expect(spanNoteOf(spanning[0]!.pairSpan)).toMatch(/Aug 2026/);
  });

  it("labels no other US pair, and no AU pair at all", async () => {
    const quietUs = usSummaries.filter((run) => (run.pairSpan?.skipped.length ?? 0) === 0);
    expect(quietUs.length).toBe(usSummaries.length - 1);
    for (const run of quietUs) {
      expect(spanNoteOf(run.pairSpan)).toBe("");
      expect(run.pairSpan?.sameCadence).toBe(true);
    }

    // The Australian year is twelve of twelve, so every pair is adjacent.
    expect(auRuns).toHaveLength(11);
    for (const run of auRuns) {
      expect(run.pairSpan?.skipped).toEqual([]);
      expect(spanNoteOf(run.pairSpan)).toBe("");
    }
  });

  it("refuses a reversed pair, naming which period is earlier", async () => {
    // Every figure in a comparison is signed, so swapping the periods does not
    // mislabel the variance — it inverts it. A fall is reported as a rise,
    // correctly computed from the arguments and wrong about the payroll.
    await expect(
      comparisonsCaller().run({
        previousPeriodId: periodIds[3]!,
        currentPeriodId: periodIds[1]!,
      }),
    ).rejects.toThrow(/is earlier than the one picked as "previous"/);
  });

  it("refuses two registers for the same dates", async () => {
    // A re-upload or a supplementary run (review PR 12.7), not a
    // period-on-period comparison.
    await expect(
      comparisonsCaller().run({
        previousPeriodId: periodIds[2]!,
        currentPeriodId: periodIds[2]!,
      }),
    ).rejects.toThrow(/Both periods end on/);
  });
});

/* ======================================================================== */
/* PR 7.3 — one narrative on the Dashboard, labelled honestly.              */
/*                                                                          */
/* The page wrote its own prose: a negative variance without its minus      */
/* sign, the net variance described as "the total of the increases", and    */
/* "0 new employees were added this period". `ai.getNarrative` was never     */
/* called from the UI at all.                                               */
/* ======================================================================== */

describe("PR 7.3: the narrative the Dashboard shows", () => {
  it("returns deterministic prose, labelled rules, without spending a call", async () => {
    const run = auRuns[0]!;
    const narrative = await aiCaller().getNarrative({
      comparisonRunId: run.comparisonRun.id,
    });

    expect(narrative.source).toBe("rules");
    // CLAUDE.md: the UI must not label rule-based text with a model name.
    expect(narrative.model).toBeNull();
    expect(narrative.narrative?.summary).toBeTruthy();

    // Money through the formatter, so the currency is named and a negative
    // keeps its sign. The page's own text printed `money(Math.abs(...))` with
    // a "+" in front whenever the variance was not negative.
    expect(narrative.narrative?.summary).toContain("AUD");
    expect(narrative.narrative?.summary).not.toContain("$");
  });

  it("says nothing about new employees when there were none", async () => {
    // The old text always said "N new employees were added this period",
    // including "0 new employees were added this period".
    for (const run of auRuns) {
      const narrative = await aiCaller().getNarrative({
        comparisonRunId: run.comparisonRun.id,
      });
      const text = [
        narrative.narrative?.summary ?? "",
        ...(narrative.narrative?.highlights ?? []),
        ...(narrative.narrative?.concerns ?? []),
      ].join(" ");
      expect(text).not.toMatch(/\b0 new employees\b/);
    }
  });

  it("is readable by a viewer, who cannot generate one", async () => {
    const au = await ensureUser(ctx.db, AU_USER, { email: "review-au@example.test" });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${au.companyId}, 'viewer@review-au.test', 'viewer', 'viewer', 'clerk_review_au_viewer')
      ON CONFLICT (email) DO NOTHING
    `);

    const asViewer = await aiCaller("clerk_review_au_viewer").getNarrative({
      comparisonRunId: auRuns[0]!.comparisonRun.id,
    });
    // Reading costs nothing, so a viewer gets the text.
    expect(asViewer.narrative?.summary).toBeTruthy();
    expect(asViewer.source).toBe("rules");

    // Generating spends a Claude call, so it is an `editorProcedure`.
    await expect(
      aiCaller("clerk_review_au_viewer").generateNarrative({
        comparisonRunId: auRuns[0]!.comparisonRun.id,
      }),
    ).rejects.toThrow();
  });
});

/* ======================================================================== */
/* PR 14 — housekeeping.                                                    */
/* ======================================================================== */

describe("PR 14.3: the comparison reads the company's own tolerances", () => {
  it("flags the same movements the Employee File does", async () => {
    const us = await ensureUser(ctx.db, US_USER, { email: "review-us@example.test" });

    /**
     * `comparisons.run` passed only `{ currency }`, so it used
     * `DEFAULT_TOLERANCES` while the Employee File passed `scope.tolerances`
     * for the same company — two screens reading the same pair and disagreeing
     * about which movements are flagged, with nothing saying which was right.
     */
    const defaults = await comparisonsCaller(US_USER).run({
      previousPeriodId: usPeriodIds[usPeriodIds.length - 2]!,
      currentPeriodId: usPeriodIds[usPeriodIds.length - 1]!,
    });
    const flagged = (run: typeof defaults) =>
      run.results
        .filter((r) =>
          (r.anomalyFlags ?? []).some((f) => f.type === "net_change_beyond_tolerance"),
        )
        .map((r) => r.employeeExternalId)
        .sort();

    const atDefault = flagged(defaults);

    await ctx.db.execute(
      sql`UPDATE companies SET settings = settings || '{"tolerances":{"netChangePct":40}}'::jsonb WHERE id = ${us.companyId}`,
    );
    try {
      const raised = await comparisonsCaller(US_USER).run({
        previousPeriodId: usPeriodIds[usPeriodIds.length - 2]!,
        currentPeriodId: usPeriodIds[usPeriodIds.length - 1]!,
      });
      const atForty = flagged(raised);

      // 40% is twice the default of 20%, so the raised threshold can only ever
      // flag a subset. If the setting were still being ignored the two lists
      // would be identical.
      expect(atForty.length).toBeLessThan(atDefault.length);
      for (const id of atForty) expect(atDefault).toContain(id);
    } finally {
      await ctx.db.execute(
        sql`UPDATE companies SET settings = settings - 'tolerances'::text WHERE id = ${us.companyId}`,
      );
    }
  });

  it("survives a tolerance value nobody validated on the way in", async () => {
    const us = await ensureUser(ctx.db, US_USER, { email: "review-us@example.test" });
    // `settings` is jsonb with no validation on write. Spread into the
    // defaults, `null` overwrites 20 and every `Math.abs(delta) > tol` is
    // false — the flags go silently quiet. `parseTolerances` drops the bad key
    // and keeps the good one.
    await ctx.db.execute(
      sql`UPDATE companies SET settings = settings || '{"tolerances":{"netChangePct":null,"baseChangePct":50}}'::jsonb WHERE id = ${us.companyId}`,
    );
    try {
      const run = await comparisonsCaller(US_USER).run({
        previousPeriodId: usPeriodIds[usPeriodIds.length - 2]!,
        currentPeriodId: usPeriodIds[usPeriodIds.length - 1]!,
      });
      const netFlags = run.results.filter((r) =>
        (r.anomalyFlags ?? []).some((f) => f.type === "net_change_beyond_tolerance"),
      );
      expect(netFlags.length).toBeGreaterThan(0);
    } finally {
      await ctx.db.execute(
        sql`UPDATE companies SET settings = settings - 'tolerances'::text WHERE id = ${us.companyId}`,
      );
    }
  });
});

describe("PR 14.5: the annual workbook reads as words", () => {
  it("writes the cadence, the method and a person", async () => {
    const workbook = await annualCaller(US_USER).exportWorkbook({ year: 2026 });
    const wb = XLSX.read(Buffer.from(workbook.base64, "base64"), { type: "buffer" });
    const cover = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]!]!);

    // The US year is fortnightly. It wrote `bi_weekly` into a cell a finance
    // manager quotes from.
    expect(cover).toContain("Bi-weekly");
    expect(cover).not.toContain("bi_weekly");

    expect(cover).toContain("run rate");
    expect(cover).not.toContain("run_rate");

    // "Generated by" held a user UUID: it told the reader nothing and told
    // anybody who received the file one of the company's internal identifiers.
    expect(cover).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
    // The real name on the account, whatever `ensureUser` gave it — asserted
    // against the row rather than against a literal, so the test says "the
    // cell holds the person" and not "the cell holds this string".
    const row = await ctx.db.execute(
      sql`SELECT name, email FROM users WHERE clerk_user_id = ${US_USER}`,
    );
    const person = row.rows[0] as { name: string | null; email: string };
    expect(cover).toContain((person.name ?? "").trim() || person.email);
  });
});

describe("PR 14.4: \"affected\" is the people whose pay moved", () => {
  it("separates the changed from the compared in the AU Dec to Jan pair", async () => {
    /**
     * The card led with `affected.total`, which is everybody compared. This
     * pair has 48 people in it and 18 unchanged, so a card headed "Employees
     * affected" read 48 — arithmetically right and the wrong word, which is
     * worse: a reader takes 48 as the number of people to look at.
     *
     * The component has no test harness in this app, so what is pinned here is
     * the pair of figures it now reads: that they differ, and that the
     * headline is the smaller one.
     */
    const run = auRuns[5]!;
    const affected = run.summary.employeesAffected;

    expect(affected.unchanged).toBeGreaterThan(0);
    expect(affected.increased + affected.decreased).toBeLessThan(affected.total);

    // `total` is the compared population, so the three buckets account for it
    // exactly — which is what lets the caption read "of N compared".
    expect(affected.increased + affected.decreased + affected.unchanged).toBe(affected.total);
  });
});
