import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { comparisonsRouter } from "@/server/routers/comparisons";

/**
 * **Review PR 12.1: the Dashboard opens on the comparison it already has.**
 *
 * `comparisons.run` inserted unconditionally, so pressing Compare twice on one
 * pair wrote two `comparison_runs` rows and two full sets of
 * `comparison_results`. And the Dashboard preselected periods then waited for
 * a click, so arriving showed an empty screen with a button on a company whose
 * comparisons were already stored.
 */

let ctx: TestDb;

beforeAll(async () => {
  ctx = await createTestDb();
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

const caller = (clerkUserId: string) => ({
  periods: payrollPeriodsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never),
  comparisons: comparisonsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never),
});

const MAP = (col: string, flags: Partial<Record<string, boolean>> = {}) => ({
  sourceColumn: col,
  mappedComponent: flags.component === true ? col : "",
  isEmployeeId: flags.id === true,
  isEmployeeName: flags.name === true,
  isDepartment: flags.dept === true,
  isGrossSalary: flags.gross === true,
  isNetSalary: flags.net === true,
});

function month(start: string, end: string, gross: number, filename: string) {
  const cents = (n: number) => Math.round(n * 100) / 100;
  const employee = (id: string, name: string, rowGross: number) => {
    const rowNet = cents(rowGross * 0.8);
    return {
      "Employee ID": id,
      "Employee Name": name,
      Department: "Operations",
      "Basic Salary": String(rowGross),
      "Income Tax": String(cents(rowNet - rowGross)),
      "Gross Salary": String(rowGross),
      "Net Salary": String(rowNet),
    };
  };
  const first = cents(gross - cents(gross / 2));
  return {
    rows: [employee("E-1", "Ada", first), employee("E-2", "Grace", cents(gross - first))],
    mappings: [
      MAP("Employee ID", { id: true }),
      MAP("Employee Name", { name: true }),
      MAP("Department", { dept: true }),
      MAP("Gross Salary", { gross: true }),
      MAP("Net Salary", { net: true }),
      MAP("Basic Salary", { component: true }),
      MAP("Income Tax", { component: true }),
    ],
    currencyCode: "USD" as const,
    periodType: "monthly" as const,
    periodStart: start,
    periodEnd: end,
    filename,
  };
}

const countRuns = async () => {
  const res = await ctx.db.execute(sql`SELECT count(*)::int AS n FROM comparison_runs`);
  return (res.rows[0] as { n: number }).n;
};
const countResults = async () => {
  const res = await ctx.db.execute(sql`SELECT count(*)::int AS n FROM comparison_results`);
  return (res.rows[0] as { n: number }).n;
};

describe("pressing Compare twice", () => {
  let current = "";
  let previous = "";

  beforeAll(async () => {
    await ensureUser(ctx.db, "clerk_reuse", { email: "reuse@example.test" });
    const api = caller("clerk_reuse");
    const may = await api.periods.ingest(month("2027-05-01", "2027-05-31", 20_000, "may.csv"));
    const jun = await api.periods.ingest(month("2027-06-01", "2027-06-30", 21_000, "jun.csv"));
    previous = may.periodId;
    current = jun.periodId;
  }, 120_000);

  it("leaves one comparison_runs row", async () => {
    const api = caller("clerk_reuse");

    const first = await api.comparisons.run({ currentPeriodId: current, previousPeriodId: previous });
    expect(await countRuns()).toBe(1);
    const afterFirst = await countResults();
    expect(afterFirst).toBeGreaterThan(0);

    const second = await api.comparisons.run({
      currentPeriodId: current,
      previousPeriodId: previous,
    });

    // **One row, and the same row.** The second press reused it in place.
    expect(await countRuns()).toBe(1);
    expect(second.comparisonRun?.id).toBe(first.comparisonRun?.id);

    // And the results were replaced, not added beside the first set.
    expect(await countResults()).toBe(afterFirst);
  });

  it("gives the Dashboard the stored run with no comparison to compute", async () => {
    const stored = await caller("clerk_reuse").comparisons.latest();

    expect(stored).not.toBeNull();
    expect(stored?.currentPeriodId).toBe(current);
    expect(stored?.previousPeriodId).toBe(previous);
    // The figures the page draws, from storage.
    expect(stored?.summary).toBeTruthy();
    expect(stored?.currency).toBe("USD");

    // Reading changed nothing.
    expect(await countRuns()).toBe(1);
  });

  it("recomputes once a period is re-ingested", async () => {
    const api = caller("clerk_reuse");
    const before = await api.comparisons.latest();

    // A corrected June. `payroll_periods.updated_at` moves, so the stored run
    // no longer qualifies and the next press must not serve its figures.
    await ctx.db.execute(sql`
      UPDATE payroll_periods SET updated_at = now() WHERE id = ${current}
    `);

    const again = await api.comparisons.run({
      currentPeriodId: current,
      previousPeriodId: previous,
    });

    // A fresh row this time, because the old one predates the change.
    expect(await countRuns()).toBe(2);
    expect(again.comparisonRun?.id).not.toBe(before?.comparisonRunId);
  });

  it("answers null for a company with nothing compared", async () => {
    await ensureUser(ctx.db, "clerk_empty", { email: "empty@example.test" });
    expect(await caller("clerk_empty").comparisons.latest()).toBeNull();
  });
});

describe("a viewer", () => {
  it("reads a stored comparison but cannot create one", async () => {
    await ensureUser(ctx.db, "clerk_viewer_owner", { email: "vowner@example.test" });
    const owner = caller("clerk_viewer_owner");
    const p1 = await owner.periods.ingest(month("2027-05-01", "2027-05-31", 10_000, "a.csv"));
    const p2 = await owner.periods.ingest(month("2027-06-01", "2027-06-30", 11_000, "b.csv"));
    const p3 = await owner.periods.ingest(month("2027-07-01", "2027-07-31", 12_000, "c.csv"));

    // One pair compared by the admin, one left alone.
    await owner.comparisons.run({ currentPeriodId: p2.periodId, previousPeriodId: p1.periodId });

    // A viewer in the same company.
    const companyRes = await ctx.db.execute(sql`
      SELECT c.id::text AS id FROM companies c
      JOIN users u ON u.company_id = c.id
      WHERE u.clerk_user_id = 'clerk_viewer_owner'
    `);
    const companyId = (companyRes.rows[0] as { id: string }).id;
    await ctx.db.execute(sql`
      INSERT INTO users (clerk_user_id, email, name, company_id, role)
      VALUES ('clerk_viewer', 'viewer@example.test', 'Viewer', ${companyId}, 'viewer')
    `);
    const viewer = caller("clerk_viewer");

    // The compared pair: readable, and reusable in place.
    const stored = await viewer.comparisons.latest();
    expect(stored?.currentPeriodId).toBe(p2.periodId);
    const reused = await viewer.comparisons.run({
      currentPeriodId: p2.periodId,
      previousPeriodId: p1.periodId,
    });
    expect(reused.summary).toBeTruthy();
    // No file is offered to a viewer, which is the existing export gate.
    expect(reused.canExport).toBe(false);

    // The pair nobody has compared: refused, with the remedy named.
    await expect(
      viewer.comparisons.run({ currentPeriodId: p3.periodId, previousPeriodId: p2.periodId }),
    ).rejects.toThrow(/admin or manager/i);
  });
});
