import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { comparisonRuns, comparisonResults, payrollPeriods, companies } from "@saas/db";
import { AiNarrative } from "@saas/types";
import {
  generateNarrativeWithSource,
  ruleBasedNarrative,
  refineAnomalies,
  answerQuestion,
  generateAuditSummary,
  isAiAvailable,
  type AnomalyContext,
  type AnomalyFinding,
} from "@saas/ai";
import { isPlaceholderCompanyName } from "@/lib/onboarding-options";
import { limitComparisonAiGeneration } from "../rate-limit";
import { memberProcedure, editorProcedure, router, type MemberContext } from "../trpc";

/**
 * The comparison feature's AI endpoints.
 *
 * **This router was a cross-tenant leak, and the only one found that was not
 * merely a role gap.** Every procedure was a `protectedProcedure` — so no
 * `ctx.companyId` — and each found its run with
 * `eq(comparisonRuns.id, input.comparisonRunId)` and nothing else;
 * `getAnomalyRefinement` read `comparison_results` by run id alone. Both
 * company lookups then read `eq(companies.id, run.companyId)`, the **other**
 * company's row, so a member of company B handed company A's run id received
 * A's narrative under A's company name in A's currency, and A's anomaly list
 * with its employee names and pay movements. Confirmed with two companies in
 * `test/ai-router-scope.test.ts`, which fails on the old code by returning
 * data where it expects a refusal.
 *
 * Three rules, in this order, in every procedure here:
 *
 * 1. **Scope first.** `and(id, companyId)` through `findRun`, before anything
 *    else reads, spends or writes. The refusal is `NOT_FOUND`, not
 *    `FORBIDDEN`: a `FORBIDDEN` confirms the id exists, and these ids travel in
 *    URLs, logs and screenshots.
 * 2. **Reading is free; generating is not.** A stored narrative is a
 *    `memberProcedure` — viewers see the dashboard already, through
 *    `comparisons.getById`. Spending a model call on the company's data is
 *    `editorProcedure` plus `aiEnabled` plus the rate limiter, exactly as
 *    `annual.generateInsights` is, and it is a **mutation**: as a query, React
 *    Query's refetch on mount and on focus spent a call every time (the finding
 *    behind `server/rate-limit.ts`).
 * 3. **The company comes from the caller**, `ctx.companyId`, never from the
 *    row that was just fetched. With (1) in place the two are equal — which is
 *    the point: reading the caller's own id cannot be wrong, and reading the
 *    row's cannot be checked by inspection.
 *
 * `askQuestion` and `generateAuditSummary` have no cache to read, so they are
 * generate-only and editor-gated throughout; `getAuditSummary` was renamed to
 * say that it spends. `getAnomalyRefinement` is split in two: the member half
 * returns the engine's own findings and calls nothing, and `refineAnomalies`
 * spends a call to improve their wording.
 */

const RunInput = z.object({ comparisonRunId: z.string().uuid() });

/** `ai` and `rules`, as stored in `comparison_runs.ai_narrative_source`. */
const NarrativeSource = z.enum(["ai", "rules"]);
type NarrativeSource = z.infer<typeof NarrativeSource>;

interface StoredNarrative {
  narrative: AiNarrative | null;
  source: NarrativeSource | null;
  /** Never set unless `source` is `"ai"`. */
  model: string | null;
}

/**
 * The run, **scoped to the caller's company**, or NOT_FOUND.
 *
 * Every procedure in this file goes through this and nothing reads
 * `comparison_results` until it has returned.
 */
async function findRun(ctx: MemberContext, comparisonRunId: string) {
  const run = await ctx.db.query.comparisonRuns.findFirst({
    where: and(eq(comparisonRuns.id, comparisonRunId), eq(comparisonRuns.companyId, ctx.companyId)),
  });
  if (!run) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Comparison run not found" });
  }
  return run;
}

/** A run with no `result_summary` has nothing to narrate yet. */
function requireSummary(run: { resultSummary: unknown }): unknown {
  if (!run.resultSummary) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "No summary available" });
  }
  return run.resultSummary;
}

/**
 * The company name to put in generated text: the real one, or a neutral phrase.
 *
 * `ensureUser` names a brand-new company `"<name>'s company"`, or `"My
 * company"` when Clerk gave it no name, and onboarding step 1 exists to replace
 * that. Until somebody does, the narrative read "For My company, comparing …" —
 * addressed to the reader as if they had written it. `"Unknown"`, the previous
 * fallback for a missing row, is no better in a document a payroll manager
 * forwards.
 *
 * `isPlaceholderCompanyName` is shared with onboarding rather than copied, so
 * the two cannot disagree about which names are placeholders.
 */
export function narrativeCompanyName(name: string | null | undefined): string {
  const trimmed = name?.trim() ?? "";
  if (trimmed === "" || isPlaceholderCompanyName(trimmed)) return "this company";
  return trimmed;
}

/**
 * Whether the company has switched AI off.
 *
 * Read from `ctx.companySettings`, which the auth middleware already joined —
 * `annual.ts`'s `isAiEnabledForCompany` spends a query on the same question.
 * Absent means on, which is the existing default.
 */
function aiEnabled(ctx: MemberContext): boolean {
  const settings = ctx.companySettings;
  if (settings === null || typeof settings !== "object") return true;
  return (settings as { aiEnabled?: unknown }).aiEnabled !== false;
}

/**
 * The two gates in front of every model call: the company's own switch, then
 * the hourly ceiling.
 *
 * Called **after** the scope check, deliberately. A probe with another
 * company's id must not consume that company's allowance, and must not be told
 * whether its AI is switched on.
 */
async function assertMayGenerate(ctx: MemberContext): Promise<void> {
  if (!aiEnabled(ctx)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "AI is switched off for this company." });
  }

  const limit = await limitComparisonAiGeneration(ctx.companyId);
  if (!limit.success) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: limit.reset
        ? `AI generation is limited to 5 per hour. Try again after ${new Date(limit.reset).toISOString()}.`
        : "AI generation is limited to 5 per hour.",
    });
  }
}

/**
 * The caller's own company and the run's two period labels.
 *
 * Both period lookups carry `companyId` as well as the id. The run is already
 * scoped, so its periods cannot belong to anyone else — but a predicate that
 * is right only because of something checked elsewhere is the shape this whole
 * file is a fix for.
 */
async function narrativeContext(
  ctx: MemberContext,
  run: { currentPeriodId: string; previousPeriodId: string },
) {
  const company = await ctx.db.query.companies.findFirst({
    where: eq(companies.id, ctx.companyId),
    columns: { name: true, currencyCode: true },
  });

  const [currentPeriod, previousPeriod] = await Promise.all([
    ctx.db.query.payrollPeriods.findFirst({
      where: and(
        eq(payrollPeriods.id, run.currentPeriodId),
        eq(payrollPeriods.companyId, ctx.companyId),
      ),
      columns: { periodStart: true, periodEnd: true },
    }),
    ctx.db.query.payrollPeriods.findFirst({
      where: and(
        eq(payrollPeriods.id, run.previousPeriodId),
        eq(payrollPeriods.companyId, ctx.companyId),
      ),
      columns: { periodStart: true, periodEnd: true },
    }),
  ]);

  return {
    companyName: narrativeCompanyName(company?.name),
    // Step 8b: the narrative states amounts, so it needs the code they are in.
    currency: company?.currencyCode ?? "USD",
    currentLabel: currentPeriod
      ? `${currentPeriod.periodStart} - ${currentPeriod.periodEnd}`
      : "Current",
    previousLabel: previousPeriod
      ? `${previousPeriod.periodStart} - ${previousPeriod.periodEnd}`
      : "Previous",
  };
}

/**
 * The stored narrative, parsed rather than trusted.
 *
 * The column is free-form text written by this router, so a row can hold
 * anything an older build or a hand-edit left there. Unparseable text reads as
 * "nothing stored", which is honest and lets a generation replace it.
 *
 * A row with text and **no source** — anything written before migration 0012 —
 * is returned unattributed. Reporting it as `"ai"` is the mislabelling that
 * column exists to prevent, and reporting it as `"rules"` is equally a guess.
 */
function readStoredNarrative(run: {
  aiNarrative: string | null;
  aiNarrativeSource: string | null;
  aiNarrativeModel: string | null;
}): StoredNarrative {
  const empty: StoredNarrative = { narrative: null, source: null, model: null };
  if (!run.aiNarrative) return empty;

  let raw: unknown;
  try {
    raw = JSON.parse(run.aiNarrative);
  } catch {
    return empty;
  }

  const parsed = AiNarrative.safeParse(raw);
  if (!parsed.success) return empty;

  const source = NarrativeSource.safeParse(run.aiNarrativeSource);
  if (!source.success) return { narrative: parsed.data, source: null, model: null };

  return {
    narrative: parsed.data,
    source: source.data,
    model: source.data === "ai" ? run.aiNarrativeModel : null,
  };
}

/**
 * The engine's own findings for a run, from `comparison_results`.
 *
 * Mapped field by field instead of `as unknown as`: these rows are database
 * rows, not `ComparisonOutput`, and the cast that used to bridge the two is
 * what CLAUDE.md's "alias and parse, never cast" rule forbids. `numeric` comes
 * back as a string, so the deltas are converted here, at the boundary.
 *
 * The flags are parsed with `type` left open on purpose — see `AnomalyFinding`
 * in `@saas/ai`: the eight-value enum in `@saas/types` matches none of the
 * types the detector emits, so validating against it would drop every real
 * finding.
 */
const StoredAnomalyFlag = z.object({
  type: z.string(),
  severity: z.enum(["info", "warning", "critical"]),
  description: z.string(),
  /**
   * Review PR 9.3. Absent on every row written before it, so it parses as
   * `null`: "no amount recorded", which is what a row with no record of one is.
   */
  exposure: z
    .object({
      amount: z.number(),
      basis: z.string(),
      /**
       * Defaults to **false**, which is the direction that cannot overstate
       * exposure: a stored flag with no record of whether its amount is a
       * claim stays out of every money total rather than inflating one. No
       * such row exists — `exposure` and `counted` shipped together, so a row
       * either has the whole object or none of it — and this is what happens
       * if one ever does.
       */
      counted: z.boolean().default(false),
    })
    .nullish()
    .transform((value) => value ?? null),
});

const ComponentDeltaRow = z.object({
  component: z.string(),
  previousValue: z.number().nullable(),
  currentValue: z.number().nullable(),
  absoluteDiff: z.number().nullable(),
  percentageDiff: z.number().nullable(),
});

async function loadFindings(
  ctx: MemberContext,
  runId: string,
): Promise<{ findings: AnomalyFinding[]; context: AnomalyContext[] }> {
  const rows = await ctx.db
    .select({
      employeeExternalId: comparisonResults.employeeExternalId,
      employeeName: comparisonResults.employeeName,
      department: comparisonResults.department,
      status: comparisonResults.status,
      grossDelta: comparisonResults.grossDelta,
      netDelta: comparisonResults.netDelta,
      componentDeltas: comparisonResults.componentDeltas,
      anomalyFlags: comparisonResults.anomalyFlags,
    })
    .from(comparisonResults)
    .where(eq(comparisonResults.comparisonRunId, runId));

  const findings: AnomalyFinding[] = [];
  const context: AnomalyContext[] = [];

  for (const row of rows) {
    const flags = z.array(StoredAnomalyFlag).safeParse(row.anomalyFlags);
    const deltas = z.array(ComponentDeltaRow).safeParse(row.componentDeltas);
    const status = z
      .enum(["unchanged", "increased", "decreased", "new", "departed"])
      .safeParse(row.status);

    for (const flag of flags.success ? flags.data : []) {
      // The employee is the row's, never the flag's: a stored flag may carry a
      // name, and the row is the record.
      findings.push({
        employeeId: row.employeeExternalId,
        employeeName: row.employeeName,
        type: flag.type,
        severity: flag.severity,
        description: flag.description,
      });
    }

    context.push({
      employeeExternalId: row.employeeExternalId,
      employeeName: row.employeeName,
      department: row.department,
      status: status.success ? status.data : "unchanged",
      grossDelta: row.grossDelta === null ? null : Number(row.grossDelta),
      netDelta: row.netDelta === null ? null : Number(row.netDelta),
      componentDeltas: deltas.success ? deltas.data : [],
      anomalyFlags: flags.success ? flags.data : null,
    });
  }

  return { findings, context };
}

export const aiRouter = router({
  /**
   * The stored narrative, or nulls. **Never generates, never spends.**
   *
   * This was the leak's widest surface and also its most expensive: it called
   * the model on every invocation and wrote the result only when the column was
   * empty, so the stored text was never read back by anything and a refetch
   * paid for a fresh narrative each time.
   */
  getNarrative: memberProcedure.input(RunInput).query(async ({ ctx, input }) => {
    const run = await findRun(ctx, input.comparisonRunId);
    const stored = readStoredNarrative(run);

    /**
     * **Deterministic prose when nothing is stored** (review PR 7.3).
     *
     * The Dashboard wrote its own text in the page component and labelled it
     * nothing at all. It now reads this, so there is one narrative in the
     * product and `source` always says what wrote it — the whole point of
     * migration 0012's two columns, which until now nothing read.
     *
     * **`source: "rules"`, never null and never "ai".** A viewer, or any member
     * of a company with AI switched off, sees this text; mislabelling it would
     * put a model's name on arithmetic.
     *
     * It spends nothing: `ruleBasedNarrative` calls no model. That is what makes
     * it safe to compute on a `memberProcedure`, where generating would not be
     * — and it is why this stays a query while every generating procedure is a
     * mutation.
     *
     * Costs one extra read (the company and the two periods, for the labels and
     * the currency) and only when nothing is stored, which is the first view of
     * a comparison and no other.
     */
    if (stored.narrative) {
      return { ...stored, canGenerate: isAiAvailable && aiEnabled(ctx) };
    }

    const summary = run.resultSummary;
    if (!summary || typeof summary !== "object") {
      return { ...stored, canGenerate: isAiAvailable && aiEnabled(ctx) };
    }

    const { companyName, currency, currentLabel, previousLabel } = await narrativeContext(
      ctx,
      run,
    );
    return {
      narrative: ruleBasedNarrative(
        summary as Parameters<typeof ruleBasedNarrative>[0],
        companyName,
        currentLabel,
        previousLabel,
        currency,
      ),
      source: "rules" as const,
      model: null,
      canGenerate: isAiAvailable && aiEnabled(ctx),
    };
  }),

  /**
   * Writes a narrative for the run, and records what wrote it.
   *
   * Returns what is already stored unless `force` is set: "read the cache
   * before spending" is the behaviour, not a hint, so an editor pressing the
   * button twice pays once. `force` is the explicit regenerate.
   */
  generateNarrative: editorProcedure
    .input(RunInput.extend({ force: z.boolean().default(false) }))
    .mutation(async ({ ctx, input }) => {
      const run = await findRun(ctx, input.comparisonRunId);

      const stored = readStoredNarrative(run);
      if (stored.narrative && !input.force) {
        return { ...stored, canGenerate: isAiAvailable && aiEnabled(ctx), generated: false };
      }

      const summary = requireSummary(run);
      await assertMayGenerate(ctx);

      const { companyName, currency, currentLabel, previousLabel } = await narrativeContext(
        ctx,
        run,
      );

      const result = await generateNarrativeWithSource(
        summary as Parameters<typeof generateNarrativeWithSource>[0],
        companyName,
        currentLabel,
        previousLabel,
        currency,
      );

      // Only a real model answer is stored under a model name; rule-based text
      // is stored as such, so the UI can label it honestly.
      const model = result.source === "ai" ? result.model : null;
      await ctx.db
        .update(comparisonRuns)
        .set({
          aiNarrative: JSON.stringify(result.narrative),
          aiNarrativeSource: result.source,
          aiNarrativeModel: model,
          updatedAt: new Date(),
        })
        .where(and(eq(comparisonRuns.id, run.id), eq(comparisonRuns.companyId, ctx.companyId)));

      return {
        narrative: result.narrative,
        source: result.source,
        model,
        canGenerate: isAiAvailable && aiEnabled(ctx),
        generated: true,
      };
    }),

  /**
   * The engine's findings for the run, as detected. No model call.
   *
   * The refinement itself is `refineAnomalies` below. Splitting them is what
   * lets a viewer read the anomaly list — which the Dashboard shows them
   * anyway — without being able to spend the company's allowance by loading a
   * page.
   */
  getAnomalyRefinement: memberProcedure.input(RunInput).query(async ({ ctx, input }) => {
    const run = await findRun(ctx, input.comparisonRunId);
    const { findings } = await loadFindings(ctx, run.id);
    return { anomalies: findings, refined: false };
  }),

  /** Lets the model reword the engine's findings. It cannot add or drop one. */
  refineAnomalies: editorProcedure.input(RunInput).mutation(async ({ ctx, input }) => {
    const run = await findRun(ctx, input.comparisonRunId);
    await assertMayGenerate(ctx);

    const { findings, context } = await loadFindings(ctx, run.id);
    const refined = await refineAnomalies(findings, context);
    return { anomalies: refined, refined: true };
  }),

  /**
   * Answers a question about the run.
   *
   * Generate-only: there is nothing stored to read, so every call is a model
   * call and the editor gate applies to all of it. It is a mutation for the
   * same reason — a question is not something to re-ask on window focus.
   */
  askQuestion: editorProcedure
    .input(RunInput.extend({ question: z.string().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const run = await findRun(ctx, input.comparisonRunId);
      await assertMayGenerate(ctx);
      return answerQuestion(input.question, run);
    }),

  /**
   * The audit summary for the run. Generate-only, like `askQuestion`.
   *
   * Named `getAuditSummary` before, as a query. The name said "read" while the
   * body spent a model call on every invocation.
   */
  generateAuditSummary: editorProcedure.input(RunInput).mutation(async ({ ctx, input }) => {
    const run = await findRun(ctx, input.comparisonRunId);
    const summary = requireSummary(run);
    await assertMayGenerate(ctx);

    const { companyName, currency, currentLabel, previousLabel } = await narrativeContext(ctx, run);

    return generateAuditSummary({
      summary: summary as Parameters<typeof generateAuditSummary>[0]["summary"],
      companyName,
      currentPeriod: currentLabel,
      previousPeriod: previousLabel,
      // Step 8b: four `$` signs were hardcoded in the rule-based summary.
      currency,
    });
  }),
});
