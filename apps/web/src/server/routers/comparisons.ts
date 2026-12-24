import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, and, desc, inArray, lt, sql } from "drizzle-orm";
import { comparisonAdjacency } from "@/lib/period-gaps";
import { resolveFiscalStartMonth } from "@saas/payroll-core";
import { parseTolerances } from "../employee-file/scope";
import {
  minGroupSizeOfSettings,
  suppressComparisonDepartments,
} from "../small-group-visibility";
import {
  comparisonRuns,
  comparisonResults,
  componentCategories,
  exportHistory,
  payrollPeriods,
  employeeSnapshots,
  users,
  companies,
  anomalyReviews,
} from "@saas/db";
import {
  aggregateResults,
  classifyComponent,
  detectLifeEvent,
  isPartPeriod,
  minorUnits,
  runComparison,
  DuplicateEmployeeIdsError,
} from "@saas/payroll-core";
import type { Category, ComparisonOutput, EmployeeRecord } from "@saas/payroll-core";
import {
  memberProcedure,
  payDetailProcedure,
  router,
  PAY_DETAIL_ROLES,
  EDITOR_ROLES,
} from "../trpc";
import { CategoryEnum } from "../categories";
import { formatMoney } from "@/components/annual/annual-utils";
import { parseRows } from "../parse-rows";
import { formatPeriodLabel } from "@/lib/date";
import {
  buildComparisonCsv,
  buildComparisonWorkbook,
  COMPARISON_WORKBOOK_SHEETS,
} from "../export/comparison-workbook";

/**
 * A `comparison_results` row, as the export reads it back.
 *
 * These are drizzle-typed columns rather than raw SQL, so there is nothing to
 * alias — but the four `jsonb` columns and `status` arrive as `unknown` and
 * `string`, and widening them with `as` would let a shape the comparator never
 * produces through into the workbook. Parsed instead, which is the same rule
 * `routers/annual.ts` applies to its raw rows and the reason `parseRows` exists.
 */
const JsonNumberSchema = z
  .union([z.number(), z.string()])
  .nullable()
  .transform((value) => {
    if (value === null) return null;
    // A component value stored by an older build can be a numeric string in
    // jsonb. `Number(s)` is the boundary conversion CLAUDE.md's Money section
    // describes; anything that is not a finite number is a gap, not a zero.
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  });

const ComponentMapSchema = z.record(z.string(), JsonNumberSchema);

const ComparisonStatusSchema = z.enum(["unchanged", "increased", "decreased", "new", "departed"]);

const ResultRowSchema = z.object({
  employeeExternalId: z.string(),
  employeeName: z.string(),
  department: z.string().nullable(),
  currentComponents: ComponentMapSchema,
  previousComponents: ComponentMapSchema,
  componentDeltas: z.array(
    z.object({
      component: z.string(),
      previousValue: JsonNumberSchema,
      currentValue: JsonNumberSchema,
      absoluteDiff: JsonNumberSchema,
      percentageDiff: JsonNumberSchema,
    }),
  ),
  grossDelta: z.string(),
  netDelta: z.string(),
  status: ComparisonStatusSchema,
  anomalyFlags: z
    .array(
      z.object({
        type: z.string(),
        severity: z.enum(["info", "warning", "critical"]),
        description: z.string(),
        /**
         * **A row stored before review PR 9.3 has no `exposure` key**, so it
         * parses as `null` and reads as "no amount recorded" — which is the
         * honest answer and the same shape `ai_narrative_source` uses for text
         * written before migration 0012. The Dashboard's approval total is
         * computed live by `aggregateResults` from `comparisons.run`, so it is
         * never short because of an old row; a stored row's exposure is read by
         * the Detailed View, the workbook and the AI context.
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
      }),
    )
    .nullable(),
});

/**
 * Every read here resolves its row by id *and* company (finding 4e).
 *
 * `run`, `getById` and `getSummary` previously matched on id alone on a
 * `protectedProcedure`, so any signed-in user who could name a period or
 * comparison UUID got its contents back — for `run` that is every
 * `employee_snapshots` row for two periods, names and pay included. Only
 * `list` was scoped. These are reads, so they leaked rather than destroyed,
 * which makes them the more serious half of the scoping problem described in
 * CLAUDE.md.
 */
export const comparisonsRouter = router({
  run: memberProcedure
    .input(
      z.object({
        currentPeriodId: z.string().uuid(),
        previousPeriodId: z.string().uuid(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [currentPeriod, previousPeriod, company, savedCategories] = await Promise.all([
        ctx.db.query.payrollPeriods.findFirst({
          where: and(
            eq(payrollPeriods.id, input.currentPeriodId),
            eq(payrollPeriods.companyId, ctx.companyId),
          ),
        }),
        ctx.db.query.payrollPeriods.findFirst({
          where: and(
            eq(payrollPeriods.id, input.previousPeriodId),
            eq(payrollPeriods.companyId, ctx.companyId),
          ),
        }),
        // Step 8b: the comparison's figures have to reach the UI with a
        // currency, or `formatCurrency` labels a Lebanese payroll in dollars.
        // Read in the same batch, so it costs no extra round trip.
        ctx.db.query.companies.findFirst({
          where: eq(companies.id, ctx.companyId),
          // `settings` for review PR 13's minimum group size. Same batch, same
          // row the currency comes off, so it costs no extra round trip.
          columns: { currencyCode: true, settings: true },
        }),
        /**
         * The answers a payroll admin gave in the upload wizard.
         *
         * The gate and the annual engine have always read these; the
         * comparison never did, so it decided what counted as base pay from
         * the built-in vocabulary alone. In the same batch, so it costs no
         * extra round trip.
         */
        ctx.db
          .select({
            componentKey: componentCategories.componentKey,
            category: componentCategories.category,
          })
          .from(componentCategories)
          .where(eq(componentCategories.companyId, ctx.companyId)),
      ]);
      if (!currentPeriod || !previousPeriod) {
        throw new TRPCError({ code: "NOT_FOUND", message: "One or both periods not found" });
      }

      /**
       * **What the two periods are to each other** (review PR 7.5).
       *
       * This procedure checked that both belonged to the company and nothing
       * else — not their order, not whether they are adjacent, not whether they
       * share a cadence.
       *
       * **A reversed pair is refused, not labelled.** Every figure in the
       * comparison is signed, so swapping the periods does not mislabel the
       * variance: it inverts it. A fall of AUD 1,206.21 is reported as a rise
       * of AUD 1,206.21, correctly computed from the arguments given and wrong
       * about the payroll. The message names which period is earlier, because
       * "invalid pair" leaves an admin to work out which of two dropdowns to
       * change.
       */
      const span = comparisonAdjacency(
        previousPeriod,
        currentPeriod,
        /**
         * The company's own fiscal start, through the same resolver the
         * Employee File scope uses. It matters because the slot calendar the
         * skipped slots are counted on is anchored on it — a July-start
         * company counting a monthly gap against a January calendar would
         * name the wrong month.
         */
        resolveFiscalStartMonth(
          (company?.settings as { fiscalStartMonth?: number } | null)?.fiscalStartMonth,
          company ?? null,
        ),
      );
      if (span.reversed) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            currentPeriod.periodEnd === previousPeriod.periodEnd
              ? `Both periods end on ${currentPeriod.periodEnd}. Two registers for the same dates are a re-upload or a second pay run, not a period-on-period comparison.`
              : `The period picked as "current" (ending ${currentPeriod.periodEnd}) is earlier than the one picked as "previous" (ending ${previousPeriod.periodEnd}). Swap them.`,
        });
      }

      /**
       * **Which currency this comparison is in**, and the check that used to
       * be only a comment here.
       *
       * Step 8b says one currency per tenant, so this read
       * `company?.currencyCode` and nothing looked at what the two periods
       * actually carry. They can disagree, and they did: every path in the
       * upload modal sent a hardcoded `"USD"`, so an Australian company's
       * registers were all stored as USD. The Dashboard then read the company
       * and said AUD while the annual view read the periods and said USD —
       * one register, two currencies, on two screens.
       *
       * Two answers, because the two mismatches are not the same problem:
       *
       * - **The periods disagree with each other** — refused. Adding one
       *   currency to another is meaningless rather than mislabelled, and no
       *   label can rescue it. The message names which period holds which, so
       *   the admin knows which upload to correct.
       * - **The periods agree but differ from the company** — the periods
       *   win, and nothing is refused. This is the legacy shape above: the
       *   money is what it is, only the company's label disagrees, and
       *   refusing would lock a tenant out of their own payroll to fix a
       *   caption. Taking the periods' currency also makes this screen agree
       *   with the annual view, which already prefers what the periods carry.
       *   (The plan this came from said to refuse both; refusing the second
       *   would have bricked the company that found the bug.)
       */
      if (currentPeriod.currencyCode !== previousPeriod.currencyCode) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            `The period ending ${currentPeriod.periodEnd} is in ${currentPeriod.currencyCode} ` +
            `and the one ending ${previousPeriod.periodEnd} is in ${previousPeriod.currencyCode}. ` +
            `A variance across two currencies is not a number. Re-upload whichever register ` +
            `carries the wrong one.`,
        });
      }
      const currency = currentPeriod.currencyCode ?? company?.currencyCode ?? "USD";

      /**
       * The company's own mapping first, the shared classifier second — the
       * resolution order the annual router and the workbook both use, so one
       * component cannot be an earning on the dashboard and an employer cost
       * in the annual view.
       */
      const saved = new Map(
        parseRows(
          z.object({ componentKey: z.string(), category: CategoryEnum }),
          savedCategories,
          "component category",
        ).map((o) => [o.componentKey, o.category as Category]),
      );
      const categoryOf = (key: string): Category => saved.get(key) ?? classifyComponent(key);

      /**
       * The six uploaded periods before this pair, for the variable-pay
       * history. `checkNetChange` uses it only to escalate: a commission
       * more than twice the largest an employee had before stays a warning
       * rather than becoming a note. Six is the window the review names.
       */
      const priorPeriods = await ctx.db
        // The two dates ride along so the duplicate-payment sample can tell a
        // part period from a full one. Columns on a query that was already
        // being made, not a second request.
        .select({
          id: payrollPeriods.id,
          periodStart: payrollPeriods.periodStart,
          periodEnd: payrollPeriods.periodEnd,
        })
        .from(payrollPeriods)
        .where(
          and(
            eq(payrollPeriods.companyId, ctx.companyId),
            lt(payrollPeriods.periodEnd, previousPeriod.periodEnd),
          ),
        )
        .orderBy(desc(payrollPeriods.periodEnd))
        .limit(6);

      const [currentSnapshots, previousSnapshots] = await Promise.all([
        ctx.db
          .select()
          .from(employeeSnapshots)
          .where(eq(employeeSnapshots.payrollPeriodId, input.currentPeriodId)),
        ctx.db
          .select()
          .from(employeeSnapshots)
          .where(eq(employeeSnapshots.payrollPeriodId, input.previousPeriodId)),
      ]);

      const toEmployeeRecord = (snapshots: typeof currentSnapshots): EmployeeRecord[] =>
        snapshots.map((s) => ({
          externalId: s.employeeExternalId,
          name: s.employeeName,
          department: s.department,
          components: s.components as Record<string, number | null>,
          grossSalary: Number(s.grossSalary),
          netSalary: Number(s.netSalary),
          // PR 6.4: the dates are already on the row, and are what let the
          // comparison say "leaving" in the month somebody is paid off rather
          // than "departed" in the month after.
          hireDate: s.hireDate,
          terminationDate: s.terminationDate,
          // Review PR 5.5: the register's categorical columns, for the one
          // rule that reads a fact about the person rather than the money.
          dimensions: (s.dimensions ?? {}) as Record<string, string>,
          // Review PR 5.7: a base-pay movement an FTE change explains is the
          // payroll working, and the message says so.
          fte: s.fte === null ? null : Number(s.fte),
        }));

      /**
       * **One row per pair, not one per press** (review PR 12.1).
       *
       * This inserted unconditionally, so pressing Compare twice wrote a
       * second `comparison_runs` row and a second full set of
       * `comparison_results` — every employee, every component delta — for
       * an answer the first row already held. `comparisons.list` filled with
       * duplicates of one comparison, and the Dashboard's narrative and
       * anomaly review were attached to whichever row the last press made.
       *
       * So a stored run for the same pair is **reused in place**: the pipeline
       * still runs (it is pure, and the snapshots are already fetched above),
       * but its output replaces that row's results rather than arriving beside
       * them.
       *
       * **What "unchanged" means**: the run `completed` and was created after
       * both periods were last written. `payroll_periods.updated_at` moves on
       * a re-ingest, so a corrected upload stops qualifying without anything
       * having to remember it — and the failure direction is a recompute, not
       * a stale answer.
       *
       * Reusing rather than returning early is deliberate: the two returns
       * would otherwise carry different shapes (the stored row holds
       * `comparison_results`, the live path `ComparisonOutput[]`), and the
       * Detailed View reads the latter. Rebuilding the outputs from storage is
       * what `exportWorkbook` does in ~120 lines; a second copy of that is a
       * worse trade than recomputing a pure function.
       */
      const reusable = await ctx.db.query.comparisonRuns.findFirst({
        where: and(
          eq(comparisonRuns.companyId, ctx.companyId),
          eq(comparisonRuns.currentPeriodId, input.currentPeriodId),
          eq(comparisonRuns.previousPeriodId, input.previousPeriodId),
          eq(comparisonRuns.status, "completed"),
          sql`${comparisonRuns.createdAt} >= ${currentPeriod.updatedAt}`,
          sql`${comparisonRuns.createdAt} >= ${previousPeriod.updatedAt}`,
        ),
        orderBy: desc(comparisonRuns.createdAt),
      });

      /**
       * **A viewer reads comparisons; it does not create them** (review PR
       * 12.1). With a stored run there is nothing to decide — the pair has
       * been compared and everyone may open it. Without one, answering means
       * writing two tables, and that is a write on a procedure CLAUDE.md keeps
       * open to viewers for *reading*.
       *
       * `FORBIDDEN` with the remedy named, not `NOT_FOUND`: nothing is being
       * hidden, and the person needs to know an admin or manager has to run
       * the pair once. The Dashboard reaches `comparisons.latest` first, so a
       * viewer normally never gets here at all.
       */
      if (!reusable && !EDITOR_ROLES.includes(ctx.currentUser.role as (typeof EDITOR_ROLES)[number])) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "This pair of periods has not been compared yet. An admin or manager needs to run it once, and then everyone can open it.",
        });
      }

      let run = reusable;
      if (run) {
        // The stored results are about to be replaced, not added to.
        await ctx.db
          .delete(comparisonResults)
          .where(eq(comparisonResults.comparisonRunId, run.id));
      } else {
        [run] = await ctx.db
          .insert(comparisonRuns)
          .values({
            companyId: ctx.companyId,
            currentPeriodId: input.currentPeriodId,
            previousPeriodId: input.previousPeriodId,
            status: "running",
            createdById: ctx.currentUser.id,
            // Review PR 7.5: measured now, because a register uploaded for the
            // gap later must not rewrite the history of a comparison run
            // across it. `reversed` is not stored — it is refused above, so a
            // stored row can only ever be false.
            pairSpan: { sameCadence: span.sameCadence, skipped: span.skipped },
          })
          .returning();
      }

      try {
        /**
         * Each employee's `bonus_commission` total per earlier period, newest
         * first. Empty when there is no history — the first few comparisons of
         * a year — and that is the quiet direction by design.
         */
        const variablePayHistory: Record<string, number[]> = {};
        /**
         * Review PR 5.7: the same shape, for the duplicate-payment median.
         * Built in the one pass below.
         */
        const basePayHistory: Record<string, number[]> = {};

        if (priorPeriods.length > 0) {
          const priorRows = await ctx.db
            .select({
              payrollPeriodId: employeeSnapshots.payrollPeriodId,
              employeeExternalId: employeeSnapshots.employeeExternalId,
              components: employeeSnapshots.components,
              // Same reason as the two dates above: a starter's first part
              // month is not a sample for a median of months.
              hireDate: employeeSnapshots.hireDate,
              terminationDate: employeeSnapshots.terminationDate,
            })
            .from(employeeSnapshots)
            .where(
              inArray(
                employeeSnapshots.payrollPeriodId,
                priorPeriods.map((r) => r.id),
              ),
            );

          /** Period order, so 'newest first' means what it says. */
          const rank = new Map(priorPeriods.map((r, i) => [r.id, i]));
          /** Each prior period's own window, for the part-period test below. */
          const windowOf = new Map(
            priorPeriods.map((r) => [r.id, { start: r.periodStart, end: r.periodEnd }]),
          );
          const perPeriod = new Map<string, Map<number, number>>();
          /**
           * Review PR 5.7: base pay per prior period, from the **same** pass.
           * The rows are already here for the variable-pay history, so the
           * duplicate-payment rule's sample costs no extra request.
           */
          const basePerPeriod = new Map<string, Map<number, number>>();

          for (const row of priorRows) {
            const components = (row.components ?? {}) as Record<string, unknown>;
            let variable = 0;
            let base = 0;
            for (const [key, value] of Object.entries(components)) {
              const amount = Number(value);
              if (!Number.isFinite(amount)) continue;
              const category = categoryOf(key);
              if (category === "bonus_commission") variable += amount;
              if (category === "base_salary") base += amount;
            }

            const slot = rank.get(row.payrollPeriodId);
            if (slot === undefined) continue;

            if (variable !== 0) {
              const byPeriod = perPeriod.get(row.employeeExternalId) ?? new Map<number, number>();
              byPeriod.set(slot, (byPeriod.get(slot) ?? 0) + variable);
              perPeriod.set(row.employeeExternalId, byPeriod);
            }

            /**
             * **A part period is not a sample either** — the period holding
             * this person's hire or termination date is a fraction of a
             * month's pay, and the duplicate-payment rule tests the current
             * month against an exact multiple of the median of these.
             *
             * Left in, a starter raises a critical in their third month: two
             * working days in the first and twenty-one in the second sum to
             * the twenty-three of the third, so the third is exactly twice
             * their mean. Seven new starters and rehires were flagged this
             * way across two Australian construction years, none of them a
             * duplicate payment.
             */
            const periodWindow = windowOf.get(row.payrollPeriodId);
            const isPart =
              periodWindow !== undefined &&
              isPartPeriod(periodWindow, {
                hireDate: row.hireDate,
                terminationDate: row.terminationDate,
              });

            // A period with no base pay is not a sample: it is an unpaid month,
            // and a zero in the median would halve it.
            if (base > 0 && !isPart) {
              const byPeriod =
                basePerPeriod.get(row.employeeExternalId) ?? new Map<number, number>();
              byPeriod.set(slot, (byPeriod.get(slot) ?? 0) + base);
              basePerPeriod.set(row.employeeExternalId, byPeriod);
            }
          }

          for (const [externalId, byPeriod] of perPeriod) {
            variablePayHistory[externalId] = [...byPeriod.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([, total]) => total);
          }

          for (const [externalId, byPeriod] of basePerPeriod) {
            basePayHistory[externalId] = [...byPeriod.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([, total]) => total);
          }
        }

        const { results, summary } = runComparison(
          toEmployeeRecord(currentSnapshots),
          toEmployeeRecord(previousSnapshots),
          {
            // Step 8a: the currency decides how many decimals every figure keeps
            // and what counts as a change at all. Without it a KWD one-fils
            // movement rounded to zero and read as "unchanged".
            currency,
            // PR 6.4: the two windows, so a hire or termination date can be
            // placed in one of them. Both periods were already loaded above.
            currentPeriod: {
              start: currentPeriod.periodStart,
              end: currentPeriod.periodEnd,
            },
            previousPeriod: {
              start: previousPeriod.periodStart,
              end: previousPeriod.periodEnd,
            },
            previousPeriodLabel: `${previousPeriod.periodStart} to ${previousPeriod.periodEnd}`,
            // The company's saved answers reach the detector and the
            // aggregator, so base pay is what this company says it is.
            categoryOf,
            variablePayHistory,
            basePayHistory,
            /**
             * **The company's own thresholds** (review PR 14.3).
             *
             * This procedure passed only the currency, so the comparison used
             * `DEFAULT_TOLERANCES` while the Employee File passed
             * `scope.tolerances` for the same company — two screens reading the
             * same pair and disagreeing about which movements are flagged. A
             * company that set `netChangePct` to 40 saw it obeyed on one page
             * and ignored on the other, with nothing saying which was right.
             *
             * `parseTolerances` rather than a cast, and it is the Employee
             * File's own parser: `settings` is jsonb with no validation on the
             * way in, and a hand-written `{"netChangePct": null}` spread into
             * the defaults overwrites 20 with `null`, after which every
             * `Math.abs(delta) > tol.netChangePct` is false and the flags go
             * silently quiet. One parser, so the two screens cannot differ in
             * how they survive a bad value either.
             */
            tolerances: parseTolerances(
              (company?.settings as { tolerances?: unknown } | null)?.tolerances,
            ),
            // Review PR 5.2: a flag's amounts print the way every card
            // prints them — `USD 2,358.98`, never `2358.98`.
            formatMoney: (amount) => formatMoney(amount, currency),
          },
        );

        const values = results.map((r) => ({
          comparisonRunId: run.id,
          employeeExternalId: r.employeeExternalId,
          employeeName: r.employeeName,
          department: r.department,
          currentComponents: r.currentComponents,
          previousComponents: r.previousComponents,
          componentDeltas: r.componentDeltas,
          grossDelta: String(r.grossDelta ?? 0),
          netDelta: String(r.netDelta ?? 0),
          status: r.status,
          anomalyFlags: r.anomalyFlags,
        }));

        await ctx.db.insert(comparisonResults).values(values);

        const [updated] = await ctx.db
          .update(comparisonRuns)
          .set({
            status: "completed",
            resultSummary: summary as unknown as Record<string, unknown>,
            updatedAt: new Date(),
          })
          .where(eq(comparisonRuns.id, run.id))
          .returning();

        /**
         * `canExport` is this screen's half of the export gate, and it is
         * decided here rather than in the browser.
         *
         * Exporting writes every employee's pay into a file that leaves the
         * product, so `comparisons.exportWorkbook` is a `payDetailProcedure`.
         * The table on screen stays a `memberProcedure` — CLAUDE.md records
         * viewers' access to it as a product decision, not an oversight — so
         * the page needs to be told which of the two it may offer. Shaped like
         * `settings.getCheckout`'s `canCheckout`: the server answers the role
         * question once, the UI reads the answer, and the two cannot disagree.
         * Hiding the button is courtesy; the procedure's own role check is the
         * boundary.
         */
        const canExport = PAY_DETAIL_ROLES.includes(
          ctx.currentUser.role as (typeof PAY_DETAIL_ROLES)[number],
        );

        /**
         * **Review PR 13: a department of one is a salary.** The AU year has
         * Management at one person and the US year has Executive at one, and
         * the department table states each as a company figure. Applied here on
         * the way out, never before the insert — the stored summary stays what
         * the admin who ran it computed.
         */
        return {
          comparisonRun: updated,
          summary: suppressComparisonDepartments(
            summary,
            ctx.currentUser.role,
            minGroupSizeOfSettings(company?.settings),
          ),
          results,
          currency,
          canExport,
          // Review PR 7.5. Measured above rather than read back off the row,
          // because a reused run (review PR 12.1) keeps the span it was first
          // made with and that is the span this pair still has.
          pairSpan: { sameCadence: span.sameCadence, skipped: span.skipped },
        };
      } catch (cause) {
        await ctx.db
          .update(comparisonRuns)
          .set({ status: "error", updatedAt: new Date() })
          .where(eq(comparisonRuns.id, run.id));

        // A duplicate employee ID is bad input, not a server fault, and its
        // message names the IDs and their row counts so the admin knows which
        // rows to correct (step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md). Reported
        // as INTERNAL_SERVER_ERROR it read "Comparison failed", which says
        // nothing and suggests the fault is ours.
        if (cause instanceof DuplicateEmployeeIdsError) {
          throw new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause });
        }
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Comparison failed", cause });
      }
    }),

  getById: memberProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const run = await ctx.db.query.comparisonRuns.findFirst({
        where: and(eq(comparisonRuns.id, input.id), eq(comparisonRuns.companyId, ctx.companyId)),
      });
      if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Comparison run not found" });

      const results = await ctx.db
        .select()
        .from(comparisonResults)
        .where(eq(comparisonResults.comparisonRunId, input.id))
        .orderBy(comparisonResults.employeeName);

      /**
       * **Review PR 13.** CLAUDE.md records a viewer's access to the per-employee
       * rows as a product decision — the owner answered that question on
       * 5 December 2026 and the answer was yes, so `results` goes out whole and
       * is not narrowed here. The department *table* is a different claim: it
       * says "this department costs X" in a table whose premise is that it
       * contains no individuals, and for a department of one that sentence is a
       * salary. Only `departmentBreakdown` is touched.
       */
      const company = await ctx.db.query.companies.findFirst({
        where: eq(companies.id, ctx.companyId),
        columns: { settings: true },
      });
      return {
        ...run,
        resultSummary: suppressComparisonDepartments(
          run.resultSummary,
          ctx.currentUser.role,
          minGroupSizeOfSettings(company?.settings),
        ),
        results,
      };
    }),

  /**
   * The Detailed View's export, on the `annual.exportWorkbook` pattern: the
   * file is built on the server and returned base64-encoded, and the browser
   * turns it into a download. Nothing is stored and no job is queued.
   *
   * **`payDetailProcedure`, not `memberProcedure`.** Reading the table on
   * screen and taking every employee's pay away as a file are different acts:
   * the file outlives the session, leaves the product and gets mailed around.
   * `comparisons.getById` keeps its role — CLAUDE.md forbids narrowing it as
   * part of unrelated work, and narrowing it would remove the Dashboard and
   * Detailed View from viewers.
   *
   * **A mutation, where the annual one is a query**, and that is the single
   * deliberate divergence from the pattern: this procedure writes the
   * `export_history` row that records who took the file. React Query refetches
   * queries on mount and on window focus, so a query that writes would file an
   * audit row every time the tab regained focus — finding A3 on the annual AI
   * cache, in a second place.
   *
   * Scoped to `ctx.companyId` twice over: the run is resolved by id **and**
   * company, and the two period ids come off that row rather than from the
   * input, so `employee_snapshots` — which carries no `companyId` of its own —
   * is reached only through periods already proven to belong to the caller.
   * This is the argument `server/employee-file/scope.ts` makes for the same
   * table.
   */
  exportWorkbook: payDetailProcedure
    .input(
      z.object({
        runId: z.string().uuid(),
        format: z.enum(["xlsx", "csv"]).default("xlsx"),
        /** Component keys for the Components sheet. All of them when absent. */
        columns: z.array(z.string().max(200)).max(1000).optional(),
        /** The filter row on screen. Omit a field for "all". */
        filters: z
          .object({
            search: z.string().max(200).optional(),
            department: z.string().max(200).optional(),
            status: ComparisonStatusSchema.optional(),
          })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const run = await ctx.db.query.comparisonRuns.findFirst({
        where: and(eq(comparisonRuns.id, input.runId), eq(comparisonRuns.companyId, ctx.companyId)),
      });
      if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Comparison run not found" });

      const periodIds = [run.currentPeriodId, run.previousPeriodId];

      // One batch: `db.batch` on neon-http sends the whole array as a single
      // HTTP request, so this costs one round trip rather than five.
      const [companyRows, periodRows, resultRows, snapshotRows, overrideRows, flagReviews] =
        await ctx.db.batch([
        ctx.db
          .select({ name: companies.name, currencyCode: companies.currencyCode })
          .from(companies)
          .where(eq(companies.id, ctx.companyId)),
        ctx.db
          .select({
            id: payrollPeriods.id,
            periodType: payrollPeriods.periodType,
            periodStart: payrollPeriods.periodStart,
            periodEnd: payrollPeriods.periodEnd,
          })
          .from(payrollPeriods)
          .where(
            and(eq(payrollPeriods.companyId, ctx.companyId), inArray(payrollPeriods.id, periodIds)),
          ),
        ctx.db
          .select()
          .from(comparisonResults)
          .where(eq(comparisonResults.comparisonRunId, run.id))
          // The order the screen opens in, so the file reads like the table.
          .orderBy(comparisonResults.employeeName, comparisonResults.employeeExternalId),
        /**
         * Gross and net per employee per period.
         *
         * `comparison_results` stores the deltas and the components but neither
         * period's gross or net, so the two-period figures the sheet needs come
         * from `employee_snapshots`.
         *
         * **Summed per employee id, with no `DISTINCT ON`.** `processUpload`
         * inserts a period's rows in one statement, so they share a
         * `created_at` and a `created_at DESC` tie-break picks an arbitrary row
         * — possibly a different one between runs. Summing is what ties to
         * `payroll_periods.total_gross` and is the Employee File's answer;
         * CLAUDE.md records the annual dashboard's `DISTINCT ON` as the
         * indefensible one of the three. In practice a run cannot hold
         * duplicates anyway: `runComparison` throws `DuplicateEmployeeIdsError`
         * before a run completes.
         */
        ctx.db
          .select({
            payrollPeriodId: employeeSnapshots.payrollPeriodId,
            employeeExternalId: employeeSnapshots.employeeExternalId,
            grossSalary: employeeSnapshots.grossSalary,
            netSalary: employeeSnapshots.netSalary,
            /**
             * The life event is **not** stored on `comparison_results` — only
             * `status` is — so the workbook recomputes it with the same
             * `detectLifeEvent` the dashboard uses, and these are what it
             * needs. The per-period name matters as much as the dates: an id
             * reuse is a changed name **and** a changed hire date, and the
             * stored result row carries one name for both sides, so it could
             * never tell. The snapshots carry each period's own.
             */
            employeeName: employeeSnapshots.employeeName,
            hireDate: employeeSnapshots.hireDate,
            terminationDate: employeeSnapshots.terminationDate,
          })
          .from(employeeSnapshots)
          .where(inArray(employeeSnapshots.payrollPeriodId, periodIds)),
        ctx.db
          .select({
            componentKey: componentCategories.componentKey,
            category: componentCategories.category,
          })
          .from(componentCategories)
          .where(eq(componentCategories.companyId, ctx.companyId)),
        /**
         * **Review PR 12.3: the judgements recorded for this pair.**
         *
         * In the same batch, so the Flags sheet's review columns cost no extra
         * round trip. Keyed on the period pair rather than the run, which is
         * what lets a note survive the re-run that follows a corrected upload —
         * see `server/routers/anomaly-reviews.ts`.
         */
        ctx.db
          .select({
            employeeExternalId: anomalyReviews.employeeExternalId,
            flagType: anomalyReviews.flagType,
            status: anomalyReviews.status,
            note: anomalyReviews.note,
          })
          .from(anomalyReviews)
          .where(
            and(
              eq(anomalyReviews.companyId, ctx.companyId),
              eq(anomalyReviews.currentPeriodId, run.currentPeriodId),
              eq(anomalyReviews.previousPeriodId, run.previousPeriodId),
            ),
          ),
      ]);

      const current = periodRows.find((p) => p.id === run.currentPeriodId);
      const previous = periodRows.find((p) => p.id === run.previousPeriodId);
      if (!current || !previous) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "The periods this comparison was run on are no longer available",
        });
      }

      const currency = companyRows[0]?.currencyCode ?? "USD";
      const decimals = minorUnits(currency);

      /** Gross and net by period and employee id, summed. */
      const figures = new Map<string, { gross: number; net: number }>();
      for (const s of snapshotRows) {
        const key = `${s.payrollPeriodId}\u0000${s.employeeExternalId}`;
        const held = figures.get(key);
        // Postgres `numeric` arrives as a string; convert at the boundary.
        const gross = Number(s.grossSalary);
        const net = Number(s.netSalary);
        if (held) {
          held.gross += gross;
          held.net += net;
        } else {
          figures.set(key, { gross, net });
        }
      }
      const figureFor = (periodId: string, externalId: string) =>
        figures.get(`${periodId}\u0000${externalId}`) ?? null;

      const parsed = parseRows(ResultRowSchema, resultRows, "comparison result");

      /**
       * Back to the shape `aggregateResults` takes, so the workbook's totals
       * come out of the same function the dashboard's do.
       *
       * A departed employee has no current side and a joiner no previous one,
       * so those are `null` by status rather than by whether a row happened to
       * be found — which is the distinction `aggregateResults` draws between an
       * expected absence and a data gap it has to count.
       */
      /**
       * The identity each register carried, for `detectLifeEvent`.
       *
       * Taken from the **first** snapshot row of that period for the id: hire
       * and termination dates and the name are per employee, not per row, so
       * summing is meaningless here and the first is the answer. (A run cannot
       * hold duplicates anyway — `runComparison` throws before one completes.)
       */
      const identities = new Map<
        string,
        { name: string; hireDate: string | null; terminationDate: string | null }
      >();
      for (const s of snapshotRows) {
        const key = `${s.payrollPeriodId}\u0000${s.employeeExternalId}`;
        if (identities.has(key)) continue;
        identities.set(key, {
          name: s.employeeName,
          hireDate: s.hireDate,
          terminationDate: s.terminationDate,
        });
      }

      const periodWindow = (id: string) => {
        const p = periodRows.find((r) => r.id === id);
        return p ? { start: p.periodStart, end: p.periodEnd } : undefined;
      };
      const currentWindow = periodWindow(run.currentPeriodId);
      const previousWindow = periodWindow(run.previousPeriodId);

      /**
       * One side of the pair, in the shape `detectLifeEvent` reads. `null`
       * when that register had no row for the id — which is what tells a
       * joiner from a leaver.
       */
      const sideFor = (
        periodId: string,
        row: (typeof parsed)[number],
        components: Record<string, number | null>,
      ) => {
        const identity = identities.get(`${periodId}\u0000${row.employeeExternalId}`);
        if (!identity) return null;
        const figures = figureFor(periodId, row.employeeExternalId);
        return {
          externalId: row.employeeExternalId,
          name: identity.name,
          department: row.department,
          grossSalary: figures?.gross ?? 0,
          netSalary: figures?.net ?? 0,
          components,
          hireDate: identity.hireDate,
          terminationDate: identity.terminationDate,
        };
      };

      const results: ComparisonOutput[] = parsed.map((row) => {
        const currentFigures = figureFor(run.currentPeriodId, row.employeeExternalId);
        const previousFigures = figureFor(run.previousPeriodId, row.employeeExternalId);

        // The same function the dashboard calls, so the workbook's Summary
        // cannot report a different life event from the screen it came from.
        const event = detectLifeEvent(
          {
            current: sideFor(run.currentPeriodId, row, row.currentComponents),
            previous: sideFor(run.previousPeriodId, row, row.previousComponents),
          },
          { currentPeriod: currentWindow, previousPeriod: previousWindow },
        );

        return {
          lifeEvent: event.lifeEvent,
          hireDate: event.hireDate,
          terminationDate: event.terminationDate,
          joinedInPeriod: event.joinedInPeriod,
          leftInPeriod: event.leftInPeriod,
          employeeExternalId: row.employeeExternalId,
          employeeName: row.employeeName,
          department: row.department,
          currentComponents: row.currentComponents,
          previousComponents: row.previousComponents,
          componentDeltas: row.componentDeltas,
          currentGross: row.status === "departed" ? null : (currentFigures?.gross ?? null),
          previousGross: row.status === "new" ? null : (previousFigures?.gross ?? null),
          currentNet: row.status === "departed" ? null : (currentFigures?.net ?? null),
          previousNet: row.status === "new" ? null : (previousFigures?.net ?? null),
          grossDelta: Number(row.grossDelta),
          netDelta: Number(row.netDelta),
          status: row.status,
          anomalyFlags: row.anomalyFlags,
        };
      });

      // The three filters on screen, narrowing the same array in the same
      // order as `filteredResults` in `(main)/detailed/page.tsx`.
      const filters = input.filters ?? {};
      const search = filters.search?.trim().toLowerCase();
      const filtered = results.filter((r) => {
        if (
          search &&
          !(
            r.employeeName.toLowerCase().includes(search) ||
            r.employeeExternalId.toLowerCase().includes(search)
          )
        )
          return false;
        if (filters.department && r.department !== filters.department) return false;
        if (filters.status && r.status !== filters.status) return false;
        return true;
      });

      const filterNote =
        [
          search ? `search "${filters.search?.trim()}"` : null,
          filters.department ? `department ${filters.department}` : null,
          filters.status ? `status ${filters.status}` : null,
        ]
          .filter((part): part is string => part !== null)
          .join(", ") || "none";

      const overrides = new Map(
        parseRows(
          z.object({ componentKey: z.string(), category: CategoryEnum }),
          overrideRows,
          "component category",
        ).map((o) => [o.componentKey, o.category as Category]),
      );
      // The company's own mapping first, the shared classifier second — the
      // resolution order `routers/annual.ts` uses, so one component cannot be
      // an employer cost on the dashboard and an earning in the workbook.
      const categoryOf = (key: string): Category => overrides.get(key) ?? classifyComponent(key);

      const meta = {
        companyName: companyRows[0]?.name ?? "Company",
        currency,
        decimals,
        current: {
          label: formatPeriodLabel(current.periodType, current.periodStart, current.periodEnd),
          start: current.periodStart,
          end: current.periodEnd,
        },
        previous: {
          label: formatPeriodLabel(previous.periodType, previous.periodStart, previous.periodEnd),
          start: previous.periodStart,
          end: previous.periodEnd,
        },
        generatedAt: new Date(),
        generatedBy: ctx.currentUser.id,
        filterNote,
        categoryOf,
      };

      // One computation behind both the sheet and its totals, over the rows
      // actually exported — so the tie-out holds under a filter too.
      const summary = aggregateResults(filtered, decimals);

      const safeName = (companyRows[0]?.name ?? "company")
        .replace(/[^a-zA-Z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .toLowerCase();
      const stem = `${safeName || "company"}-comparison-${current.periodEnd}-vs-${previous.periodEnd}`;

      const isCsv = input.format === "csv";
      const base64 = isCsv
        ? Buffer.from(buildComparisonCsv(filtered, meta), "utf8").toString("base64")
        : buildComparisonWorkbook(filtered, summary, meta, {
            columns: input.columns,
            // Review PR 12.3: the judgements already recorded for this pair, so
            // the file does not present 345 settled commission warnings to an
            // auditor as if nobody had looked at them.
            reviews: flagReviews,
          });

      /**
       * The export history, and it is a record of a download rather than a
       * pointer to a stored file — `fileKey` stays null because the bytes went
       * straight to the browser. `exports.list` reads these rows.
       *
       * Written after the file is built, not in the batch above: a row saying
       * `completed` must not exist for an export that threw.
       */
      await ctx.db.insert(exportHistory).values({
        companyId: ctx.companyId,
        comparisonRunId: run.id,
        format: input.format,
        status: "completed",
        requestedById: ctx.currentUser.id,
        completedAt: new Date(),
      });

      return {
        filename: `${stem}.${input.format}`,
        base64,
        mimeType: isCsv
          ? "text/csv;charset=utf-8"
          : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        format: input.format,
        rowCount: filtered.length,
        sheets: isCsv ? ["Employees"] : [...COMPARISON_WORKBOOK_SHEETS],
      };
    }),

  list: memberProcedure
    .input(
      z.object({
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const offset = (input.page - 1) * input.pageSize;

      const [data, total] = await Promise.all([
        ctx.db
          .select()
          .from(comparisonRuns)
          .where(eq(comparisonRuns.companyId, ctx.companyId))
          .orderBy(desc(comparisonRuns.createdAt))
          .limit(input.pageSize)
          .offset(offset),
        ctx.db
          .select({ count: sql<number>`count(*)` })
          .from(comparisonRuns)
          .where(eq(comparisonRuns.companyId, ctx.companyId)),
      ]);

      return { data, total: Number(total[0].count), page: input.page, pageSize: input.pageSize };
    }),

  /**
   * **The comparison the Dashboard opens on** (review PR 12.1).
   *
   * The Dashboard preselected two periods and then waited for a click, so
   * arriving at it showed an empty screen with a Compare button — on a company
   * whose last twelve comparisons are already stored. Worse, the click spends
   * the pipeline and a write for an answer that exists.
   *
   * This is the read that lets the page render on arrival: the newest
   * `completed` run for the company, with the figures the Dashboard draws.
   * It computes nothing and writes nothing, so a **viewer** opening the
   * Dashboard gets the same screen an admin does without creating anything —
   * which is the other half of 12.1.
   *
   * `null` rather than `NOT_FOUND` when a company has no run yet: "nothing
   * compared yet" is a state the page draws, not an error it reports.
   *
   * It returns the two period ids so the page can set its own selectors to
   * match what it is showing. Without them the figures would be one pair's and
   * the dropdowns another's.
   */
  latest: memberProcedure
    .input(
      z
        .object({
          /**
           * Narrow to one pair — what the page asks for once the user has
           * chosen periods, so an existing run is drawn instead of recomputed.
           */
          currentPeriodId: z.string().uuid().optional(),
          previousPeriodId: z.string().uuid().optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const filters = [
        eq(comparisonRuns.companyId, ctx.companyId),
        eq(comparisonRuns.status, "completed"),
      ];
      if (input?.currentPeriodId) {
        filters.push(eq(comparisonRuns.currentPeriodId, input.currentPeriodId));
      }
      if (input?.previousPeriodId) {
        filters.push(eq(comparisonRuns.previousPeriodId, input.previousPeriodId));
      }

      const run = await ctx.db.query.comparisonRuns.findFirst({
        where: and(...filters),
        orderBy: desc(comparisonRuns.createdAt),
      });

      if (!run || !run.resultSummary) return null;

      const company = await ctx.db.query.companies.findFirst({
        where: eq(companies.id, ctx.companyId),
        // `settings` for review PR 13's minimum group size.
        columns: { currencyCode: true, settings: true },
      });

      return {
        comparisonRunId: run.id,
        currentPeriodId: run.currentPeriodId,
        previousPeriodId: run.previousPeriodId,
        // Review PR 7.5: NULL for a row written before migration 0019 —
        // "adjacent" would be a guess, so the UI shows no label at all.
        pairSpan: run.pairSpan,
        // Review PR 13, same rule as `run` and `getById`.
        summary: suppressComparisonDepartments(
          run.resultSummary,
          ctx.currentUser.role,
          minGroupSizeOfSettings(company?.settings),
        ),
        aiNarrative: run.aiNarrative,
        /**
         * What wrote the stored narrative. NULL is "unattributed" — a row from
         * before migration 0012 — and the UI must not label it with a model.
         */
        aiNarrativeSource: run.aiNarrativeSource,
        aiNarrativeModel: run.aiNarrativeModel,
        currency: company?.currencyCode ?? "USD",
        createdAt: run.createdAt,
        canExport: PAY_DETAIL_ROLES.includes(
          ctx.currentUser.role as (typeof PAY_DETAIL_ROLES)[number],
        ),
      };
    }),

  getSummary: memberProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const run = await ctx.db.query.comparisonRuns.findFirst({
        where: and(eq(comparisonRuns.id, input.id), eq(comparisonRuns.companyId, ctx.companyId)),
      });
      if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Comparison run not found" });

      const company = await ctx.db.query.companies.findFirst({
        where: eq(companies.id, run.companyId),
      });

      const currentPeriod = await ctx.db.query.payrollPeriods.findFirst({
        where: eq(payrollPeriods.id, run.currentPeriodId),
      });
      const previousPeriod = await ctx.db.query.payrollPeriods.findFirst({
        where: eq(payrollPeriods.id, run.previousPeriodId),
      });

      return {
        // Review PR 13, same rule as the three above.
        summary: suppressComparisonDepartments(
          run.resultSummary,
          ctx.currentUser.role,
          minGroupSizeOfSettings(company?.settings),
        ),
        aiNarrative: run.aiNarrative,
        companyName: company?.name ?? "",
        currency: company?.currencyCode ?? "USD",
        currentPeriod: currentPeriod
          ? `${currentPeriod.periodStart} - ${currentPeriod.periodEnd}`
          : "",
        previousPeriod: previousPeriod
          ? `${previousPeriod.periodStart} - ${previousPeriod.periodEnd}`
          : "",
      };
    }),
});
