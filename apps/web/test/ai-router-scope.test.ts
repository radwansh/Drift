import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "./pglite-neon";

/**
 * Tenant isolation, role and entitlement for the `ai.*` router.
 *
 * **This was a real cross-tenant leak, not a role gap.** All four procedures
 * were `protectedProcedure` and found the run with
 * `eq(comparisonRuns.id, input.comparisonRunId)` and nothing else;
 * `getAnomalyRefinement` read `comparison_results` by run id alone. The two
 * company lookups then used `eq(companies.id, run.companyId)` — the *other*
 * company's row — so the narrative a member of company B received was company
 * A's, named with A's company name and denominated in A's currency, and the
 * anomaly list carried A's employee names and pay movements.
 *
 * Run ids are random UUIDs, so this is not guessable; it is also not secret.
 * Ids travel in URLs, logs, exports and screenshots, and CLAUDE.md's rule is
 * that a missing `companyId` filter is a cross-tenant leak rather than a bug.
 *
 * Three things are asserted here, and the second is the one that is easy to
 * miss:
 *
 * 1. Another company's run id answers **NOT_FOUND**, not FORBIDDEN, so the
 *    refusal does not confirm the id exists.
 * 2. **No Claude call is attempted** on that path. A leak that bills the victim
 *    for the model call that leaked their data is worse than one that does not,
 *    and a scope check placed after the generation would still have passed (1).
 * 3. Spending a Claude call needs the editor role, `aiEnabled` and a live
 *    entitlement — reading a stored narrative needs none of those.
 *
 * Every name here is invented.
 */

/**
 * `@saas/ai` is the money boundary, so the test mocks the boundary rather than
 * the network.
 *
 * Each generator in the mock calls `callClaude` before answering, which is what
 * makes `expect(callClaude).not.toHaveBeenCalled()` mean "nothing was spent"
 * instead of "nothing reached Anthropic". Mocking `callClaude` alone would not
 * work: the real generators import it from `./client` inside the package, so a
 * mock of the package's export would never be the function they call, and the
 * assertion would pass vacuously.
 *
 * `isAiAvailable` is forced true so `canGenerate` is answered as it would be in
 * production with a key set; the suite has no key.
 */
const ai = vi.hoisted(() => {
  const callClaude = vi.fn(async () => ({
    text: null as string | null,
    error: null as string | null,
    model: "claude-test",
  }));

  /**
   * Spelled out rather than inferred: inference from the happy path gives
   * `source: "ai"` and `model: string`, and then the one case that matters —
   * `mockImplementationOnce` returning the rule-based fallback — does not
   * typecheck.
   */
  interface MockNarrative {
    narrative: {
      summary: string;
      highlights: string[];
      concerns: string[];
      severity: "routine" | "review" | "critical";
    };
    source: "ai" | "rules";
    model: string | null;
  }

  return {
    callClaude,
    generateNarrativeWithSource: vi.fn(
      async (
        _summary: unknown,
        companyName: string,
        currentPeriod: string,
        _previousPeriod: string,
        currency: string,
      ): Promise<MockNarrative> => {
        await callClaude();
        return {
          narrative: {
            summary: `Model narrative for ${companyName} covering ${currentPeriod} in ${currency}.`,
            highlights: [],
            concerns: [],
            severity: "routine",
          },
          source: "ai",
          model: "claude-test",
        };
      },
    ),
    refineAnomalies: vi.fn(async (flags: Array<{ description: string }>) => {
      await callClaude();
      return flags.map((f) => ({ ...f, description: `refined: ${f.description}` }));
    }),
    answerQuestion: vi.fn(async (question: string) => {
      await callClaude();
      return { answer: `Model answer to: ${question}`, confidence: "high" as const };
    }),
    generateAuditSummary: vi.fn(async (input: { companyName: string }) => {
      await callClaude();
      return `Model audit summary for ${input.companyName}`;
    }),
  };
});

vi.mock("@saas/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@saas/ai")>();
  return { ...actual, isAiAvailable: true, DEFAULT_MODEL: "claude-test", ...ai };
});

const { aiRouter } = await import("@/server/routers/ai");

type Role = "admin" | "manager" | "viewer";

interface Seeded {
  companyId: string;
  slug: string;
  users: Record<Role, string>;
  runId: string;
  employeeName: string;
}

let ctx: TestDb;
/** A live trial. */
let acme: Seeded;
/** A live trial, and the company that must never see Acme's data. */
let globex: Seeded;
/** Its 14 days ran out a fortnight ago. */
let lapsed: Seeded;
/** `aiEnabled: false`, to separate "may not spend" from "cannot spend". */
let aiOff: Seeded;

const DAY_MS = 24 * 60 * 60 * 1000;

function liveTrial(): Record<string, unknown> {
  const startedAt = new Date(Date.now() - 2 * DAY_MS);
  return {
    onboardingCompletedAt: startedAt.toISOString(),
    trialStartedAt: startedAt.toISOString(),
    trialEndsAt: new Date(startedAt.getTime() + 14 * DAY_MS).toISOString(),
  };
}

function endedTrial(): Record<string, unknown> {
  const startedAt = new Date(Date.now() - 30 * DAY_MS);
  return {
    onboardingCompletedAt: startedAt.toISOString(),
    trialStartedAt: startedAt.toISOString(),
    trialEndsAt: new Date(startedAt.getTime() + 14 * DAY_MS).toISOString(),
  };
}

/** Enough of an `AggregatedSummary` for the router to pass along. */
function resultSummary(slug: string) {
  return {
    totalPayrollVariance: { absolute: 1200, percentage: 2.5 },
    employeesAffected: { total: 1, increased: 1, decreased: 0, unchanged: 0 },
    newEmployees: 0,
    departedEmployees: 0,
    anomalies: [],
    largestIncrease: null,
    largestDecrease: null,
    averageChange: { absolute: 1200, percentage: 2.5 },
    note: `summary of ${slug}`,
  };
}

async function seedCompany(
  slug: string,
  companyName: string,
  currency: string,
  settings: Record<string, unknown>,
): Promise<Seeded> {
  const companyRes = await ctx.db.execute(sql`
    INSERT INTO companies (name, slug, currency_code, settings)
    VALUES (${companyName}, ${slug}, ${currency}, ${JSON.stringify(settings)}::jsonb)
    RETURNING id
  `);
  const companyId = (companyRes.rows[0] as { id: string }).id;

  const users = {} as Record<Role, string>;
  let adminId = "";
  for (const role of ["admin", "manager", "viewer"] as Role[]) {
    const clerkUserId = `clerk_${slug}_${role}`;
    const res = await ctx.db.execute(sql`
      INSERT INTO users (company_id, email, name, role, clerk_user_id)
      VALUES (${companyId}, ${`${role}@${slug}.test`}, ${role}, ${role}, ${clerkUserId})
      RETURNING id
    `);
    users[role] = clerkUserId;
    if (role === "admin") adminId = (res.rows[0] as { id: string }).id;
  }

  const periodRes = await ctx.db.execute(sql`
    INSERT INTO payroll_periods
      (company_id, period_type, period_start, period_end, currency_code, status, source)
    VALUES (${companyId}, 'monthly', '2026-02-01', '2026-02-28', ${currency}, 'ready', 'upload')
    RETURNING id
  `);
  const periodId = (periodRes.rows[0] as { id: string }).id;

  const runRes = await ctx.db.execute(sql`
    INSERT INTO comparison_runs
      (company_id, current_period_id, previous_period_id, status, result_summary, created_by_id)
    VALUES (${companyId}, ${periodId}, ${periodId}, 'complete',
            ${JSON.stringify(resultSummary(slug))}::jsonb, ${adminId})
    RETURNING id
  `);
  const runId = (runRes.rows[0] as { id: string }).id;

  // The anomaly list is the leak with a person's name in it, so each company
  // gets a distinct invented one.
  const employeeName = slug === "acme" ? "Dana Okonkwo" : `Employee of ${slug}`;
  await ctx.db.execute(sql`
    INSERT INTO comparison_results
      (comparison_run_id, employee_external_id, employee_name, department,
       current_components, previous_components, component_deltas,
       gross_delta, net_delta, status, anomaly_flags)
    VALUES (${runId}, ${`${slug}-E1`}, ${employeeName}, 'Finance',
            '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
            '1200.00', '900.00', 'increased',
            ${JSON.stringify([
              {
                employeeId: `${slug}-E1`,
                employeeName,
                type: "large_change_no_explanation",
                severity: "warning",
                description: `${employeeName} rose by 14% with no component explaining it`,
              },
            ])}::jsonb)
  `);

  return { companyId, slug, users, runId, employeeName };
}

function caller(seeded: Seeded, role: Role) {
  return aiRouter.createCaller({ userId: seeded.users[role], db: ctx.db } as never);
}

async function storedNarrativeRow(runId: string) {
  const res = await ctx.db.execute(sql`
    SELECT ai_narrative AS "aiNarrative",
           ai_narrative_source AS "aiNarrativeSource",
           ai_narrative_model AS "aiNarrativeModel"
    FROM comparison_runs WHERE id = ${runId}
  `);
  return res.rows[0] as {
    aiNarrative: string | null;
    aiNarrativeSource: string | null;
    aiNarrativeModel: string | null;
  };
}

async function clearStoredNarrative(runId: string) {
  await ctx.db.execute(sql`
    UPDATE comparison_runs
       SET ai_narrative = NULL, ai_narrative_source = NULL, ai_narrative_model = NULL
     WHERE id = ${runId}
  `);
}

beforeAll(async () => {
  ctx = await createTestDb();
  acme = await seedCompany("acme", "Acme Payroll", "USD", liveTrial());
  globex = await seedCompany("globex", "Globex Pty", "AUD", liveTrial());
  lapsed = await seedCompany("lapsed", "Lapsed Ltd", "GBP", endedTrial());
  aiOff = await seedCompany("aioff", "Quiet Co", "EUR", { ...liveTrial(), aiEnabled: false });
}, 120_000);

afterAll(async () => {
  await ctx?.close();
});

beforeEach(() => {
  ai.callClaude.mockClear();
  ai.generateNarrativeWithSource.mockClear();
  ai.refineAnomalies.mockClear();
  ai.answerQuestion.mockClear();
  ai.generateAuditSummary.mockClear();
});

describe("another company's comparison run is NOT_FOUND", () => {
  /**
   * Globex's caller is an admin throughout this block. A viewer would be
   * refused by the role gate on the three generating procedures before the
   * scope check ever ran, which would prove the wrong thing.
   */
  it("getNarrative", async () => {
    await expect(
      caller(globex, "admin").getNarrative({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  it("getAnomalyRefinement", async () => {
    await expect(
      caller(globex, "admin").getAnomalyRefinement({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  it("askQuestion", async () => {
    await expect(
      caller(globex, "admin").askQuestion({
        comparisonRunId: acme.runId,
        question: "Who had the largest increase?",
      }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  it("generateAuditSummary", async () => {
    await expect(
      caller(globex, "admin").generateAuditSummary({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  it("generateNarrative", async () => {
    await expect(
      caller(globex, "admin").generateNarrative({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  it("refineAnomalies", async () => {
    await expect(
      caller(globex, "admin").refineAnomalies({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });

  /**
   * The refusal must not be a FORBIDDEN that confirms the id exists.
   *
   * Asserted on the error's `code`, not its message: `rejects.toThrow` matches
   * the message, and every message here would pass a `/NOT_FOUND/` regex only
   * by accident of wording.
   */
  it("answers the code NOT_FOUND, not FORBIDDEN, which would confirm the id", async () => {
    const codes: string[] = [];
    const attempts = [
      () => caller(globex, "admin").getNarrative({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").getAnomalyRefinement({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").askQuestion({ comparisonRunId: acme.runId, question: "Why?" }),
      () => caller(globex, "admin").generateAuditSummary({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").generateNarrative({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").refineAnomalies({ comparisonRunId: acme.runId }),
    ];

    for (const attempt of attempts) {
      try {
        await attempt();
        codes.push("resolved");
      } catch (err) {
        codes.push((err as { code?: string }).code ?? "unknown");
      }
    }

    expect(codes).toEqual(Array(attempts.length).fill("NOT_FOUND"));
  });
});

describe("no Claude call is attempted for another company's run", () => {
  it("spends nothing on any of the six", async () => {
    const attempts = [
      () => caller(globex, "admin").getNarrative({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").getAnomalyRefinement({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").askQuestion({ comparisonRunId: acme.runId, question: "Why?" }),
      () => caller(globex, "admin").generateAuditSummary({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").generateNarrative({ comparisonRunId: acme.runId }),
      () => caller(globex, "admin").refineAnomalies({ comparisonRunId: acme.runId }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toThrow(/NOT_FOUND|not found/i);
    }

    expect(ai.callClaude).not.toHaveBeenCalled();
    expect(ai.generateNarrativeWithSource).not.toHaveBeenCalled();
    expect(ai.refineAnomalies).not.toHaveBeenCalled();
    expect(ai.answerQuestion).not.toHaveBeenCalled();
    expect(ai.generateAuditSummary).not.toHaveBeenCalled();
  });

  /**
   * Without this the assertion above could pass because the mock is never
   * wired up at all, which is the way a "nothing was called" test rots.
   */
  it("and the same mock does record a call for the caller's own run", async () => {
    await clearStoredNarrative(globex.runId);
    await caller(globex, "admin").generateNarrative({ comparisonRunId: globex.runId });
    expect(ai.callClaude).toHaveBeenCalledTimes(1);
    expect(ai.generateNarrativeWithSource).toHaveBeenCalledTimes(1);
  });
});

describe("the anomaly list is read only after the scope check", () => {
  it("never returns another company's employee names", async () => {
    const own = await caller(acme, "admin").getAnomalyRefinement({ comparisonRunId: acme.runId });
    expect(own.anomalies.map((a) => a.employeeName)).toContain(acme.employeeName);

    // The same id through Globex's caller must yield nothing at all, rather
    // than Acme's row with Acme's name on it.
    await expect(
      caller(globex, "admin").getAnomalyRefinement({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/NOT_FOUND|not found/i);
  });
});

describe("who may spend a Claude call", () => {
  it("a viewer can read a stored narrative", async () => {
    await clearStoredNarrative(acme.runId);
    await caller(acme, "admin").generateNarrative({ comparisonRunId: acme.runId });
    ai.callClaude.mockClear();

    const read = await caller(acme, "viewer").getNarrative({ comparisonRunId: acme.runId });
    expect(read.narrative?.summary).toContain("Acme Payroll");
    expect(read.source).toBe("ai");
    // Reading is free: the stored text is returned, nothing is generated.
    expect(ai.callClaude).not.toHaveBeenCalled();
  });

  it("a viewer cannot trigger a new generation", async () => {
    await expect(
      caller(acme, "viewer").generateNarrative({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/admin or manager role/i);
    expect(ai.callClaude).not.toHaveBeenCalled();
  });

  it("a viewer cannot ask a question, refine anomalies or generate an audit summary", async () => {
    await expect(
      caller(acme, "viewer").askQuestion({ comparisonRunId: acme.runId, question: "Why?" }),
    ).rejects.toThrow(/admin or manager role/i);
    await expect(
      caller(acme, "viewer").refineAnomalies({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/admin or manager role/i);
    await expect(
      caller(acme, "viewer").generateAuditSummary({ comparisonRunId: acme.runId }),
    ).rejects.toThrow(/admin or manager role/i);
    expect(ai.callClaude).not.toHaveBeenCalled();
  });

  it("a viewer can read the rule-based anomaly list, without refining it", async () => {
    const res = await caller(acme, "viewer").getAnomalyRefinement({
      comparisonRunId: acme.runId,
    });
    expect(res.refined).toBe(false);
    expect(res.anomalies).toHaveLength(1);
    expect(res.anomalies[0]?.description).not.toMatch(/^refined:/);
    expect(ai.callClaude).not.toHaveBeenCalled();
  });

  it("a manager may generate, since EDITOR_ROLES has both", async () => {
    await caller(acme, "manager").refineAnomalies({ comparisonRunId: acme.runId });
    expect(ai.callClaude).toHaveBeenCalledTimes(1);
  });

  it("refuses generation when the company has switched AI off", async () => {
    await expect(
      caller(aiOff, "admin").generateNarrative({ comparisonRunId: aiOff.runId }),
    ).rejects.toThrow(/switched off/i);
    expect(ai.callClaude).not.toHaveBeenCalled();
  });

  it("but still lets that company read a summary", async () => {
    const read = await caller(aiOff, "viewer").getNarrative({ comparisonRunId: aiOff.runId });
    expect(read.canGenerate).toBe(false);
    /**
     * **Review PR 7.3 changed this contract**: nothing is stored, so the
     * procedure computes deterministic prose rather than answering with nulls.
     *
     * That is the point of the change — the Dashboard used to build its own
     * text because this returned nothing to show. A company with AI switched
     * off reads a summary and cannot generate one, which is exactly the right
     * pair of answers.
     */
    expect(read.narrative?.summary).toBeTruthy();
    expect(read.source).toBe("rules");
    expect(read.model).toBeNull();
    expect(ai.generateNarrativeWithSource).not.toHaveBeenCalled();
  });
});

describe("a company whose trial has ended is refused", () => {
  const calls: Array<[string, (c: ReturnType<typeof caller>) => Promise<unknown>]> = [
    ["getNarrative", (c) => c.getNarrative({ comparisonRunId: lapsed.runId })],
    ["getAnomalyRefinement", (c) => c.getAnomalyRefinement({ comparisonRunId: lapsed.runId })],
    ["askQuestion", (c) => c.askQuestion({ comparisonRunId: lapsed.runId, question: "Why?" })],
    ["generateAuditSummary", (c) => c.generateAuditSummary({ comparisonRunId: lapsed.runId })],
    ["generateNarrative", (c) => c.generateNarrative({ comparisonRunId: lapsed.runId })],
    ["refineAnomalies", (c) => c.refineAnomalies({ comparisonRunId: lapsed.runId })],
  ];

  for (const [name, call] of calls) {
    it(`${name} answers the paywall's refusal`, async () => {
      await expect(call(caller(lapsed, "admin"))).rejects.toThrow(/free trial has ended/i);
      expect(ai.callClaude).not.toHaveBeenCalled();
    });
  }
});

describe("the stored narrative and its source", () => {
  it("stores the source and model alongside the text", async () => {
    await clearStoredNarrative(acme.runId);
    const generated = await caller(acme, "admin").generateNarrative({
      comparisonRunId: acme.runId,
    });
    expect(generated.source).toBe("ai");
    expect(generated.model).toBe("claude-test");

    const row = await storedNarrativeRow(acme.runId);
    expect(row.aiNarrativeSource).toBe("ai");
    expect(row.aiNarrativeModel).toBe("claude-test");
    expect(JSON.parse(row.aiNarrative!).summary).toContain("Acme Payroll");
  });

  it("never labels rule-based text with a model name", async () => {
    await clearStoredNarrative(acme.runId);
    ai.generateNarrativeWithSource.mockImplementationOnce(async () => ({
      narrative: {
        summary: "Deterministic text.",
        highlights: [],
        concerns: [],
        severity: "routine" as const,
      },
      source: "rules" as const,
      model: null,
    }));

    const generated = await caller(acme, "admin").generateNarrative({
      comparisonRunId: acme.runId,
    });
    expect(generated.source).toBe("rules");
    expect(generated.model).toBeNull();

    const row = await storedNarrativeRow(acme.runId);
    expect(row.aiNarrativeSource).toBe("rules");
    expect(row.aiNarrativeModel).toBeNull();

    const read = await caller(acme, "viewer").getNarrative({ comparisonRunId: acme.runId });
    expect(read.source).toBe("rules");
    expect(read.model).toBeNull();
  });

  /**
   * The old `getNarrative` was a query that called the model on **every**
   * invocation and wrote the result only when the column was empty, so React
   * Query's refetch-on-focus spent a call each time and the stored text was
   * never read back by anything.
   */
  it("reads the cache instead of generating again", async () => {
    await clearStoredNarrative(acme.runId);
    await caller(acme, "admin").generateNarrative({ comparisonRunId: acme.runId });
    expect(ai.callClaude).toHaveBeenCalledTimes(1);

    await caller(acme, "admin").getNarrative({ comparisonRunId: acme.runId });
    await caller(acme, "admin").getNarrative({ comparisonRunId: acme.runId });
    expect(ai.callClaude).toHaveBeenCalledTimes(1);

    // A second generate with something already stored is also free unless the
    // caller asks for it again explicitly.
    await caller(acme, "admin").generateNarrative({ comparisonRunId: acme.runId });
    expect(ai.callClaude).toHaveBeenCalledTimes(1);

    await caller(acme, "admin").generateNarrative({ comparisonRunId: acme.runId, force: true });
    expect(ai.callClaude).toHaveBeenCalledTimes(2);
  });

  it("computes rule-based prose when nothing is stored, and spends nothing", async () => {
    await clearStoredNarrative(acme.runId);
    const read = await caller(acme, "viewer").getNarrative({ comparisonRunId: acme.runId });

    /**
     * **Review PR 7.3.** This used to answer with nulls, which is why the
     * Dashboard wrote its own prose in the page component — and that prose
     * printed a negative variance without its minus sign and said "0 new
     * employees were added this period".
     *
     * `source` is "rules" and `model` is null: CLAUDE.md's rule that
     * rule-based text is never labelled with a model name, now enforced on the
     * one path that reaches every first view of a comparison.
     */
    expect(read.narrative?.summary).toBeTruthy();
    expect(read.source).toBe("rules");
    expect(read.model).toBeNull();
    expect(read.canGenerate).toBe(true);

    // A query that spent a call would be refetched on mount and on window
    // focus — the finding behind `server/rate-limit.ts`.
    expect(ai.generateNarrativeWithSource).not.toHaveBeenCalled();
  });

  /**
   * A row written before migration 0012 has text and no source. It must read
   * as "unattributed", never as the model's.
   */
  it("treats a legacy stored narrative as unattributed", async () => {
    await ctx.db.execute(sql`
      UPDATE comparison_runs
         SET ai_narrative = ${JSON.stringify({
           summary: "Written before the source column existed.",
           highlights: [],
           concerns: [],
           severity: "routine",
         })},
             ai_narrative_source = NULL,
             ai_narrative_model = NULL
       WHERE id = ${acme.runId}
    `);
    const read = await caller(acme, "viewer").getNarrative({ comparisonRunId: acme.runId });
    expect(read.narrative?.summary).toContain("before the source column");
    expect(read.source).toBeNull();
    expect(read.model).toBeNull();
  });

  it("ignores stored text that is not a narrative", async () => {
    await ctx.db.execute(sql`
      UPDATE comparison_runs SET ai_narrative = 'not json at all' WHERE id = ${acme.runId}
    `);
    const read = await caller(acme, "viewer").getNarrative({ comparisonRunId: acme.runId });

    // Unparseable stored text is treated as nothing stored, so the reader gets
    // the rule-based summary rather than a blank panel (review PR 7.3). What
    // matters is that the garbage never reaches the screen and is never
    // attributed to a model.
    expect(read.source).toBe("rules");
    expect(read.model).toBeNull();
    expect(read.narrative?.summary).not.toContain("not json at all");
  });
});

describe("the generated text is given the caller's own company", () => {
  it("uses the caller's company name and currency, not the run's", async () => {
    await clearStoredNarrative(globex.runId);
    await caller(globex, "admin").generateNarrative({ comparisonRunId: globex.runId });
    const [, companyName, , , currency] = ai.generateNarrativeWithSource.mock.calls[0]!;
    expect(companyName).toBe("Globex Pty");
    expect(currency).toBe("AUD");
  });

  /**
   * `ensureUser` names a brand-new company `"<name>'s company"` or
   * `"My company"`, and the narrative said "For My company, comparing …".
   * Neither is a name anybody chose, so the text gets a neutral phrase.
   */
  it("replaces ensureUser's placeholder name with a neutral phrase", async () => {
    const placeholder = await seedCompany("placeholder", "My company", "USD", liveTrial());
    await caller(placeholder, "admin").generateNarrative({ comparisonRunId: placeholder.runId });
    const [, companyName] = ai.generateNarrativeWithSource.mock.calls[0]!;
    expect(companyName).toBe("this company");
  });

  it("does the same for the derived placeholder", async () => {
    const derived = await seedCompany("derived", "Dana's company", "USD", liveTrial());
    await caller(derived, "admin").generateAuditSummary({ comparisonRunId: derived.runId });
    const [input] = ai.generateAuditSummary.mock.calls[0]!;
    expect(input.companyName).toBe("this company");
  });
});
