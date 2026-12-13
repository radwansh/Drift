import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";
import { ensureUser } from "@/server/ensure-user";
import { payrollPeriodsRouter } from "@/server/routers/payroll-periods";
import { comparisonsRouter } from "@/server/routers/comparisons";
import { anomalyReviewsRouter } from "@/server/routers/anomaly-reviews";

/**
 * **Review PR 12.3: a note on an anomaly outlives the run that raised it.**
 *
 * The anomaly panel listed what the detector found and offered no way to say
 * "checked — this is the commission cycle", so whoever opened the US year faced
 * the same warnings every time and could not tell a flag nobody had looked at
 * from one somebody had settled.
 *
 * The key is **not** the comparison run id. `comparisons.run` recomputes a pair
 * whenever a period is re-ingested, so keying on the run would lose every note
 * at exactly the moment they matter most.
 */

let ctx: TestDb;
let current = "";
let previous = "";
let companyId = "";

const api = (clerkUserId: string) => ({
  periods: payrollPeriodsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never),
  comparisons: comparisonsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never),
  reviews: anomalyReviewsRouter.createCaller({ userId: clerkUserId, db: ctx.db } as never),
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

function register(start: string, end: string, gross: number, filename: string) {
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
    rows: [employee("QH-1004", "Ada", first), employee("QH-1005", "Grace", cents(gross - first))],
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

beforeAll(async () => {
  ctx = await createTestDb();
  await ensureUser(ctx.db, "clerk_rev_admin", { email: "revadmin@example.test" });
  const a = api("clerk_rev_admin");
  const jan = await a.periods.ingest(register("2027-01-01", "2027-01-31", 20_000, "jan.csv"));
  const feb = await a.periods.ingest(register("2027-02-01", "2027-02-28", 30_000, "feb.csv"));
  previous = jan.periodId;
  current = feb.periodId;

  const res = await ctx.db.execute(sql`
    SELECT c.id::text AS id FROM companies c
    JOIN users u ON u.company_id = c.id
    WHERE u.clerk_user_id = 'clerk_rev_admin'
  `);
  companyId = (res.rows[0] as { id: string }).id;
}, 120_000);

afterAll(async () => {
  await ctx.close();
});

describe("a review of one flag", () => {
  it("starts with nothing recorded", async () => {
    const rows = await api("clerk_rev_admin").reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });
    expect(rows).toEqual([]);
  });

  it("records the judgement, who made it and when", async () => {
    const row = await api("clerk_rev_admin").reviews.set({
      currentPeriodId: current,
      previousPeriodId: previous,
      employeeExternalId: "QH-1004",
      flagType: "net_change_beyond_tolerance",
      status: "reviewed",
      note: "Checked — this is the commission cycle.",
    });

    expect(row?.status).toBe("reviewed");
    expect(row?.note).toBe("Checked — this is the commission cycle.");
    expect(row?.reviewedById).toBeTruthy();
    expect(row?.reviewedAt).toBeTruthy();
  });

  it("is an upsert, so answering twice is one row", async () => {
    await api("clerk_rev_admin").reviews.set({
      currentPeriodId: current,
      previousPeriodId: previous,
      employeeExternalId: "QH-1004",
      flagType: "net_change_beyond_tolerance",
      status: "accepted",
      note: "Actually real — payroll is correcting it.",
    });

    const rows = await api("clerk_rev_admin").reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("accepted");
    expect(rows[0]!.note).toBe("Actually real — payroll is correcting it.");
  });

  it("clears the signature when a flag is reopened", async () => {
    const row = await api("clerk_rev_admin").reviews.set({
      currentPeriodId: current,
      previousPeriodId: previous,
      employeeExternalId: "QH-1004",
      flagType: "net_change_beyond_tolerance",
      status: "open",
    });

    // A reopened flag carrying a signature reads as settled to the next person.
    expect(row?.reviewedAt).toBeNull();
    expect(row?.reviewedById).toBeNull();
  });

  it("stores an empty note as null rather than an empty string", async () => {
    const row = await api("clerk_rev_admin").reviews.set({
      currentPeriodId: current,
      previousPeriodId: previous,
      employeeExternalId: "QH-1005",
      flagType: "base_rate_change",
      status: "reviewed",
      note: "   ",
    });
    expect(row?.note).toBeNull();
  });

  it("keeps one review per flag type, not one per employee", async () => {
    await api("clerk_rev_admin").reviews.set({
      currentPeriodId: current,
      previousPeriodId: previous,
      employeeExternalId: "QH-1005",
      flagType: "net_change_beyond_tolerance",
      status: "reviewed",
    });

    const rows = await api("clerk_rev_admin").reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });
    // QH-1004 net change, QH-1005 base rate, QH-1005 net change.
    expect(rows).toHaveLength(3);
  });
});

describe("the note survives a re-run", () => {
  it("is still there after the comparison is recomputed", async () => {
    const a = api("clerk_rev_admin");

    await a.comparisons.run({ currentPeriodId: current, previousPeriodId: previous });

    const before = await a.reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });

    // A corrected upload: `comparisons.run` stops reusing and recomputes.
    await ctx.db.execute(sql`UPDATE payroll_periods SET updated_at = now() WHERE id = ${current}`);
    await a.comparisons.run({ currentPeriodId: current, previousPeriodId: previous });

    const after = await a.reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });

    // **The point of the whole table.** A key on the run id would have left
    // this empty exactly when the second look matters.
    expect(after).toHaveLength(before.length);
    expect(after.map((r) => r.employeeExternalId).sort()).toEqual(
      before.map((r) => r.employeeExternalId).sort(),
    );
  });
});

describe("scope and roles", () => {
  it("refuses another company's period pair", async () => {
    await ensureUser(ctx.db, "clerk_other", { email: "other@example.test" });
    await expect(
      api("clerk_other").reviews.listForPair({
        currentPeriodId: current,
        previousPeriodId: previous,
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      api("clerk_other").reviews.set({
        currentPeriodId: current,
        previousPeriodId: previous,
        employeeExternalId: "QH-1004",
        flagType: "net_change_beyond_tolerance",
        status: "reviewed",
      }),
    ).rejects.toThrow();
  });

  it("lets a viewer read the notes and not write them", async () => {
    await ctx.db.execute(sql`
      INSERT INTO users (clerk_user_id, email, name, company_id, role)
      VALUES ('clerk_rev_viewer', 'revviewer@example.test', 'Viewer', ${companyId}, 'viewer')
    `);
    const viewer = api("clerk_rev_viewer");

    const rows = await viewer.reviews.listForPair({
      currentPeriodId: current,
      previousPeriodId: previous,
    });
    expect(rows.length).toBeGreaterThan(0);

    await expect(
      viewer.reviews.set({
        currentPeriodId: current,
        previousPeriodId: previous,
        employeeExternalId: "QH-1004",
        flagType: "net_change_beyond_tolerance",
        status: "reviewed",
      }),
    ).rejects.toThrow();
  });
});
