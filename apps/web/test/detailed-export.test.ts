import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import * as XLSX from "xlsx";
import { createTestDb, type TestDb } from "./pglite-neon";
import { comparisonsRouter } from "@/server/routers/comparisons";

/**
 * `comparisons.exportWorkbook` against a Postgres-shaped database.
 *
 * Seeded like `annual-router.test.ts` and `employee-file-router.test.ts`: two
 * companies, three roles each, `createCaller` with `{ userId, db }`. Running
 * against PGlite rather than a mock is what makes this meaningful — `numeric`
 * comes back as a **string**, exactly as neon-http returns it, so a workbook
 * that forgot to convert at the boundary would write text into a money cell and
 * be caught here rather than in a spreadsheet nobody can sum.
 *
 * The run is created by calling `comparisons.run`, not by inserting rows: the
 * export then has to agree with the figures the real pipeline computed and
 * stored, which is the cross-check worth having. Two implementations of the
 * same total — `runComparison`'s and the export's — are compared against each
 * other.
 *
 * ## The acceptance figures this suite does not yet pin
 *
 * The review states its acceptance against an Australian 12-month sample year
 * (`samples/au-construction-fy2027/`). At the time this suite was written that
 * fixture set was **not on `main`** — it was in flight on another branch — so
 * the assertions below are the structural ones, which hold for any data and are
 * what catch a broken export. When those fixtures land, pin these:
 *
 *   - Dec 2026 -> Jan 2027: 48 rows, the net-change column sums to -1,206.21
 *   - Feb 2027 -> Mar 2027: 50 rows, current gross 550,933.68,
 *     current net 403,690.28
 *
 * The structural assertions stay when they are added. A figure is one year of
 * one fixture; "the net-change column sums to the run's own variance" is the
 * property, and it is the one that fails when the export breaks.
 */

type Role = "admin" | "manager" | "viewer";

interface Seeded {
  companyId: string;
  users: Record<Role, { id: string; clerkUserId: string }>;
}

let ctx: TestDb;
let acme: Seeded;
let globex: Seeded;

/** The run every assertion below reads, and the summary the pipeline stored. */
let runId: string;
let variance: number;
let acmeRowCount: number;
let globexRunId: string;

const WEB_ROOT = path.resolve(import.meta.dirname, "..");

async function seedCompany(
  db: TestDb["db"],
  opts: { name: string; slug: string; currency: string },
): Promise<Seeded> {
  const companyRes = await db.execute(sql`
    INSERT INTO companies (name, slug, currency_code)
    VALUES (${opts.name}, ${opts.slug}, ${opts.currency})
    RETURNING id
  `);
  const companyId = (companyRes.rows[0] as { id: string }).id;

  const users = {} as Seeded["users"];
  for (const role of ["admin", "manager", "viewer"] as Role[]) {
    const clerkUserId = `clerk_dx_${opts.slug}_${role}`;
    const res = await db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${companyId}, ${`${role}@${opts.slug}.test`}, ${role}, ${role}, ${clerkUserId})
      RETURNING id
    `);
    users[role] = { id: (res.rows[0] as { id: string }).id, clerkUserId };
  }

  return { companyId, users };
}

interface EmployeeSpec {
  externalId: string;
  name: string;
  department: string;
  gross: number;
  net: number;
  components: Record<string, number>;
}

async function seedPeriod(
  db: TestDb["db"],
  opts: {
    companyId: string;
    year: number;
    month: number;
    currency: string;
    employees: readonly EmployeeSpec[];
  },
): Promise<string> {
  const mm = String(opts.month).padStart(2, "0");
  const lastDay = new Date(Date.UTC(opts.year, opts.month, 0)).getUTCDate();
  const totalGross = opts.employees.reduce((a, e) => a + e.gross, 0);
  const totalNet = opts.employees.reduce((a, e) => a + e.net, 0);

  const periodRes = await db.execute(sql`
    INSERT INTO payroll_periods
      (company_id, period_type, period_start, period_end, currency_code, status, source,
       total_employees, total_gross, total_net)
    VALUES (${opts.companyId}, 'monthly', ${`${opts.year}-${mm}-01`},
            ${`${opts.year}-${mm}-${lastDay}`}, ${opts.currency}, 'ready', 'upload',
            ${opts.employees.length}, ${totalGross.toFixed(2)}, ${totalNet.toFixed(2)})
    RETURNING id
  `);
  const periodId = (periodRes.rows[0] as { id: string }).id;

  for (const e of opts.employees) {
    await db.execute(sql`
      INSERT INTO employee_snapshots
        (payroll_period_id, employee_external_id, employee_name, department,
         components, gross_salary, net_salary, currency_code)
      VALUES (${periodId}, ${e.externalId}, ${e.name}, ${e.department},
              ${JSON.stringify(e.components)}::jsonb,
              ${e.gross.toFixed(2)}, ${e.net.toFixed(2)}, ${opts.currency})
    `);
  }

  return periodId;
}

function callerFor(seeded: Seeded, role: Role) {
  return comparisonsRouter.createCaller({
    userId: seeded.users[role].clerkUserId,
    db: ctx.db,
  } as never);
}

/**
 * Invented people, invented figures. Four rows in the run: one increase, one
 * unchanged, one leaver and one joiner — so every branch of the net-change
 * definition is exercised by the tie-out rather than only the easy one.
 *
 * Previous net 4,000 + 2,400 + 1,700 = 8,100. Current 4,350 + 2,400 + 2,100 =
 * 8,850. The run's variance is therefore +750.00, and the column must sum to
 * it: +350 (E1) + 0 (E2) - 1,700 (E3 left) + 2,100 (E4 joined).
 */
const JUNE: EmployeeSpec[] = [
  {
    externalId: "E1",
    name: "Alice Monroe",
    department: "Engineering",
    gross: 5000,
    net: 4000,
    components: {
      "Base Salary": 5000,
      "Income Tax": 1000,
      "Employer Social Security": 450,
      "Absence Days": 1.5,
    },
  },
  {
    externalId: "E2",
    name: "Bilal Haddad",
    department: "Operations",
    gross: 3000,
    net: 2400,
    components: { "Base Salary": 3000, "Income Tax": 600, "Employer Social Security": 270 },
  },
  {
    externalId: "E3",
    name: "Dana Okafor",
    department: "Operations",
    gross: 2000,
    net: 1700,
    components: { "Base Salary": 2000, "Income Tax": 300 },
  },
];

const JULY: EmployeeSpec[] = [
  {
    externalId: "E1",
    name: "Alice Monroe",
    department: "Engineering",
    gross: 5500,
    net: 4350,
    components: {
      "Base Salary": 5500,
      "Income Tax": 1150,
      "Employer Social Security": 495,
      "Absence Days": 0.5,
    },
  },
  {
    externalId: "E2",
    name: "Bilal Haddad",
    department: "Operations",
    gross: 3000,
    net: 2400,
    components: { "Base Salary": 3000, "Income Tax": 600, "Employer Social Security": 270 },
  },
  {
    externalId: "E4",
    name: "Farah Nasser",
    department: "Engineering",
    gross: 2500,
    net: 2100,
    components: { "Base Salary": 2500, "Income Tax": 400, "Employer Social Security": 225 },
  },
];

beforeAll(async () => {
  ctx = await createTestDb();

  acme = await seedCompany(ctx.db, { name: "Acme Supplies", slug: "dx-acme", currency: "USD" });
  globex = await seedCompany(ctx.db, { name: "Globex", slug: "dx-globex", currency: "USD" });

  const june = await seedPeriod(ctx.db, {
    companyId: acme.companyId, year: 2026, month: 6, currency: "USD", employees: JUNE,
  });
  const july = await seedPeriod(ctx.db, {
    companyId: acme.companyId, year: 2026, month: 7, currency: "USD", employees: JULY,
  });

  /**
   * Two company overrides, so the categories the sheets depend on are the
   * company's own mapping rather than whatever the shared classifier's
   * vocabulary happens to do with these two headers today. That is also the
   * resolution order the export promises — override first, classifier second —
   * so this covers it.
   */
  for (const [key, category] of [
    ["Employer Social Security", "social_security_employer"],
    ["Absence Days", "absence_days"],
  ] as const) {
    await ctx.db.execute(sql`
      INSERT INTO component_categories (company_id, component_key, category)
      VALUES (${acme.companyId}, ${key}, ${category})
    `);
  }

  const run = await callerFor(acme, "admin").run({
    currentPeriodId: july,
    previousPeriodId: june,
  });
  runId = run.comparisonRun!.id;
  variance = run.summary.totalPayrollVariance.absolute;
  acmeRowCount = run.results.length;

  // Globex gets a run of its own, to be refused by name below.
  const gJune = await seedPeriod(ctx.db, {
    companyId: globex.companyId, year: 2026, month: 6, currency: "USD", employees: JUNE,
  });
  const gJuly = await seedPeriod(ctx.db, {
    companyId: globex.companyId, year: 2026, month: 7, currency: "USD", employees: JULY,
  });
  const gRun = await callerFor(globex, "admin").run({
    currentPeriodId: gJuly,
    previousPeriodId: gJune,
  });
  globexRunId = gRun.comparisonRun!.id;
}, 180_000);

afterAll(async () => {
  await ctx?.close();
});

/**
 * The workbook, read out of the actual bytes the user downloads.
 *
 * `cellNF` is what makes the number formats readable: they are written into the
 * file either way, but `XLSX.read` leaves `.z` undefined without it — so
 * "money is a number with a money format" could only be asserted as "money is
 * a number", which is half the requirement.
 */
function workbookOf(base64: string): XLSX.WorkBook {
  return XLSX.read(Buffer.from(base64, "base64"), { type: "buffer", cellNF: true });
}

function rowsOf(wb: XLSX.WorkBook, name: string): unknown[][] {
  const ws = wb.Sheets[name];
  if (!ws) throw new Error(`The workbook has no "${name}" sheet`);
  return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1 });
}

function columnIndex(header: unknown[], label: string): number {
  const index = header.indexOf(label);
  if (index === -1) throw new Error(`No "${label}" column; header is ${JSON.stringify(header)}`);
  return index;
}

async function exportFor(role: Role = "admin", format: "xlsx" | "csv" = "xlsx") {
  return callerFor(acme, role).exportWorkbook({ runId, format });
}

describe("it produces a real file", () => {
  it("returns xlsx bytes, not a promise of one later", async () => {
    const result = await exportFor();

    // A real xlsx is a zip, so the payload starts with the PK local-file header.
    expect(Buffer.from(result.base64, "base64").subarray(0, 2).toString("binary")).toBe("PK");
    expect(result.filename).toBe("acme-supplies-comparison-2026-07-31-vs-2026-06-30.xlsx");
    expect(result.mimeType).toContain("spreadsheetml");
    expect(result.rowCount).toBe(acmeRowCount);
  });

  it("carries the four specified sheets, and not the two deferred ones", async () => {
    const wb = workbookOf((await exportFor()).base64);
    expect(wb.SheetNames).toEqual(["Summary", "Employees", "Components", "Flags"]);
    // Review 9.1 and 9.3 define a Bridge sheet and a per-flag exposure amount.
    // Neither exists in this repo yet, so neither is invented here.
    expect(wb.SheetNames).not.toContain("Bridge");
    expect(rowsOf(wb, "Flags")[0]).not.toContain("Exposure");
  });

  /**
   * Review PR 12.3. Without these the file was a list of everything the
   * detector ever found, so the US year exported 345 commission warnings a
   * payroll manager had already settled — and whoever received the file could
   * not tell which of them anyone had looked at.
   */
  it("carries the review columns on the Flags sheet", async () => {
    const header = rowsOf(workbookOf((await exportFor()).base64), "Flags")[0];
    expect(header).toContain("Review");
    expect(header).toContain("Note");
  });

  it("reads Open for a flag nobody has recorded anything about", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Flags");
    const header = rows[0]!;
    const reviewAt = header.indexOf("Review");
    const noteAt = header.indexOf("Note");

    // Every flag here is untouched, which is what an unreviewed comparison
    // looks like. "Open" rather than an empty cell: the absence of a review is
    // the same fact as an open one, and a blank would read as missing data.
    for (const row of rows.slice(1)) {
      expect(row[reviewAt]).toBe("Open");
      expect(row[noteAt]).toBe("");
    }
  });
});

describe("the Employees sheet", () => {
  it("has exactly one row per employee in the run", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Employees");
    expect(rows.length - 1).toBe(acmeRowCount);
    expect(rows.length - 1).toBe(4);

    const header = rows[0]!;
    const idColumn = columnIndex(header, "Employee ID");
    const ids = rows.slice(1).map((r) => r[idColumn]);
    expect([...ids].sort()).toEqual(["E1", "E2", "E3", "E4"]);
    // One row each: no employee appears twice.
    expect(new Set(ids).size).toBe(ids.length);
  });

  /**
   * **The assertion that catches a broken export.**
   *
   * The column is the movement the run's own headline is made of, so it has to
   * add up to it — to the cent, not approximately. A joiner contributes its
   * whole current net and a leaver its whole previous net, which is where an
   * export that quietly used the stored `net_delta` (0 for both) would part
   * company with the dashboard.
   */
  it("sums its net-change column to the run's variance, to the cent", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Employees");
    const column = columnIndex(rows[0]!, "Net change");

    const total = rows.slice(1).reduce((a, r) => a + Number(r[column]), 0);

    expect(Math.round(total * 100)).toBe(Math.round(variance * 100));
    expect(total).toBeCloseTo(750, 2);
  });

  it("writes money as numbers with the currency's decimals, never as text", async () => {
    const wb = workbookOf((await exportFor()).base64);
    const ws = wb.Sheets["Employees"]!;
    const header = rowsOf(wb, "Employees")[0]!;

    for (const label of ["Previous gross", "Current gross", "Previous net", "Current net", "Net change"]) {
      const cell = ws[XLSX.utils.encode_cell({ r: 1, c: columnIndex(header, label) })];
      expect(cell, label).toBeDefined();
      expect(cell!.t, label).toBe("n");
      expect(typeof cell!.v, label).toBe("number");
      // USD: two minor units, and a number format rather than a formatted string.
      expect(cell!.z, label).toBe("#,##0.00");
    }

    const pct = ws[XLSX.utils.encode_cell({ r: 1, c: columnIndex(header, "Net change %") })];
    expect(pct!.t).toBe("n");
    expect(pct!.z).toBe('0.0"%"');
  });

  /**
   * A departed employee has no current figure, and an empty cell is the honest
   * rendering: a 0 there would be a claim that someone was paid nothing.
   */
  it("leaves a departed employee's current cells empty rather than zero", async () => {
    const wb = workbookOf((await exportFor()).base64);
    const rows = rowsOf(wb, "Employees");
    const header = rows[0]!;
    const row = rows.slice(1).find((r) => r[columnIndex(header, "Employee ID")] === "E3")!;

    expect(row[columnIndex(header, "Status")]).toBe("departed");
    expect(row[columnIndex(header, "Current net")]).toBeUndefined();
    expect(Number(row[columnIndex(header, "Net change")])).toBeCloseTo(-1700, 2);
  });
});

describe("the Summary sheet", () => {
  function labelled(rows: unknown[][], label: string): unknown[] {
    const row = rows.find((r) => r[0] === label);
    if (!row) throw new Error(`The Summary sheet has no "${label}" row`);
    return row;
  }

  it("states both periods, the currency and the gross, net and employer cost", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Summary");

    expect(labelled(rows, "Company")[1]).toBe("Acme Supplies");
    expect(labelled(rows, "Currency")[1]).toBe("USD");

    const current = labelled(rows, "Current period");
    // **"Jul 2026", not "July 2026"** (review PR 12.5). The period label is now
    // the slot label `assignSlot` gives, so the workbook, the periods list and
    // the annual view name a register with the same words as well as the same
    // month — the old long form was a fourth spelling of the same thing.
    expect(current[1]).toBe("Jul 2026");
    expect(current[2]).toBe("2026-07-01");
    expect(current[3]).toBe("2026-07-31");
    expect(labelled(rows, "Previous period")[1]).toBe("Jun 2026");

    // Previous 5,000 + 3,000 + 2,000; current 5,500 + 3,000 + 2,500.
    const gross = labelled(rows, "Gross");
    expect(Number(gross[1])).toBeCloseTo(10_000, 2);
    expect(Number(gross[2])).toBeCloseTo(11_000, 2);

    const net = labelled(rows, "Net");
    expect(Number(net[1])).toBeCloseTo(8_100, 2);
    expect(Number(net[2])).toBeCloseTo(8_850, 2);
    expect(Number(net[3])).toBeCloseTo(variance, 2);

    // Employer-side components only, resolved through the company's override:
    // 450 + 270 previously, 495 + 270 + 225 now. Outside gross either way.
    const employer = labelled(rows, "Employer cost");
    expect(Number(employer[1])).toBeCloseTo(720, 2);
    expect(Number(employer[2])).toBeCloseTo(990, 2);
  });

  it("states headcount, joiners, leavers and the flag counts by severity", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Summary");

    const headcount = labelled(rows, "Headcount");
    expect(Number(headcount[1])).toBe(3);
    expect(Number(headcount[2])).toBe(3);

    expect(Number(labelled(rows, "Joiners")[1])).toBe(1);
    expect(Number(labelled(rows, "Leavers")[1])).toBe(1);
    expect(Number(labelled(rows, "Employees unchanged")[1])).toBe(1);
    expect(Number(labelled(rows, "Employees in total")[1])).toBe(4);

    // Present and numeric by severity; the rule that produces each flag is the
    // anomaly detector's own business and has its own suite.
    const severities = ["Critical", "Warning", "Info"].map((s) => Number(labelled(rows, s)[1]));
    for (const count of severities) expect(Number.isFinite(count)).toBe(true);
    expect(severities.reduce((a, b) => a + b, 0)).toBe(
      Number(labelled(rows, "All severities")[1]),
    );
  });

  /** A null must never read as zero, so the gaps are counted on their own line. */
  it("counts the employees whose gross or net was absent", async () => {
    const rows = rowsOf(workbookOf((await exportFor()).base64), "Summary");
    expect(Number(labelled(rows, "Employees with no gross figure")[1])).toBe(0);
    expect(Number(labelled(rows, "Employees with no net figure")[1])).toBe(0);
  });
});

describe("the Components sheet", () => {
  it("has one row per employee per component", async () => {
    const wb = workbookOf((await exportFor()).base64);
    const rows = rowsOf(wb, "Components");
    const header = rows[0]!;
    const idColumn = columnIndex(header, "Employee ID");
    const componentColumn = columnIndex(header, "Component");

    const pairs = rows.slice(1).map((r) => `${r[idColumn]}|${r[componentColumn]}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    expect(pairs.length).toBeGreaterThan(acmeRowCount);
  });

  /**
   * Not every number on a payroll screen is money. An absence day run through
   * a money format is the Employee File's "USD 1.00 -> USD 0.50" defect in a
   * cell format.
   */
  it("gives a quantity its own format, not the money one", async () => {
    const wb = workbookOf((await exportFor()).base64);
    const ws = wb.Sheets["Components"]!;
    const rows = rowsOf(wb, "Components");
    const header = rows[0]!;
    const componentColumn = columnIndex(header, "Component");

    const index = rows.findIndex((r) => r[componentColumn] === "Absence Days");
    expect(index).toBeGreaterThan(0);

    const previous = ws[XLSX.utils.encode_cell({ r: index, c: columnIndex(header, "Previous") })];
    expect(previous!.t).toBe("n");
    expect(previous!.v).toBeCloseTo(1.5, 4);
    expect(previous!.z).toBe("#,##0.0###");

    const salaryIndex = rows.findIndex((r) => r[componentColumn] === "Base Salary");
    const salary = ws[XLSX.utils.encode_cell({ r: salaryIndex, c: columnIndex(header, "Previous") })];
    expect(salary!.z).toBe("#,##0.00");
  });

  it("carries only the columns asked for", async () => {
    const result = await callerFor(acme, "admin").exportWorkbook({
      runId,
      format: "xlsx",
      columns: ["Base Salary"],
    });
    const rows = rowsOf(workbookOf(result.base64), "Components");
    const componentColumn = columnIndex(rows[0]!, "Component");
    expect(new Set(rows.slice(1).map((r) => r[componentColumn]))).toEqual(new Set(["Base Salary"]));
  });
});

/** The three bytes Excel needs to read a UTF-8 CSV as UTF-8. */
const BOM = [0xef, 0xbb, 0xbf];

/**
 * The CSV text with its byte-order mark removed, by bytes rather than by a
 * regex: the mark is three bytes of file format, and matching it as a character
 * means writing U+FEFF into this source, where it is invisible and where
 * `no-irregular-whitespace` rightly objects to it.
 */
function csvBody(base64: string): string {
  const bytes = Buffer.from(base64, "base64");
  const hasBom = bytes.subarray(0, 3).equals(Buffer.from(BOM));
  return (hasBom ? bytes.subarray(3) : bytes).toString("utf8");
}

describe("the CSV", () => {
  it("begins with a UTF-8 BOM and the header row", async () => {
    const result = await exportFor("admin", "csv");
    const bytes = Buffer.from(result.base64, "base64");

    // EF BB BF, or Excel on Windows decodes the file in the system codepage.
    expect([...bytes.subarray(0, 3)]).toEqual(BOM);
    expect(result.filename).toMatch(/\.csv$/);
    expect(result.mimeType).toBe("text/csv;charset=utf-8");
    expect(result.sheets).toEqual(["Employees"]);

    const lines = csvBody(result.base64).split("\r\n");
    expect(lines[0]).toBe(
      "Employee ID,Employee,Department,Status,Previous gross,Current gross,Gross change," +
        "Gross change %,Previous net,Current net,Net change,Net change %,Flags",
    );
  });

  it("holds the Employees sheet and nothing else, row for row", async () => {
    const csv = csvBody((await exportFor("admin", "csv")).base64);
    const xlsxRows = rowsOf(workbookOf((await exportFor()).base64), "Employees");

    expect(csv.split("\r\n").length).toBe(xlsxRows.length);
  });

  it("writes money unformatted, so a consumer parses a number", async () => {
    const csv = csvBody((await exportFor("admin", "csv")).base64);
    const row = csv.split("\r\n").find((l) => l.startsWith("E1,"))!;
    const cells = row.split(",");

    // No thousands separator and no currency code: "5000.00", not "USD 5,000.00".
    expect(cells).toContain("5000.00");
    for (const cell of cells) expect(cell).not.toMatch(/USD|,\d{3}/);
  });
});

describe("the filters on screen reach the file", () => {
  it("narrows to one department", async () => {
    const result = await callerFor(acme, "admin").exportWorkbook({
      runId,
      format: "xlsx",
      filters: { department: "Engineering" },
    });
    const rows = rowsOf(workbookOf(result.base64), "Employees");
    const header = rows[0]!;
    expect(rows.slice(1).map((r) => r[columnIndex(header, "Employee ID")]).sort()).toEqual([
      "E1",
      "E4",
    ]);
    expect(result.rowCount).toBe(2);
  });

  it("narrows by status and by search, and retotals the Summary to match", async () => {
    const result = await callerFor(acme, "admin").exportWorkbook({
      runId,
      format: "xlsx",
      filters: { status: "increased" },
    });
    const wb = workbookOf(result.base64);
    const rows = rowsOf(wb, "Employees");
    expect(rows.length - 1).toBe(1);

    // The tie-out is a property of the export, not of the unfiltered case: the
    // Summary describes the rows exported, so the column still sums to it.
    const column = columnIndex(rows[0]!, "Net change");
    const total = rows.slice(1).reduce((a, r) => a + Number(r[column]), 0);
    const net = rowsOf(wb, "Summary").find((r) => r[0] === "Net")!;
    expect(Math.round(total * 100)).toBe(Math.round(Number(net[3]) * 100));

    const byName = await callerFor(acme, "admin").exportWorkbook({
      runId,
      format: "xlsx",
      filters: { search: "farah" },
    });
    expect(byName.rowCount).toBe(1);
  });
});

describe("the role and tenancy gates", () => {
  it("lets an admin and a manager export", async () => {
    for (const role of ["admin", "manager"] as Role[]) {
      const result = await exportFor(role);
      expect(result.rowCount).toBe(acmeRowCount);
    }
  });

  /**
   * The file leaves the product, which is a different act from reading the
   * table on screen — so this is a `payDetailProcedure` even though
   * `comparisons.getById` behind the table is a `memberProcedure`.
   */
  it("refuses a viewer", async () => {
    await expect(exportFor("viewer")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(exportFor("viewer")).rejects.toThrow(/admin or manager role/i);
  });

  it("answers NOT_FOUND for another company's run, never FORBIDDEN", async () => {
    await expect(
      callerFor(acme, "admin").exportWorkbook({ runId: globexRunId, format: "xlsx" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("tells the page whether to offer the button at all", async () => {
    // `comparisons.run` answers the role question, so the UI never re-derives
    // it. Hiding the button is courtesy; the procedure above is the boundary.
    const period = await ctx.db.execute(sql`
      SELECT id FROM payroll_periods WHERE company_id = ${acme.companyId} ORDER BY period_end
    `);
    const ids = period.rows.map((r) => (r as { id: string }).id);
    const asViewer = await callerFor(acme, "viewer").run({
      currentPeriodId: ids[1]!,
      previousPeriodId: ids[0]!,
    });
    expect(asViewer.canExport).toBe(false);

    const asManager = await callerFor(acme, "manager").run({
      currentPeriodId: ids[1]!,
      previousPeriodId: ids[0]!,
    });
    expect(asManager.canExport).toBe(true);
  });
});

describe("the export history", () => {
  it("files one completed row per export, under the caller's company", async () => {
    const before = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM export_history WHERE company_id = ${acme.companyId}
    `);
    await exportFor("admin", "csv");
    const after = await ctx.db.execute(sql`
      SELECT count(*)::int AS n, max(status) AS status, max(format) AS format
      FROM export_history WHERE company_id = ${acme.companyId}
    `);

    expect((after.rows[0] as { n: number }).n).toBe((before.rows[0] as { n: number }).n + 1);
    expect((after.rows[0] as { status: string }).status).toBe("completed");

    // Nothing is stored — the bytes went to the browser — so there is no
    // `fileKey` to point at and no job waiting to fill one in.
    const keys = await ctx.db.execute(sql`
      SELECT file_key AS "fileKey" FROM export_history WHERE company_id = ${acme.companyId}
    `);
    for (const row of keys.rows) expect((row as { fileKey: string | null }).fileKey).toBeNull();
  });
});

/**
 * The stubs are gone, asserted as source.
 *
 * There is no DOM here — `apps/web/vitest.config.ts` sets `environment: "node"`
 * and the repo has no jsdom — so this is the source-assertion style
 * `test/trial-paywall-ui.test.ts` and `test/annual-ui.test.ts` use. What it
 * honestly covers is a structural property: that the sleep-and-log stub is not
 * in the file any more and cannot quietly come back.
 */
describe("no stub remains", () => {
  function read(relative: string): string {
    return fs.readFileSync(path.join(WEB_ROOT, relative), "utf8");
  }

  /** Comments are prose about the defect ("was a `setTimeout`"), not the defect. */
  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  }

  it("leaves no sleep and no console.log in the detailed page", () => {
    const code = stripComments(read("src/app/(main)/detailed/page.tsx"));
    expect(code).not.toContain("setTimeout");
    expect(code).not.toContain("console.log");
    // And it does what the button promises instead.
    expect(code).toContain("exportWorkbook.mutateAsync");
    expect(code).toContain("link.download = result.filename");
  });

  it("has removed the duplicate export hook", () => {
    expect(fs.existsSync(path.join(WEB_ROOT, "src/hooks/use-export.ts"))).toBe(false);
  });

  /**
   * The other two stubs went the same way, once the upload work had an answer
   * to go with them.
   *
   * `use-upload.ts` was a second stub of exactly the shape this PR took out of
   * the export: five awaited sleeps to animate a progress bar, then
   * `{ periodId: crypto.randomUUID(), employeeCount: 16 }` for an upload it had
   * never performed — a fabricated success carrying a plausible id. `use-ai.ts`
   * called `@saas/ai` from a `"use client"` module, which wants the Anthropic
   * key in the browser.
   *
   * Nothing imported either. The real paths are
   * `components/payroll-periods/upload-modal.tsx` with the `checkData` and
   * `ingest` mutations, and the `ai.*` router.
   */
  it("has removed the upload and AI stubs", () => {
    expect(fs.existsSync(path.join(WEB_ROOT, "src/hooks/use-upload.ts"))).toBe(false);
    expect(fs.existsSync(path.join(WEB_ROOT, "src/hooks/use-ai.ts"))).toBe(false);
  });

  it("leaves no console.log and no new sleep under src/hooks", () => {
    /**
     * `use-debounce.ts` is a real `setTimeout` — it **is** the debounce, and it
     * is the only hook left that may hold one. `use-upload.ts` was the second
     * entry here and is now deleted, so a new sleep under `src/hooks` fails
     * this test rather than joining a list.
     */
    const sleepers = new Set(["use-debounce.ts"]);
    const hooks = fs.readdirSync(path.join(WEB_ROOT, "src/hooks"));

    for (const file of hooks) {
      const code = stripComments(read(`src/hooks/${file}`));
      expect(code, file).not.toContain("console.log");
      if (!sleepers.has(file)) expect(code, file).not.toContain("setTimeout");
    }

    for (const known of sleepers) expect(hooks, known).toContain(known);
  });

  it("has no second, dead export path behind the working one", () => {
    // `generateExcel` was called by nothing and `generatePdf` returned HTML in a
    // buffer it labelled a PDF. `exports.requestExport` queued a `pending` row
    // no worker existed to process.
    expect(fs.existsSync(path.join(WEB_ROOT, "src/server/export/excel-generator.ts"))).toBe(false);
    expect(fs.existsSync(path.join(WEB_ROOT, "src/server/export/pdf-generator.ts"))).toBe(false);
    expect(stripComments(read("src/server/routers/exports.ts"))).not.toContain("requestExport");
  });

  it("offers no format that does nothing", () => {
    // The PDF item is removed rather than left inert: see the note in
    // `export-button.tsx` for why a print path here is not a stylesheet.
    const code = stripComments(read("src/components/detailed-view/export-button.tsx"));
    expect(code).not.toContain('"pdf"');
    expect(code).toContain('value: DetailedExportFormat');
  });
});
