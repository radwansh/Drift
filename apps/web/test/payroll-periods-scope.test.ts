import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";

/**
 * Tenant isolation and account resolution for the `payrollPeriods.*` router.
 *
 * Two separate faults, both found by reading the router after a real account
 * hit the second one in production.
 *
 * **1. `getById` was a cross-tenant leak.** It matched on
 * `eq(payrollPeriods.id, input.id)` and nothing else, on a `protectedProcedure`
 * that has no `ctx.companyId` to scope with — so any signed-in member holding
 * another company's period id received that row: its gross, its net, its
 * control totals and the name of the file it came from. The same shape as the
 * `ai.*` leak CLAUDE.md records, and "period ids are random UUIDs" is not a
 * defence: ids travel in URLs, logs and screenshots.
 *
 * **2. `list` and `getUploadUrl` threw a bare `NOT_FOUND`.** Both resolved the
 * caller with their own `users` lookup and threw `TRPCError({ code:
 * "NOT_FOUND" })` with no message when it missed — and
 * `payroll-periods/page.tsx` renders `{error.message}` verbatim, so a signed-in
 * user whose row had not been provisioned read the string "NOT_FOUND" on the
 * page. They are `memberProcedure` now, which resolves the account in
 * middleware, provisions through `ensureUser` when there is no row, and costs
 * no extra round trip because it replaces the lookup each one was doing.
 *
 * Every name and address here is invented.
 */

let ctx: TestDb;

interface Seeded {
  companyId: string;
  clerkUserId: string;
  periodId: string;
}

async function seed(slug: string, filename: string): Promise<Seeded> {
  const company = await ctx.db.execute(sql`
    INSERT INTO companies (name, slug, currency_code)
    VALUES (${slug}, ${slug}, 'USD')
    RETURNING id
  `);
  const companyId = (company.rows[0] as { id: string }).id;

  const clerkUserId = `clerk_${slug}_admin`;
  await ctx.db.execute(sql`
    INSERT INTO users (company_id, email, name, role, clerk_user_id)
    VALUES (${companyId}, ${`${slug}@example.test`}, 'Admin', 'admin', ${clerkUserId})
  `);

  const period = await ctx.db.execute(sql`
    INSERT INTO payroll_periods
      (company_id, period_type, period_start, period_end, status, source_filename,
       total_gross, total_net, total_employees)
    VALUES (${companyId}, 'monthly', '2026-01-01', '2026-01-31', 'ready', ${filename},
            100000, 80000, 10)
    RETURNING id
  `);

  return { companyId, clerkUserId, periodId: (period.rows[0] as { id: string }).id };
}

function caller(seeded: Seeded) {
  return payrollPeriodsRouter.createCaller({ userId: seeded.clerkUserId, db: ctx.db } as never);
}

let acme: Seeded;
let globex: Seeded;

beforeAll(async () => {
  ctx = await createTestDb();
  acme = await seed("acme", "acme-january.csv");
  globex = await seed("globex", "globex-january.csv");
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

describe("payrollPeriods.getById is scoped to the caller's company", () => {
  it("returns the caller's own period", async () => {
    const period = await caller(acme).getById({ id: acme.periodId });
    expect(period.id).toBe(acme.periodId);
    expect(period.companyId).toBe(acme.companyId);
    expect(period.sourceFilename).toBe("acme-january.csv");
  });

  it("answers NOT_FOUND for another company's period id", async () => {
    // NOT_FOUND rather than FORBIDDEN: the refusal must not confirm that the
    // id exists. Before the fix this returned Globex's row in full.
    await expect(caller(acme).getById({ id: globex.periodId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("payrollPeriods.list resolves the account rather than throwing", () => {
  it("returns only the caller's own periods", async () => {
    const acmeList = await caller(acme).list({ page: 1, pageSize: 20 });
    expect(acmeList.total).toBe(1);
    expect(acmeList.data.map((p) => p.sourceFilename)).toEqual(["acme-january.csv"]);

    const globexList = await caller(globex).list({ page: 1, pageSize: 20 });
    expect(globexList.data.map((p) => p.sourceFilename)).toEqual(["globex-january.csv"]);
  });

  it("provisions an account with no users row instead of rendering NOT_FOUND", async () => {
    /**
     * The production failure, as a test. A valid session whose `users` row does
     * not exist used to reach `throw new TRPCError({ code: "NOT_FOUND" })` with
     * no message, and the page printed the bare code. `memberProcedure` sends
     * it through `ensureUser`, so the caller lands in a company of their own
     * with an empty list.
     */
    const fresh = payrollPeriodsRouter.createCaller({
      userId: "clerk_never_seen_before",
      db: ctx.db,
    } as never);

    const list = await fresh.list({ page: 1, pageSize: 20 });
    expect(list.total).toBe(0);
    expect(list.data).toEqual([]);
  });
});

describe("payrollPeriods.getUploadUrl scopes the session it writes", () => {
  it("writes the upload session against the caller's own company", async () => {
    const { uploadSessionId, fileKey } = await caller(globex).getUploadUrl({
      filename: "march.csv",
      contentType: "text/csv",
    });

    expect(fileKey.startsWith(`${globex.companyId}/`)).toBe(true);

    const rows = await ctx.db.execute(sql`
      SELECT company_id FROM upload_sessions WHERE id = ${uploadSessionId}
    `);
    expect((rows.rows[0] as { company_id: string }).company_id).toBe(globex.companyId);
  });
});
