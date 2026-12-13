import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { annualRouter } from "@/server/routers/annual";
import { employeeFileRouter } from "@/server/routers/employee-file";

/**
 * **Review PR 12.7: a supplementary run must not replace the regular one.**
 *
 * `dedupePeriods` and the annual router's `valid_periods` CTE both kept the
 * newest upload per (cadence, start, end). That is right for a corrected
 * re-upload and silently wrong for a second pay run carrying the regular
 * period's own dates.
 *
 * The case is the US year's 22 Feb–7 Mar 2026 fortnight: regular pay of
 * 129,502.95 and the March bonus of 80,090.00, 209,592.95 together. Paid as a
 * separate run with the regular period's dates, the bonus superseded the
 * regular register and took **129,502.95** off the slot — in the annual view
 * and in the Employee File — leaving one info line, "1 superseded upload
 * ignored", as the only trace.
 */

const START = "2026-02-22";
const END = "2026-03-07";

let ctx: TestDb;

beforeAll(async () => {
  ctx = await createTestDb();
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

function periodsCaller(clerkUserId: string) {
  return payrollPeriodsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
function annualCaller(clerkUserId: string) {
  return annualRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}
function fileCaller(clerkUserId: string) {
  return employeeFileRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}

const MAP = (col: string, flags: Partial<Record<string, boolean>> = {}) => ({
  sourceColumn: col,
  mappedComponent: flags.component === true ? col : "",
  isEmployeeId: flags.id === true,
  isEmployeeName: flags.name === true,
  isDepartment: flags.dept === true,
  isGrossSalary: flags.gross === true,
  isNetSalary: flags.net === true,
});

/**
 * Two employees, each paid `gross` through one component. The register
 * reconciles — the component is the whole gross and the tax takes it to the
 * net — because the upload gate requires it of any register.
 */
function run(component: string, gross: number) {
  const cents = (n: number) => Math.round(n * 100) / 100;
  // Split to the cent and give the remainder to the first row, so the two rows
  // sum to `gross` exactly. 129,502.95 halves to 64,751.475, which is not a
  // payable amount — and the upload gate is right to refuse a register whose
  // gross minus its deductions misses its net by a cent.
  const first = cents(gross - cents(gross / 2));
  const second = cents(gross - first);

  const employee = (id: string, name: string, rowGross: number) => {
    const rowNet = cents(rowGross * 0.8);
    return {
      "Employee ID": id,
      "Employee Name": name,
      Department: "Warehouse",
      [component]: String(rowGross),
      // Exactly what takes this row's gross to this row's net.
      "Income Tax": String(cents(rowNet - rowGross)),
      "Gross Salary": String(rowGross),
      "Net Salary": String(rowNet),
    };
  };

  return {
    rows: [employee("US-1", "Ada", first), employee("US-2", "Grace", second)],
    mappings: [
      MAP("Employee ID", { id: true }),
      MAP("Employee Name", { name: true }),
      MAP("Department", { dept: true }),
      MAP("Gross Salary", { gross: true }),
      MAP("Net Salary", { net: true }),
      MAP(component, { component: true }),
      MAP("Income Tax", { component: true }),
    ],
    currencyCode: "USD" as const,
    periodType: "bi_weekly" as const,
    periodStart: START,
    periodEnd: END,
  };
}

describe("the March bonus paid as its own run", () => {
  it("adds to the slot instead of replacing the regular register", async () => {
    await ensureUser(ctx.db, "clerk_supp", { email: "supp@example.test" });
    const periods = periodsCaller("clerk_supp");

    await periods.ingest({
      ...run("Regular Pay", 129_502.95),
      filename: "payroll_2026-02-22_to_2026-03-07.csv",
      runKind: "regular",
    });
    await periods.ingest({
      ...run("Bonus", 80_090.0),
      filename: "bonus_2026-03.csv",
      runKind: "supplementary",
    });

    const summary = await annualCaller("clerk_supp").getSummary({ year: 2026 });
    const slot = summary.periods.find((p) => p.end === END);

    expect(slot?.gross).toBeCloseTo(209_592.95, 2);

    // No "1 superseded upload ignored": nothing was superseded.
    expect(summary.warnings.some((w) => w.code === "DUPLICATES_IGNORED")).toBe(false);

    // Both runs are in the register, and both reach the bridge.
    expect(summary.categories.byKey["Regular Pay"]?.total).toBeCloseTo(129_502.95, 2);
    expect(summary.categories.byKey["Bonus"]?.total).toBeCloseTo(80_090.0, 2);
  });

  it("reaches the Employee File too, which read the same figures", async () => {
    const { file } = await fileCaller("clerk_supp").get({
      externalId: "US-1",
      year: 2026,
      range: "full_year" as const,
    });

    // US-1's share of each run: 64,751.47 of the regular register and
    // 40,045.00 of the bonus. The odd cent of 129,502.95 goes to US-2, so this
    // is 104,796.47 and not 104,796.48 — the fixture splits to the cent
    // because the upload gate refuses a register that misses its net by one.
    const paid = file.slots.filter((s) => s.kind === "actual" || s.kind === "duplicate");
    const gross = paid.reduce((acc, s) => acc + (s.gross ?? 0), 0);
    expect(gross).toBeCloseTo(104_796.47, 2);

    /**
     * **Both runs land on one slot and are summed, and the slot is `actual`.**
     *
     * Not `duplicate`: that flag is for one employee with two rows in **one
     * period**, which is a register to question. Two pay runs in one fortnight
     * is the payroll working, and the Employee File summing every row is what
     * makes this tie to the register — decision 5 of
     * docs/EMPLOYEE_FILE_PLAN.md.
     */
    expect(paid.every((s) => s.kind === "actual")).toBe(true);
  });

  it("still supersedes a replacement upload of the same dates", async () => {
    await ensureUser(ctx.db, "clerk_repl", { email: "repl@example.test" });
    const periods = periodsCaller("clerk_repl");

    await periods.ingest({
      ...run("Regular Pay", 129_502.95),
      filename: "first.csv",
      runKind: "regular",
    });
    await periods.ingest({
      ...run("Regular Pay", 130_000.0),
      filename: "corrected.csv",
      runKind: "replacement",
    });

    const summary = await annualCaller("clerk_repl").getSummary({ year: 2026 });
    const slot = summary.periods.find((p) => p.end === END);

    // The replacement won, which is the whole assertion: the slot carries the
    // corrected figure and not the first upload's.
    expect(slot?.gross).toBeCloseTo(130_000.0, 2);

    // No DUPLICATES_IGNORED here, and that is not a regression. The annual
    // router's CTE supersedes in SQL, so the engine is handed one period and
    // has nothing to count. "1 superseded upload ignored" comes from the
    // Employee File's scope, which de-duplicates in TypeScript.
    expect(summary.warnings.some((w) => w.code === "DUPLICATES_IGNORED")).toBe(false);
  });

  it("keeps the pre-0017 rule where no kind was recorded", async () => {
    await ensureUser(ctx.db, "clerk_nokind", { email: "nokind@example.test" });
    const periods = periodsCaller("clerk_nokind");

    // No runKind at all, as every caller before 0017 sent.
    await periods.ingest({ ...run("Regular Pay", 129_502.95), filename: "a.csv" });
    await periods.ingest({ ...run("Regular Pay", 130_000.0), filename: "b.csv" });

    const summary = await annualCaller("clerk_nokind").getSummary({ year: 2026 });
    expect(summary.periods.find((p) => p.end === END)?.gross).toBeCloseTo(130_000.0, 2);

    const stored = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM payroll_periods WHERE run_kind IS NULL
    `);
    expect((stored.rows[0] as { n: number }).n).toBe(2);
  });
});
