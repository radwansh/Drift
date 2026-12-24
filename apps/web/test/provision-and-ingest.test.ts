import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { annualRouter } from "@/server/routers/annual";
import { comparisonsRouter } from "@/server/routers/comparisons";

/**
 * Steps 1-3 of docs/ANNUAL_PAGE_FIX_PLAN.md, against a real Postgres.
 *
 * Two things are pinned here. First, that a signed-in account with no database
 * presence gets one — the cause of the page redirecting to `/login` and
 * bouncing to `/dashboard`. Second, that an upload actually reaches Postgres
 * and shows up in the annual summary, which no upload ever did: the modal
 * faked the whole thing with a `setTimeout` and kept the result in a React
 * context.
 */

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

function comparisonsCaller(clerkUserId: string) {
  return comparisonsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never);
}

/**
 * A two-employee monthly sheet in the shape the client sends. `gross` is the
 * period total, split evenly between the two.
 *
 * The rows reconcile, which step 4 now requires of any register: each one's
 * Basic Salary is its whole gross, and its Income Tax is the 20% that takes
 * that gross to its Net. The tax used to be 6% of the *period* total rather
 * than of the row — so gross minus the deductions came to 4,400 against a Net
 * of 4,000, and the sheet was 400 out per row. Nothing asserted the tax figure,
 * and the gate refuses the sheet as written, so it is corrected here rather
 * than exempted.
 */
function sheet(gross: number) {
  const rowGross = gross / 2;
  const rowNet = rowGross * 0.8;
  const rowTax = -(rowGross - rowNet);

  const employee = (id: string, name: string) => ({
    "Employee ID": id,
    "Employee Name": name,
    Department: "Engineering",
    "Basic Salary": String(rowGross),
    "Income Tax": String(rowTax),
    "Gross Salary": String(rowGross),
    "Net Salary": String(rowNet),
  });

  return {
    rows: [employee("E1", "Ada"), employee("E2", "Grace")],
    mappings: [
      { sourceColumn: "Employee ID", mappedComponent: "", isEmployeeId: true, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: false },
      { sourceColumn: "Employee Name", mappedComponent: "", isEmployeeId: false, isEmployeeName: true, isDepartment: false, isGrossSalary: false, isNetSalary: false },
      { sourceColumn: "Department", mappedComponent: "", isEmployeeId: false, isEmployeeName: false, isDepartment: true, isGrossSalary: false, isNetSalary: false },
      { sourceColumn: "Gross Salary", mappedComponent: "", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: true, isNetSalary: false },
      { sourceColumn: "Net Salary", mappedComponent: "", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: true },
      { sourceColumn: "Basic Salary", mappedComponent: "Basic Salary", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: false },
      { sourceColumn: "Income Tax", mappedComponent: "Income Tax", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: false },
    ],
  };
}

describe("step 1: provisioning a signed-in account", () => {
  it("creates a company and an admin user for an account that has none", async () => {
    const user = await ensureUser(ctx.db, "clerk_fresh_user", {
      email: "fresh@example.test",
      name: "Fresh Person",
    });

    expect(user.clerkUserId).toBe("clerk_fresh_user");
    expect(user.companyId).toBeTruthy();
    expect(user.role).toBe("admin");
    expect(user.email).toBe("fresh@example.test");
  });

  it("is idempotent: a second call returns the same row, not a second company", async () => {
    const first = await ensureUser(ctx.db, "clerk_repeat", { email: "repeat@example.test" });
    const second = await ensureUser(ctx.db, "clerk_repeat", { email: "repeat@example.test" });

    expect(second.id).toBe(first.id);
    expect(second.companyId).toBe(first.companyId);

    const count = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM users WHERE clerk_user_id = 'clerk_repeat'`,
    );
    expect((count.rows[0] as { n: number }).n).toBe(1);
  });

  it("satisfies the UNIQUE email column without a placeholder collision", async () => {
    // Two accounts with no email from Clerk must not collide on `users.email`,
    // which is UNIQUE NOT NULL. This is the same constraint that lets
    // auth.createCompany's `email: ""` succeed only once.
    const a = await ensureUser(ctx.db, "clerk_no_email_a");
    const b = await ensureUser(ctx.db, "clerk_no_email_b");

    expect(a.email).not.toBe(b.email);
    expect(a.companyId).not.toBe(b.companyId);
  });

  it("claims an invited row instead of creating a separate company", async () => {
    const owner = await ensureUser(ctx.db, "clerk_inviter", { email: "owner@invited.test" });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${owner.companyId}, 'colleague@invited.test', 'Colleague', 'manager', NULL)
    `);

    const joined = await ensureUser(ctx.db, "clerk_colleague", {
      email: "colleague@invited.test",
    });

    // Joined the inviting company, kept the invited role, did not get its own.
    expect(joined.companyId).toBe(owner.companyId);
    expect(joined.role).toBe("manager");
    expect(joined.clerkUserId).toBe("clerk_colleague");
  });

  it("claims a legacy invited row that still holds an empty string", async () => {
    // Rows written before migration 0008 stored `''` rather than NULL. They
    // must still be claimable on a database that has not been migrated.
    const owner = await ensureUser(ctx.db, "clerk_legacy_inviter", {
      email: "owner@legacy.test",
    });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${owner.companyId}, 'legacy@legacy.test', 'Legacy', 'viewer', '')
    `);

    const joined = await ensureUser(ctx.db, "clerk_legacy_joiner", {
      email: "legacy@legacy.test",
    });
    expect(joined.companyId).toBe(owner.companyId);
    expect(joined.role).toBe("viewer");
  });
});

describe("a Clerk instance change must not strand an account", () => {
  /**
   * Production moved from a Clerk development instance (`pk_test_`) to a
   * production one (`pk_live_`). The two directories issue **different ids for
   * the same person**, so every existing user arrived with a Clerk id no row
   * had ever seen. `ensureUser` matched only on that id, missed, and went
   * straight to building a company — which then collided on the UNIQUE email
   * column and dropped the user insert.
   *
   * The result was the worst of both: the person could not reach their payroll,
   * **and** an empty company was left behind for every attempt. Four of them
   * are in the production database.
   */

  async function companyCount(): Promise<number> {
    const res = await ctx.db.execute(sql`SELECT count(*)::int AS n FROM companies`);
    return (res.rows[0] as { n: number }).n;
  }

  it("claims a row held by a different Clerk id when the address is verified", async () => {
    const before = await ensureUser(ctx.db, "clerk_dev_instance", {
      email: "moved@example.test",
      name: "Moved Account",
    });
    const companiesBefore = await companyCount();

    const after = await ensureUser(ctx.db, "clerk_live_instance", {
      email: "moved@example.test",
      emailVerified: true,
    });

    // The same row, re-pointed — not a second account and not a second company.
    expect(after.id).toBe(before.id);
    expect(after.companyId).toBe(before.companyId);
    expect(after.clerkUserId).toBe("clerk_live_instance");
    expect(await companyCount()).toBe(companiesBefore);
  });

  it("refuses an unverified address, and leaves no company behind", async () => {
    await ensureUser(ctx.db, "clerk_holder", { email: "guard@example.test" });
    const companiesBefore = await companyCount();

    const error = await ensureUser(ctx.db, "clerk_unverified", {
      email: "guard@example.test",
    }).catch((e: unknown) => e as Error);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/has not verified it/);

    // The address is never in the message: three call sites log it with
    // `console.error`, and CLAUDE.md keeps personal data out of the logs.
    expect((error as Error).message).not.toContain("guard@example.test");

    // The structural half of the fix. Before it, this attempt built a company
    // and then threw, which is how production came to hold four empty ones.
    expect(await companyCount()).toBe(companiesBefore);
  });

  it("still claims an invited row without any verification", async () => {
    // An invitation is itself the grant, so `emailVerified` is not required for
    // it. The two invited tests above pass none at all; this one pins the
    // interaction directly — an invited row is claimable even when Clerk
    // reports the address unverified.
    const owner = await ensureUser(ctx.db, "clerk_inviter_unverified", {
      email: "owner@unverified.test",
    });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${owner.companyId}, 'invitee@unverified.test', 'Invitee', 'viewer', NULL)
    `);

    const joined = await ensureUser(ctx.db, "clerk_invitee_unverified", {
      email: "invitee@unverified.test",
      emailVerified: false,
    });
    expect(joined.companyId).toBe(owner.companyId);
    expect(joined.role).toBe("viewer");
  });
});

describe("finding 4c: more than one invitation per company", () => {
  it("accepts several pending invitations, which the UNIQUE index used to block", async () => {
    const owner = await ensureUser(ctx.db, "clerk_multi_inviter", {
      email: "owner@multi.test",
    });

    // The second of these used to fail with 23505, because `clerk_user_id` was
    // NOT NULL UNIQUE and every invitation wrote the same `''`.
    for (const who of ["a", "b", "c"]) {
      await ctx.db.execute(sql`
        INSERT INTO users (company_id, email, name, role, clerk_user_id)
        VALUES (${owner.companyId}, ${`${who}@multi.test`}, ${who}, 'viewer', NULL)
      `);
    }

    const pending = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM users
      WHERE company_id = ${owner.companyId} AND clerk_user_id IS NULL
    `);
    expect((pending.rows[0] as { n: number }).n).toBe(3);
  });

  it("still refuses two rows for the same Clerk id", async () => {
    // Making the column nullable must not weaken what the constraint is for.
    const owner = await ensureUser(ctx.db, "clerk_dupe_guard", { email: "dupe@guard.test" });

    await expect(
      ctx.db.execute(sql`
        INSERT INTO users (company_id, email, name, role, clerk_user_id)
        VALUES (${owner.companyId}, 'other@guard.test', 'Other', 'viewer', 'clerk_dupe_guard')
      `),
    ).rejects.toThrow();
  });
});

describe("step 3: an upload reaches the database", () => {
  it("writes the period, the snapshots and the aggregates, and marks it ready", async () => {
    const user = await ensureUser(ctx.db, "clerk_ingest", { email: "ingest@example.test" });
    const caller = periodsCaller("clerk_ingest");
    const data = sheet(10_000);

    const result = await caller.ingest({
      ...data,
      periodType: "monthly",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      currencyCode: "USD",
      filename: "january.csv",
    });

    expect(result.employeeCount).toBe(2);
    expect(result.totalGross).toBeCloseTo(10_000, 2);

    const period = await ctx.db.execute(sql`
      SELECT status, company_id AS "companyId", total_employees AS "totalEmployees"
      FROM payroll_periods WHERE id = ${result.periodId}
    `);
    const row = period.rows[0] as { status: string; companyId: string; totalEmployees: number };
    expect(row.status).toBe("ready");
    expect(row.companyId).toBe(user.companyId);
    expect(row.totalEmployees).toBe(2);

    const snaps = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM employee_snapshots WHERE payroll_period_id = ${result.periodId}
    `);
    expect((snaps.rows[0] as { n: number }).n).toBe(2);

    // Written by rebuildPeriodComponentTotals before the period went ready, so
    // a period is never visible to the annual queries without its aggregates.
    const totals = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM period_component_totals
      WHERE payroll_period_id = ${result.periodId}
    `);
    expect((totals.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("makes the annual summary show the uploaded figures", async () => {
    await ensureUser(ctx.db, "clerk_visible", { email: "visible@example.test" });
    const caller = periodsCaller("clerk_visible");

    for (const month of [1, 2, 3]) {
      const mm = String(month).padStart(2, "0");
      const lastDay = new Date(Date.UTC(2026, month, 0)).getUTCDate();
      await caller.ingest({
        ...sheet(10_000),
        periodType: "monthly",
        periodStart: `2026-${mm}-01`,
        periodEnd: `2026-${mm}-${lastDay}`,
        currencyCode: "USD",
        filename: `${mm}.csv`,
      });
    }

    const summary = await annualCaller("clerk_visible").getSummary({ year: 2026 });

    expect(summary.coverage.uploaded).toBe(3);
    expect(summary.bridge.actual.gross).toBeCloseTo(30_000, 2);
    // The reported requirement: a part-filled year still reports a full year.
    expect(summary.bridge.fullYear.gross).toBeGreaterThan(summary.bridge.actual.gross);
    expect(summary.periods).toHaveLength(12);
  });

  it("rejects an upload with no employee identifier mapped", async () => {
    await ensureUser(ctx.db, "clerk_noid", { email: "noid@example.test" });
    const data = sheet(10_000);

    await expect(
      periodsCaller("clerk_noid").ingest({
        ...data,
        mappings: data.mappings.map((m) => ({ ...m, isEmployeeId: false, isEmployeeName: false })),
        periodType: "monthly",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        currencyCode: "USD",
        filename: "bad.csv",
      }),
    ).rejects.toThrow(/employee ID or employee name/i);
  });

  it("rejects a period whose end precedes its start", async () => {
    await ensureUser(ctx.db, "clerk_baddates", { email: "baddates@example.test" });

    await expect(
      periodsCaller("clerk_baddates").ingest({
        ...sheet(10_000),
        periodType: "monthly",
        periodStart: "2026-03-01",
        periodEnd: "2026-01-31",
        currencyCode: "USD",
        filename: "bad.csv",
      }),
    ).rejects.toThrow(/before its start/i);
  });

  it("refuses a viewer, because an import is a company-wide write", async () => {
    const owner = await ensureUser(ctx.db, "clerk_vieweronly_owner", {
      email: "vowner@example.test",
    });
    await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${owner.companyId}, 'viewer@example.test', 'Viewer', 'viewer', 'clerk_viewer_ingest')
    `);

    await expect(
      periodsCaller("clerk_viewer_ingest").ingest({
        ...sheet(10_000),
        periodType: "monthly",
        periodStart: "2026-01-01",
        periodEnd: "2026-01-31",
        currencyCode: "USD",
        filename: "viewer.csv",
      }),
    ).rejects.toThrow(/admin or manager/i);
  });

  it("refuses to delete another tenant's period, and leaves the row intact", async () => {
    const mine = await ensureUser(ctx.db, "clerk_victim", { email: "victim@tenants.test" });
    await ensureUser(ctx.db, "clerk_attacker", { email: "attacker@tenants.test" });

    const created = await periodsCaller("clerk_victim").ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-31",
      currencyCode: "USD",
      filename: "july.csv",
    });

    await expect(
      periodsCaller("clerk_attacker").delete({ id: created.periodId }),
    ).rejects.toThrow(/not found/i);

    const still = await ctx.db.execute(sql`
      SELECT company_id AS "companyId" FROM payroll_periods WHERE id = ${created.periodId}
    `);
    expect(still.rows).toHaveLength(1);
    expect((still.rows[0] as { companyId: string }).companyId).toBe(mine.companyId);

    // The owner can delete it.
    await periodsCaller("clerk_victim").delete({ id: created.periodId });
    const gone = await ctx.db.execute(sql`
      SELECT 1 FROM payroll_periods WHERE id = ${created.periodId}
    `);
    expect(gone.rows).toHaveLength(0);
  });

  it("clears only the caller's own periods", async () => {
    const keeper = await ensureUser(ctx.db, "clerk_keeper", { email: "keeper@clear.test" });
    await ensureUser(ctx.db, "clerk_clearer", { email: "clearer@clear.test" });

    await periodsCaller("clerk_keeper").ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-08-01",
      periodEnd: "2026-08-31",
      currencyCode: "USD",
      filename: "keeper.csv",
    });
    await periodsCaller("clerk_clearer").ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-08-01",
      periodEnd: "2026-08-31",
      currencyCode: "USD",
      filename: "clearer.csv",
    });

    const result = await periodsCaller("clerk_clearer").deleteAll();
    expect(result.deleted).toBeGreaterThan(0);

    const keeperRows = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM payroll_periods WHERE company_id = ${keeper.companyId}
    `);
    expect((keeperRows.rows[0] as { n: number }).n).toBe(1);
  });

  it("runs a comparison server-side from stored snapshots", async () => {
    await ensureUser(ctx.db, "clerk_compare", { email: "compare@example.test" });
    const caller = periodsCaller("clerk_compare");

    const jan = await caller.ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      currencyCode: "USD",
      filename: "jan.csv",
    });
    const feb = await caller.ingest({
      ...sheet(12_000),
      periodType: "monthly",
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      currencyCode: "USD",
      filename: "feb.csv",
    });

    const result = await comparisonsCaller("clerk_compare").run({
      currentPeriodId: feb.periodId,
      previousPeriodId: jan.periodId,
    });

    // The dashboard reads these; previously they were computed in the browser
    // from an in-memory store (step 3.4).
    expect(result.results).toHaveLength(2);
    expect(result.comparisonRun.status).toBe("completed");

    // The headline is net, read off the Net Salary column: 4,000 -> 4,800 per
    // employee, so +1,600 across the two.
    //
    // This assertion used to read the sum of the mapped components (Basic
    // Salary plus the negative Income Tax), which on this fixture is 8,000 ->
    // 9,600 — the same as net here only because the fixture now reconciles.
    // Before step 4 corrected its arithmetic the component sum was 1,760,
    // which was neither net (1,600) nor gross (2,000): the fixture was a
    // compact demonstration of the bug, and the test asserted it as intended
    // behaviour.
    expect(result.summary.totalPayrollVariance.absolute).toBeCloseTo(1_600, 2);
    expect(result.summary.totalNet.absolute).toBeCloseTo(1_600, 2);
    expect(result.summary.totalNet.previous).toBeCloseTo(8_000, 2);
    expect(result.summary.totalNet.current).toBeCloseTo(9_600, 2);

    // Gross moves differently, and is now reported separately rather than
    // being conflated with net under one label.
    expect(result.summary.totalGross.absolute).toBeCloseTo(2_000, 2);
    expect(result.summary.totalGross.previous).toBeCloseTo(10_000, 2);
    expect(result.summary.totalGross.current).toBeCloseTo(12_000, 2);

    // Every employee had both figures, so nothing was excluded from the totals.
    expect(result.summary.incompleteTotals).toEqual({ grossMissing: 0, netMissing: 0 });

    expect(result.summary.employeesAffected.increased).toBe(2);
  });
});

describe("finding 4e: the comparison reads are scoped by company", () => {
  it("will not compare another tenant's periods", async () => {
    await ensureUser(ctx.db, "clerk_4e_owner", { email: "owner@4e.test" });
    await ensureUser(ctx.db, "clerk_4e_outsider", { email: "outsider@4e.test" });
    const owner = periodsCaller("clerk_4e_owner");

    const jan = await owner.ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      currencyCode: "USD",
      filename: "jan.csv",
    });
    const feb = await owner.ingest({
      ...sheet(12_000),
      periodType: "monthly",
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      currencyCode: "USD",
      filename: "feb.csv",
    });

    // This used to return both periods' full employee snapshots — names,
    // departments and pay — to anyone who could name two UUIDs.
    await expect(
      comparisonsCaller("clerk_4e_outsider").run({
        currentPeriodId: feb.periodId,
        previousPeriodId: jan.periodId,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it("will not read another tenant's comparison run", async () => {
    await ensureUser(ctx.db, "clerk_4e_run_owner", { email: "runowner@4e.test" });
    await ensureUser(ctx.db, "clerk_4e_run_spy", { email: "runspy@4e.test" });
    const owner = periodsCaller("clerk_4e_run_owner");

    const jan = await owner.ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      currencyCode: "USD",
      filename: "mar.csv",
    });
    const feb = await owner.ingest({
      ...sheet(12_000),
      periodType: "monthly",
      periodStart: "2026-04-01",
      periodEnd: "2026-04-30",
      currencyCode: "USD",
      filename: "apr.csv",
    });
    const run = await comparisonsCaller("clerk_4e_run_owner").run({
      currentPeriodId: feb.periodId,
      previousPeriodId: jan.periodId,
    });
    const runId = run.comparisonRun.id;

    const spy = comparisonsCaller("clerk_4e_run_spy");
    await expect(spy.getById({ id: runId })).rejects.toThrow(/not found/i);
    await expect(spy.getSummary({ id: runId })).rejects.toThrow(/not found/i);

    // The owner still can.
    const own = await comparisonsCaller("clerk_4e_run_owner").getById({ id: runId });
    expect(own.results).toHaveLength(2);
  });
});

describe("an import against a database that is behind on migrations", () => {
  // Reproduces a real preview failure: the deploy ran before `pnpm db:migrate`,
  // so `period_component_totals` (migration 0007) did not exist. The dialog
  // showed the raw driver text and every retry left another orphan behind.
  it("explains itself without leaking SQL, and leaves nothing behind", async () => {
    const user = await ensureUser(ctx.db, "clerk_unmigrated", {
      email: "unmigrated@example.test",
    });

    await ctx.db.execute(sql`DROP TABLE IF EXISTS period_component_totals CASCADE`);
    try {
      await expect(
        periodsCaller("clerk_unmigrated").ingest({
          ...sheet(10_000),
          periodType: "monthly",
          periodStart: "2026-09-01",
          periodEnd: "2026-09-30",
          currencyCode: "USD",
          filename: "sept.csv",
        }),
      ).rejects.toThrow(/missing tables.*apply the pending migrations/i);

      // No half-imported period: not left as `processing`, and no snapshots.
      const periods = await ctx.db.execute(sql`
        SELECT count(*)::int AS n FROM payroll_periods WHERE company_id = ${user.companyId}
      `);
      expect((periods.rows[0] as { n: number }).n).toBe(0);

      const snaps = await ctx.db.execute(sql`
        SELECT count(*)::int AS n FROM employee_snapshots s
        JOIN payroll_periods p ON p.id = s.payroll_period_id
        WHERE p.company_id = ${user.companyId}
      `);
      expect((snaps.rows[0] as { n: number }).n).toBe(0);
    } finally {
      // Restore for the rest of the file.
      await ctx.db.execute(sql`
        CREATE TABLE IF NOT EXISTS period_component_totals (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          payroll_period_id uuid NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
          department varchar(200) NOT NULL,
          component_key varchar(200) NOT NULL,
          total numeric(20,2) NOT NULL,
          neg_rows integer NOT NULL DEFAULT 0,
          pos_rows integer NOT NULL DEFAULT 0,
          CONSTRAINT period_component_totals_period_department_key_unique
            UNIQUE (payroll_period_id, department, component_key)
        )
      `);
    }
  });

  it("imports normally once the table is there", async () => {
    await ensureUser(ctx.db, "clerk_remigrated", { email: "remigrated@example.test" });
    const result = await periodsCaller("clerk_remigrated").ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-09-01",
      periodEnd: "2026-09-30",
      currencyCode: "USD",
      filename: "sept.csv",
    });
    expect(result.employeeCount).toBe(2);

    const totals = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM period_component_totals
      WHERE payroll_period_id = ${result.periodId}
    `);
    expect((totals.rows[0] as { n: number }).n).toBeGreaterThan(0);
  });
});

describe("step 4: tenant filing", () => {
  it("files the period against the caller's own company", async () => {
    const a = await ensureUser(ctx.db, "clerk_tenant_a", { email: "a@tenants.test" });
    const b = await ensureUser(ctx.db, "clerk_tenant_b", { email: "b@tenants.test" });

    const created = await periodsCaller("clerk_tenant_a").ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-05-01",
      periodEnd: "2026-05-31",
      currencyCode: "USD",
      filename: "may.csv",
    });

    const owned = await ctx.db.execute(sql`
      SELECT company_id AS "companyId" FROM payroll_periods WHERE id = ${created.periodId}
    `);
    expect((owned.rows[0] as { companyId: string }).companyId).toBe(a.companyId);
    expect((owned.rows[0] as { companyId: string }).companyId).not.toBe(b.companyId);
  });
});

/**
 * Step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md.
 *
 * A repeated employee ID was a warning, so the period was written and marked
 * `ready` with both rows in it, and the comparison then kept the first row and
 * dropped the rest. The gate is at ingest: nothing is written at all.
 */
describe("step 2: a register with a repeated employee ID never becomes a period", () => {
  it("refuses the ingest and writes no period", async () => {
    const user = await ensureUser(ctx.db, "clerk_dup_ingest", {
      email: "dup@example.test",
    });
    const caller = periodsCaller("clerk_dup_ingest");
    const data = sheet(10_000);

    // One person, paid twice: the same row repeated, which is what a bad
    // export or a merged off-cycle run looks like in the file.
    const duplicated = { ...data, rows: [data.rows[0]!, data.rows[0]!] };

    await expect(
      caller.ingest({
        ...duplicated,
        periodType: "monthly",
        periodStart: "2026-03-01",
        periodEnd: "2026-03-31",
        currencyCode: "USD",
        filename: "march-duplicated.csv",
      }),
    ).rejects.toThrow(/Duplicate employee ID E1/);

    const periods = await ctx.db.execute(sql`
      SELECT count(*)::int AS n FROM payroll_periods WHERE company_id = ${user.companyId}
    `);
    expect((periods.rows[0] as { n: number }).n).toBe(0);
  });

  it("accepts the same register once the duplicate row is removed", async () => {
    const user = await ensureUser(ctx.db, "clerk_dup_fixed", {
      email: "dupfixed@example.test",
    });
    const caller = periodsCaller("clerk_dup_fixed");
    const data = sheet(10_000);

    const result = await caller.ingest({
      ...data,
      periodType: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      currencyCode: "USD",
      filename: "march.csv",
    });

    expect(result.employeeCount).toBe(2);
    const periods = await ctx.db.execute(sql`
      SELECT status FROM payroll_periods WHERE company_id = ${user.companyId}
    `);
    expect(periods.rows.map((r) => (r as { status: string }).status)).toEqual(["ready"]);
  });
});

/**
 * Step 2, the legacy half: periods that were uploaded while a duplicate ID was
 * only a warning are already in the database, and the comparison is the last
 * line of defence for them.
 */
describe("step 2: a stored period carrying a duplicate ID refuses at comparison time", () => {
  it("reports it as bad input, names the ID, and records the run as failed", async () => {
    await ensureUser(ctx.db, "clerk_dup_legacy", { email: "duplegacy@example.test" });
    const caller = periodsCaller("clerk_dup_legacy");

    const jan = await caller.ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      currencyCode: "USD",
      filename: "jan.csv",
    });
    const feb = await caller.ingest({
      ...sheet(10_000),
      periodType: "monthly",
      periodStart: "2026-02-01",
      periodEnd: "2026-02-28",
      currencyCode: "USD",
      filename: "feb.csv",
    });

    // Written straight into the snapshot table, which is what the upload used
    // to allow: E1 paid a second 5,000.00 in February.
    await ctx.db.execute(sql`
      INSERT INTO employee_snapshots
        (payroll_period_id, employee_external_id, employee_name, department,
         components, gross_salary, net_salary, currency_code)
      VALUES
        (${feb.periodId}, 'E1', 'Ada', 'Engineering', '{}'::jsonb, '5000', '5000', 'USD')
    `);

    await expect(
      comparisonsCaller("clerk_dup_legacy").run({
        currentPeriodId: feb.periodId,
        previousPeriodId: jan.periodId,
      }),
    ).rejects.toThrow(/Comparison refused.*E1 \(2 rows in the current register, 1 in the previous\)/s);

    const runs = await ctx.db.execute(sql`
      SELECT status FROM comparison_runs WHERE current_period_id = ${feb.periodId}
    `);
    expect(runs.rows.map((r) => (r as { status: string }).status)).toEqual(["error"]);
  });
});

/**
 * **A register whose own total columns are unmapped never becomes a period.**
 *
 * The acceptance criterion for the Tidewell failure, at the level that
 * actually decides it. `validateRows` raising an error is only half: what
 * refuses the import is `payrollPeriods.ingest` reading `validation.valid`,
 * and a gate tested only through the validator would still pass if that wiring
 * came loose.
 *
 * The register's totals are named `Gross Earnings` and `Net Pay`. The wizard
 * matched gross and net against six literal strings, so neither was flagged
 * and `processUpload` wrote `grossMapping ? … : 0` — 1,084 rows at gross 0 and
 * net 0, with no error raised anywhere.
 */
function auSheet(flagIdentities: boolean) {
  // Balanced to the cent: the earnings sum to Gross Earnings, and gross minus
  // PAYG equals Net Pay. Anything else is refused by the reconciliation gate,
  // which is a different test.
  const employee = (id: string) => ({
    "Employee ID": id,
    "Base Pay": "8913.43",
    "Overtime (1.5x)": "1588.87",
    "Gross Earnings": "10502.30",
    "PAYG Withholding": "-2593.00",
    "Net Pay": "7909.30",
  });

  const col = (sourceColumn: string, over: Record<string, unknown> = {}) => ({
    sourceColumn,
    mappedComponent: "",
    isEmployeeId: false,
    isEmployeeName: false,
    isDepartment: false,
    isGrossSalary: false,
    isNetSalary: false,
    ...over,
  });

  return {
    rows: [employee("TW-100001"), employee("TW-100002")],
    mappings: [
      col("Employee ID", { isEmployeeId: true }),
      col("Base Pay", { mappedComponent: "base_salary" }),
      col("Overtime (1.5x)", { mappedComponent: "overtime" }),
      col("Gross Earnings", flagIdentities ? { isGrossSalary: true } : { mappedComponent: "ignore" }),
      col("PAYG Withholding", { mappedComponent: "income_tax" }),
      col("Net Pay", flagIdentities ? { isNetSalary: true } : { mappedComponent: "ignore" }),
    ],
  };
}

describe("an unmapped total column never becomes a period", () => {
  it("refuses the register, naming both columns", async () => {
    await ensureUser(ctx.db, "clerk_au_totals", { email: "au-totals@example.test" });

    const error = await periodsCaller("clerk_au_totals")
      .ingest({
        ...auSheet(false),
        periodType: "monthly",
        periodStart: "2024-07-01",
        periodEnd: "2024-07-31",
        currencyCode: "AUD",
        filename: "july.csv",
      })
      .catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    // `ingest` reports a count and the first problem, as it does for every
    // error type; the admin reads the full list in the step-4 data check, which
    // `upload-validate.test.ts` pins. Two problems means both columns were
    // raised, not just the one the message happens to name.
    expect(message).toContain("2 problem(s)");
    expect(message).toContain("Gross Earnings");
  });

  it("writes nothing when it refuses", async () => {
    const user = await ensureUser(ctx.db, "clerk_au_nothing", {
      email: "au-nothing@example.test",
    });

    await periodsCaller("clerk_au_nothing")
      .ingest({
        ...auSheet(false),
        periodType: "monthly",
        periodStart: "2024-07-01",
        periodEnd: "2024-07-31",
        currencyCode: "AUD",
        filename: "july.csv",
      })
      .catch(() => undefined);

    // A period at gross 0 is worse than no period: it reads as a payroll.
    const periods = await ctx.db.execute(
      sql`SELECT count(*)::int AS n FROM payroll_periods WHERE company_id = ${user.companyId}`,
    );
    expect((periods.rows[0] as { n: number }).n).toBe(0);
  });

  it("accepts the same register once both are mapped, with its real totals", async () => {
    await ensureUser(ctx.db, "clerk_au_mapped", { email: "au-mapped@example.test" });

    const result = await periodsCaller("clerk_au_mapped").ingest({
      ...auSheet(true),
      periodType: "monthly",
      periodStart: "2024-07-01",
      periodEnd: "2024-07-31",
      currencyCode: "AUD",
      filename: "july.csv",
    });

    expect(result.employeeCount).toBe(2);
    expect(result.totalGross).toBeCloseTo(21_004.6, 2);

    const snapshots = await ctx.db.execute(sql`
      SELECT gross_salary AS "gross", net_salary AS "net"
      FROM employee_snapshots WHERE payroll_period_id = ${result.periodId}
      ORDER BY employee_external_id
    `);
    // The whole defect in one assertion: these were 0 and 0.
    for (const row of snapshots.rows as { gross: string; net: string }[]) {
      expect(Number(row.gross)).toBeCloseTo(10_502.3, 2);
      expect(Number(row.net)).toBeCloseTo(7_909.3, 2);
    }
  });
});
