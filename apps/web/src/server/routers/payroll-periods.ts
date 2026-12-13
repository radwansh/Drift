import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, and, desc, like, sql, isNotNull } from "drizzle-orm";
import {
  annualAuditLog,
  componentCategories,
  payrollPeriods,
  uploadSessions,
} from "@saas/db";
import { ColumnRole } from "@saas/types";
import {
  classifyComponent,
  isTotalColumn,
  minorUnits,
  roundToMinorUnits,
  EARNING_CATEGORIES,
  EMPLOYER_COST_CATEGORIES,
  EMPLOYEE_DEDUCTION_CATEGORIES,
  isUsCompany,
  usStatutoryKeysOf,
  type Category,
} from "@saas/payroll-core";
import {
  editorProcedure,
  memberProcedure,
  router,
  type MemberContext,
  type ProtectedContext,
} from "../trpc";
import { parseRows } from "../parse-rows";
import { explainsSchemaDrift } from "../schema-drift";
import { CategoryEnum } from "../categories";
import { companyJurisdiction } from "../company-jurisdiction";
import { readUsYearToDate } from "../us-statutory";
import { statutoryYearBasisOfSettings } from "../statutory-year";
import { isComponentMapping, validateRows } from "../upload/validate";
import { processUpload } from "../upload/processor";

const PeriodType = z.enum(["monthly", "weekly", "bi_monthly", "bi_weekly"]);
const PeriodStatus = z.enum(["processing", "ready", "error"]);

const IngestMapping = z.object({
  sourceColumn: z.string().min(1),
  mappedComponent: z.string(),
  isEmployeeId: z.boolean(),
  isEmployeeName: z.boolean(),
  isDepartment: z.boolean(),
  isGrossSalary: z.boolean(),
  isNetSalary: z.boolean(),
  /**
   * Step 9: the same two roles a saved mapping carries. Both nullish, so a
   * client built before step 9 still ingests, and the enum rejects a snapshot
   * field the processor does not know — it switches on this value, and a typo
   * would otherwise drop the column silently.
   */
  ...ColumnRole,
  /**
   * Step 11b: the category the admin chose for a column the classifier could
   * not place. Nullish, so a client that has nothing to answer still ingests;
   * the gate refuses an *unanswered* ambiguous column rather than a missing
   * field.
   */
  resolvedCategory: CategoryEnum.nullish(),
});

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date");

/** Step 4: one aggregate row behind the periods list's check badge. */
const ComponentTotalRowSchema = z.object({
  payrollPeriodId: z.string().uuid(),
  componentKey: z.string(),
  total: z.string(),
});

/**
 * Turns an ingest failure into something a person can act on.
 *
 * tRPC sends an uncaught error's message to the client, so a raw driver error
 * surfaced in the upload dialog verbatim — a real upload failed with
 * `relation "period_component_totals" does not exist`, which says nothing to
 * whoever is holding the spreadsheet. Finding U15 made the same point about the
 * annual page's error boundary: the detail belongs in the server log, not on
 * screen.
 */
function describeIngestFailure(cause: unknown): string {
  const code =
    typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  const message = cause instanceof Error ? cause.message : String(cause);

  // 42P01 undefined_table. The deploy is ahead of its database: the code
  // expects a table that the pending migrations have not created yet.
  if (code === "42P01" || /relation "[^"]+" does not exist/i.test(message)) {
    return "This database is missing tables that the application needs. Apply the pending migrations, then import again. Nothing was saved.";
  }

  return "The import could not be completed, and nothing was saved. Please try again.";
}

export const payrollPeriodsRouter = router({
  list: memberProcedure
    .input(
      z.object({
        periodType: PeriodType.optional(),
        status: PeriodStatus.optional(),
        search: z.string().optional(),
        page: z.number().int().positive().default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const filters = [eq(payrollPeriods.companyId, ctx.companyId)];
      if (input.periodType) filters.push(eq(payrollPeriods.periodType, input.periodType));
      if (input.status) filters.push(eq(payrollPeriods.status, input.status));
      if (input.search) filters.push(like(payrollPeriods.sourceFilename, `%${input.search}%`));

      const offset = (input.page - 1) * input.pageSize;

      /**
       * One request, not three. `db.batch` on neon-http sends the array as a
       * single HTTP call, where `Promise.all` sends one each — so adding the
       * company's saved answers here costs **nothing**, and the page and its
       * count stop costing two.
       */
      const [data, total, savedRows] = await ctx.db.batch([
        ctx.db
          .select()
          .from(payrollPeriods)
          .where(and(...filters))
          .orderBy(desc(payrollPeriods.createdAt))
          .limit(input.pageSize)
          .offset(offset),
        ctx.db
          .select({ count: sql<number>`count(*)` })
          .from(payrollPeriods)
          .where(and(...filters)),
        ctx.db
          .select({
            componentKey: componentCategories.componentKey,
            category: componentCategories.category,
          })
          .from(componentCategories)
          .where(eq(componentCategories.companyId, ctx.companyId)),
      ]);
      const categoryOf = savedCategoryResolver(savedRows);

      return {
        data,
        total: Number(total[0].count),
        page: input.page,
        pageSize: input.pageSize,
        // Step 4: the check status per period, so history is visible without
        // re-uploading. Display only — the gate is the wizard.
        checks: await periodChecks(ctx.db, data, categoryOf),
      };
    }),

  /**
   * One period, **scoped to the caller's company**.
   *
   * This read used to match on `eq(payrollPeriods.id, input.id)` and nothing
   * else, on a `protectedProcedure` with no `ctx.companyId` to scope with — so
   * any signed-in member holding another company's period id received that
   * period's row: its gross, its net, its control totals and the name of the
   * file it was uploaded from. The same shape as the `ai.*` leak that
   * CLAUDE.md records, and not a defence that period ids are random UUIDs:
   * ids travel in URLs, logs and screenshots.
   *
   * `NOT_FOUND` rather than `FORBIDDEN`, so the refusal does not confirm that
   * the id exists.
   */
  getById: memberProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const period = await ctx.db.query.payrollPeriods.findFirst({
        where: and(
          eq(payrollPeriods.id, input.id),
          eq(payrollPeriods.companyId, ctx.companyId),
        ),
      });
      if (!period) throw new TRPCError({ code: "NOT_FOUND", message: "Payroll period not found" });
      return period;
    }),

  // `create` was removed (finding 4b). It inserted a period with
  // `status: "ready"` from totals alone — no `employee_snapshots`, no
  // `period_component_totals` — so the period was visible to the annual
  // queries, made its year appear in the year selector, and contributed
  // nothing to any figure. Nothing called it. `ingest` below is the supported
  // path: it writes the rows and the aggregates before marking the period
  // ready, which is the ordering that makes a period never visible without
  // its totals.

  /**
   * Step 11b: the component keys this company has already decided.
   *
   * The wizard needs these on the mapping step, before `checkData` runs, so a
   * column whose question was answered on a previous upload is not asked about
   * again. `annual.listComponentCategories` cannot serve it: that procedure
   * derives a year from the company's periods and returns nothing when there
   * are none, which is precisely the first-upload case this has to work for.
   *
   * One indexed select on the unique key, returning keys and categories only.
   *
   * The category is parsed rather than cast on the way out. `category` is a
   * `varchar(40)` in the schema, so drizzle types it `string`, and review 3.2's
   * question rule in the wizard takes `Record<string, Category>` — a cast there
   * would let a row written by an older build, or by hand, reach the engine as
   * a category it does not have. A row that does not parse is dropped, which
   * leaves the column unanswered and therefore asked about again: the safe
   * direction.
   */
  answeredComponents: memberProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        componentKey: componentCategories.componentKey,
        category: componentCategories.category,
      })
      .from(componentCategories)
      .where(eq(componentCategories.companyId, ctx.companyId));

    const answers: Record<string, Category> = {};
    for (const row of rows) {
      const parsed = CategoryEnum.safeParse(row.category);
      if (parsed.success) answers[row.componentKey] = parsed.data;
    }
    return answers;
  }),

  /**
   * **Review PR 5.8: what to propose as the pay date.**
   *
   * The wizard asks for the QE day — the day the employees were paid, which
   * `docs/AU_PAYROLL_SPEC.md` section 4.2 starts the Payday Super clock on —
   * and an empty date box on a fifth field is a field nobody fills in. So the
   * proposal is the period end plus **this company's own usual lag**, learnt
   * from the most recent period that has a pay date: there is no setting for
   * it, and inventing one would ask the same question in a different place.
   *
   * `lagDays` is null until a first pay date exists, and then the wizard
   * proposes the period end itself and says that it has nothing to learn from.
   * A proposal is not an answer: the field stays editable and may be cleared,
   * because "not known" is a real answer and every period uploaded before this
   * migration has it.
   *
   * One indexed select of one row.
   */
  payDateHint: memberProcedure.query(async ({ ctx }) => {
    const [latest] = await ctx.db
      .select({
        periodEnd: payrollPeriods.periodEnd,
        payDate: payrollPeriods.payDate,
      })
      .from(payrollPeriods)
      .where(
        and(
          eq(payrollPeriods.companyId, ctx.companyId),
          isNotNull(payrollPeriods.payDate),
        ),
      )
      .orderBy(desc(payrollPeriods.periodEnd))
      .limit(1);

    if (!latest?.payDate) return { lagDays: null, from: null };

    // Both are `date` columns, so neon-http hands them back as strings and
    // the difference is taken in UTC — a local-time `Date` puts a calendar
    // date a day out for half the year.
    const end = Date.parse(`${latest.periodEnd}T00:00:00Z`);
    const paid = Date.parse(`${latest.payDate}T00:00:00Z`);
    if (Number.isNaN(end) || Number.isNaN(paid)) return { lagDays: null, from: null };

    const lagDays = Math.round((paid - end) / 86_400_000);
    // A negative lag is a pay date before the period it pays for, which
    // happens (a Christmas run paid early) but is not a usual lag to propose.
    return lagDays >= 0
      ? { lagDays, from: latest.periodEnd }
      : { lagDays: null, from: latest.periodEnd };
  }),

  /**
   * Step 4: the Data check panel's contents, run server-side.
   *
   * The wizard's step 4 is headed "Validation Summary" and reported
   * `errors: 0, warnings: 0` as literals — it counted rows and summed two
   * columns and called that validation. This runs the same `validateRows` the
   * gate runs, so what the admin reads before confirming is what will decide
   * whether the import is allowed.
   *
   * Writes nothing, so it is deliberately not a `query`: tRPC puts a query's
   * input in the URL, and a twenty-thousand-row sheet does not go in a URL.
   */
  checkData: editorProcedure
    .input(
      z.object({
        rows: z.array(z.record(z.string(), z.unknown())).min(1).max(20000),
        mappings: z.array(IngestMapping).min(1),
        currencyCode: z.string().length(3).default("USD"),
        controlTotalGross: z.number().finite().nullish(),
        controlTotalNet: z.number().finite().nullish(),
        /**
         * The period being uploaded, for the Payday Super check: it needs the
         * dates to know the financial year, whether the period is after Payday
         * Super commenced on 1 July 2026, and whether somebody was hired inside
         * it. Optional, because the check is a report and the panel it feeds
         * must not start failing for a caller that does not send them.
         */
        periodStart: z.string().date().nullish(),
        periodEnd: z.string().date().nullish(),
        /**
         * The pay date the admin is about to land, when they have entered or
         * mapped one (review PR 10 item 4).
         *
         * Read only on the `pay_date` statutory basis, where it decides which
         * tax year this register's wages are measured against. Absent, the
         * basis falls back to the period end — which is what the check did for
         * every company before, so omitting it cannot make the check wrong,
         * only less precise at a year boundary.
         */
        payDate: z.string().date().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // The **company's** country and currency, not the period's: section 1.2
      // of `docs/AU_PAYROLL_SPEC.md`. `input.currencyCode` is what the admin
      // chose for this upload, and the two can disagree.
      //
      // Review PR 5.1: this used to select the currency alone, so the check
      // never saw the country onboarding had stored and every basis line read
      // "Clarivo has no country setting yet". Same statement, same cost.
      const jurisdiction = await companyJurisdiction(ctx.db, ctx.companyId);
      const answered = await answeredCategories(ctx.db, ctx.companyId, input.mappings);

      /**
       * **Review PR 5.3: the year-to-date figures the US statutory checks
       * need**, in one query and only when they can be used.
       *
       * Three conditions, each of which makes the query pointless rather than
       * merely wasteful: the caller has to have sent the period's dates (the
       * limits are annual and the year comes from the period end); the company
       * has to read as American (gate 1); and the register has to carry a
       * column a US statutory rule claimed (gate 2, decided inside
       * `readUsYearToDate` off the same key lists it sums). Outside those,
       * `checkData` costs exactly what it did before.
       *
       * **The check itself still runs**, with no prior figures. That is the
       * difference that matters: a register carrying OASDI columns on a
       * company Clarivo does not read as American is the loud half of a
       * wrong-jurisdiction match, and skipping the call to save a query it
       * would not have spent anyway is how that warning goes silent.
       */
      const usKeys = usStatutoryKeysOf(
        input.mappings.filter(isComponentMapping).map((m) => m.mappedComponent),
        answered,
      );
      const usYearToDate =
        input.periodStart && input.periodEnd && isUsCompany(jurisdiction)
          ? await readUsYearToDate(ctx.db, {
              companyId: ctx.companyId,
              currencyCode: input.currencyCode,
              period: {
                start: input.periodStart,
                end: input.periodEnd,
                payDate: input.payDate ?? null,
              },
              keys: usKeys,
              // Review PR 10 item 4: which tax year the limits are measured
              // against. The period end unless this company has said pay date.
              statutoryYearBasis: statutoryYearBasisOfSettings(ctx.companySettings),
            })
          : null;

      const validation = validateRows(input.rows, input.mappings, {
        currencyCode: input.currencyCode,
        controlTotals: {
          gross: input.controlTotalGross,
          net: input.controlTotalNet,
        },
        answeredCategories: answered,
        // Review PR 5.2: the window every date-against-period check needs.
        // Not gated on jurisdiction — being paid after a termination date is
        // not an Australian question, and a US register is where it was found.
        period:
          input.periodStart && input.periodEnd
            ? { start: input.periodStart, end: input.periodEnd }
            : undefined,
        paydaySuper:
          input.periodStart && input.periodEnd
            ? {
                company: jurisdiction ?? { country: null, currencyCode: null },
                period: { start: input.periodStart, end: input.periodEnd },
              }
            : undefined,
        // Review PR 5.3. The dates are the only requirement: the two gates
        // live inside `runUsStatutoryCheck`, and the prior figures are absent
        // exactly where there was no query worth spending.
        usStatutory:
          input.periodStart && input.periodEnd
            ? {
                company: jurisdiction ?? { country: null, currencyCode: null },
                period: { start: input.periodStart, end: input.periodEnd },
                priorYearToDate: usYearToDate?.priorYearToDate,
                uploadedPeriods: usYearToDate?.uploadedPeriods,
              }
            : undefined,
      });

      return {
        valid: validation.valid,
        totalRows: validation.totalRows,
        employeeCount: validation.employeeCount,
        totalGross: validation.totalGross,
        totalNet: validation.totalNet,
        detectedCurrency: validation.detectedCurrency,
        errors: validation.errors,
        warnings: validation.warnings,
        reconciliation: validation.reconciliation,
        controlTotals: validation.controlTotals,
        controlTotalsMissing: validation.controlTotalsMissing,
        openQuestions: validation.openQuestions,
        paydaySuper: validation.paydaySuper,
        // Review PR 5.2: raised before the period lands, never blocking it.
        paidAfterTermination: validation.paidAfterTermination,
        exemptOvertime: validation.exemptOvertime,
        // Review PR 5.3: shown on the panel the way the Payday Super report is,
        // with its own basis line and the note about which year it measured.
        usStatutory: validation.usStatutory,
      };
    }),

  /**
   * Ingests a parsed payroll file: validate, then write the period, the
   * employee snapshots and the per-period aggregates (step 3 of
   * docs/ANNUAL_PAGE_FIX_PLAN.md).
   *
   * `processUpload` and `validateRows` already existed and were called from
   * nowhere — the upload modal faked the whole thing with a `setTimeout` and
   * kept the result in a React context, so no upload ever reached Postgres and
   * the annual dashboard had nothing to read. This is the missing connection.
   *
   * An `editorProcedure`: writing a period is a company-wide write, and
   * `ctx.companyId` comes from the middleware so the rows cannot land on
   * another tenant.
   */
  ingest: editorProcedure
    .input(
      z.object({
        rows: z.array(z.record(z.string(), z.unknown())).min(1).max(20000),
        mappings: z.array(IngestMapping).min(1),
        periodType: PeriodType,
        periodStart: ISO_DATE,
        periodEnd: ISO_DATE,
        currencyCode: z.string().length(3).default("USD"),
        filename: z.string().min(1).max(500),
        uploadSessionId: z.string().uuid().optional(),
        /**
         * **What kind of pay run this is** (review PR 12.7).
         *
         * Optional, and absent means absent: a period uploaded without one is
         * stored with NULL and keeps the pre-0017 de-duplication rule. Only
         * `supplementary` changes anything — it exempts the period from
         * de-duplication so a second run carrying the regular period's dates is
         * summed into the slot instead of replacing it, which is the
         * 129,502.95 of regular US gross that used to disappear.
         */
        runKind: z.enum(["regular", "supplementary", "replacement"]).optional(),
        /**
         * **Review PR 5.8: the QE day** — the day the employees were paid.
         * `docs/AU_PAYROLL_SPEC.md` section 4.2 starts the Payday Super clock
         * on it, and it is neither `periodEnd` nor the day the run was
         * processed.
         *
         * Nullish, and null is stored as null: "not known" is a real answer,
         * it is what every period uploaded before 0015 has, and a default of
         * the period end would put a confident wrong due date on all of them.
         * A mapped pay-date column on the register wins over this, because
         * mapping it is itself a deliberate answer and the register is the
         * evidence.
         */
        payDate: ISO_DATE.nullish(),
        /**
         * Step 4: the totals printed on the export the admin uploaded, for the
         * reconciliation to tick the computed figures against. Optional, because
         * an upload that supplies none is still valid — the check reports "not
         * supplied" rather than treating absence as agreement.
         */
        controlTotalGross: z.number().finite().nullish(),
        controlTotalNet: z.number().finite().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.periodEnd < input.periodStart) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The period end date is before its start date.",
        });
      }
      if (!input.mappings.some((m) => m.isEmployeeId || m.isEmployeeName)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Map a column to the employee ID or employee name before importing.",
        });
      }

      // Re-validated server-side: the browser's own check is a convenience, not
      // a guarantee, and these rows arrive from the client. Step 4's gate lives
      // inside this call, so a register that does not reconcile never becomes a
      // period — the throw is before `processUpload`, and nothing is written.
      /**
       * **Review PR 5.8: the checks run at ingest too, and their result is
       * kept.**
       *
       * Only `checkData` ran the Payday Super check, so the year's findings
       * lived for as long as the admin left the modal open. Here they are
       * computed on the same rows the period is written from — the register,
       * not a re-read of it — and `processUpload` stores them inside its own
       * guarded block, before the period is marked `ready`.
       *
       * Two extra queries at ingest, which is a write of twenty thousand rows
       * and has no round-trip budget to spend. `period` is passed as well so
       * the dates the super check needs are there; everything either option
       * adds is a **warning**, never an error, so nothing about which
       * registers are accepted changes.
       */
      const jurisdiction = await companyJurisdiction(ctx.db, ctx.companyId);
      const answered = await answeredCategories(ctx.db, ctx.companyId, input.mappings);
      const period = { start: input.periodStart, end: input.periodEnd };

      const validation = validateRows(input.rows, input.mappings, {
        currencyCode: input.currencyCode,
        controlTotals: {
          gross: input.controlTotalGross,
          net: input.controlTotalNet,
        },
        answeredCategories: answered,
        period,
        paydaySuper: {
          company: jurisdiction ?? { country: null, currencyCode: null },
          period,
        },
      });
      if (!validation.valid) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${validation.errors.length} problem(s) stopped the import. First: ${validation.errors[0]?.message ?? "unknown"}`,
          cause: { errors: validation.errors },
        });
      }

      try {
        const result = await processUpload({
          db: ctx.db,
          rows: input.rows,
          mappings: input.mappings,
          companyId: ctx.companyId,
          periodType: input.periodType,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          currencyCode: validation.detectedCurrency ?? input.currencyCode,
          runKind: input.runKind,
          filename: input.filename,
          uploadSessionId: input.uploadSessionId,
          controlTotalGross: input.controlTotalGross,
          controlTotalNet: input.controlTotalNet,
          // Review PR 5.8. The column wins over the typed date inside
          // `processUpload`, which is where both are in one place.
          payDate: input.payDate ?? null,
          paydaySuper: validation.paydaySuper,
        });

        // Step 11b: after the period exists, not before. A choice saved for an
        // import that then failed would answer a question about a register
        // nobody accepted.
        await saveResolvedCategories(ctx, input.mappings);

        return {
          ...result,
          warnings: validation.warnings,
          // Step 4: what the gate found, for the wizard's Data check panel.
          // An import that got here reconciled, so this carries the figures
          // rather than the breaches.
          reconciliation: validation.reconciliation,
          controlTotalsMissing: validation.controlTotalsMissing,
          // Review PR 5.8: which pay date was stored and where it came from,
          // so the wizard can say so rather than leaving the admin to find out
          // from the compliance panel a week later.
          payDate: result.payDate,
          payDateSource: result.payDateSource,
          payDateDistinct: result.payDateDistinct,
        };
      } catch (cause) {
        console.error("payrollPeriods.ingest failed:", cause);
        // Marked so the schema-drift guard in `server/trpc.ts` leaves this
        // message alone. `describeIngestFailure` says "Nothing was saved",
        // which only this path knows and which is the only part that matters
        // to whoever just uploaded a register. Without the mark the guard
        // replaces it with a migration count.
        throw explainsSchemaDrift(
          new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: describeIngestFailure(cause),
            cause,
          }),
        );
      }
    }),

  /**
   * Deleting a period cascades to its snapshots and aggregates, so it is a
   * company-wide write and has to be scoped.
   *
   * This matched on id alone (finding 4a), which let any signed-in user delete
   * another tenant's period given its UUID. Harmless only because no UI
   * reached it; step 4 points the periods page at the server, so it is live
   * now and the scope is a precondition rather than a tidy-up.
   */
  delete: editorProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [deleted] = await ctx.db
        .delete(payrollPeriods)
        .where(and(eq(payrollPeriods.id, input.id), eq(payrollPeriods.companyId, ctx.companyId)))
        .returning();
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "Payroll period not found" });
      return deleted;
    }),

  /**
   * Backs the "Clear All" button, which promised to delete every period and
   * its employee data but only ever emptied a React context. Scoped to the
   * caller's own company.
   */
  deleteAll: editorProcedure.mutation(async ({ ctx }) => {
    const deleted = await ctx.db
      .delete(payrollPeriods)
      .where(eq(payrollPeriods.companyId, ctx.companyId))
      .returning({ id: payrollPeriods.id });
    return { deleted: deleted.length };
  }),

  getUploadUrl: memberProcedure
    .input(
      z.object({
        filename: z.string().min(1),
        contentType: z.string().default("application/octet-stream"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const fileKey = `${ctx.companyId}/${Date.now()}-${input.filename}`;

      const [session] = await ctx.db
        .insert(uploadSessions)
        .values({
          companyId: ctx.companyId,
          filename: input.filename,
          fileKey,
          status: "processing",
        })
        .returning();

      return { uploadSessionId: session.id, fileKey };
    }),
});

/** Whether a period's two balancing lines are zero, per period id. */
export interface PeriodCheck {
  /** `null` when the period has no aggregates to judge from. */
  balanced: boolean | null;
  /** Gross minus the mapped earnings. Zero when the earnings add up. */
  earningsBalance: number;
  /** Gross minus net minus the mapped employee deductions. */
  balance: number;
  /**
   * **What the period cost the employer on top of gross** (review PR 12.5) —
   * every category in `EMPLOYER_COST_CATEGORIES`, so a 401(k) match and
   * workers' compensation count and nothing is named by hand.
   *
   * `null` when the period has no aggregates to add up, which is not 0: a
   * period written by an older build before the backfill ran has no employer
   * cost to report, and printing 0 would say the employer paid nothing.
   *
   * It costs no query: `periodChecks` already reads every component total for
   * these periods and already resolves the company's own categories.
   */
  employerCost: number | null;
}

/**
 * Step 4, the display half: the check status of periods already ingested.
 *
 * Every period written from now on had to reconcile to exist, but history
 * predates the gate, so this recomputes the two balancing lines from
 * `period_component_totals` — the same table and the same classifier the annual
 * engine uses, so the periods list and the annual bridge cannot disagree.
 *
 * A period with no rows in that table gets `balanced: null`, not `true`. The
 * annual queries fall back to aggregating `employee_snapshots` live for those,
 * and duplicating that fallback here to render a badge would be a second query
 * path to keep numerically identical for no gain — "not checked" is the honest
 * answer and the one the panel already knows how to show.
 */
/**
 * The company's saved component answers as a resolver.
 *
 * The same `saved ?? classifyComponent` order `annual/summary.ts`,
 * `employee/file.ts`, the comparison and the workbook all use. A row whose
 * category does not parse is dropped rather than trusted, which leaves the
 * column unanswered — the safe direction, and what `answeredComponents` above
 * already does.
 */
function savedCategoryResolver(
  rows: readonly { componentKey: string; category: string }[],
): (componentKey: string) => Category {
  const saved = new Map<string, Category>();
  for (const row of rows) {
    const parsed = CategoryEnum.safeParse(row.category);
    if (parsed.success) saved.set(row.componentKey, parsed.data);
  }
  return (key: string) => saved.get(key) ?? classifyComponent(key);
}

async function periodChecks(
  db: ProtectedContext["db"],
  periods: readonly { id: string; totalGross: string; totalNet: string; currencyCode: string }[],
  /**
   * The company's own answers, else the built-in vocabulary.
   *
   * This badge read `classifyComponent` alone, so it ignored every answer
   * the admin gave in the wizard. On a US register that meant **none** of
   * the 48 periods showed "Reconciled" although every one had passed the
   * upload gate: the gate honours the answers and this did not. The period
   * ending 14 Nov 2026 reported USD 10,694.69 unexplained — Employee
   * Medicare, the 401(k), medical and dental, all of them answered.
   */
  categoryOf: (componentKey: string) => Category,
): Promise<Record<string, PeriodCheck>> {
  const checks: Record<string, PeriodCheck> = {};
  if (periods.length === 0) return checks;

  const ids = periods.map((p) => p.id);
  // Aliased and parsed, never cast: `component_key` read as `componentKey`
  // would be undefined with nothing to catch it (finding C1).
  const res = await db.execute(sql`
    SELECT payroll_period_id AS "payrollPeriodId",
           component_key     AS "componentKey",
           sum(total)::text  AS "total"
    FROM period_component_totals
    WHERE payroll_period_id IN (${sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `,
    )})
    GROUP BY payroll_period_id, component_key
  `);

  const rows = parseRows(ComponentTotalRowSchema, res.rows, "period check");

  const byPeriod = new Map<
    string,
    { earnings: number; deductions: number; employerCost: number }
  >();
  for (const row of rows) {
    const sides = byPeriod.get(row.payrollPeriodId) ?? {
      earnings: 0,
      deductions: 0,
      employerCost: 0,
    };
    const category = categoryOf(row.componentKey);
    if (isTotalColumn(row.componentKey)) {
      // A total column mapped as a component is on neither side.
    } else if ((EARNING_CATEGORIES as readonly string[]).includes(category)) {
      sides.earnings += Number(row.total);
    } else if (category === "uncategorised") {
      // Unplaced money counts toward gross, as it does in the gate and in the
      // annual engine's `other_earnings_balance`.
      sides.earnings += Number(row.total);
    } else if ((EMPLOYEE_DEDUCTION_CATEGORIES as readonly string[]).includes(category)) {
      sides.deductions += Math.abs(Number(row.total));
    } else if ((EMPLOYER_COST_CATEGORIES as readonly string[]).includes(category)) {
      // Review PR 12.5. Every employer category, from the constant — the three
      // places that named `social_security_employer` and `other_employer_cost`
      // by hand each silently dropped the five categories migration 0013 added.
      sides.employerCost += Number(row.total);
    }
    byPeriod.set(row.payrollPeriodId, sides);
  }

  for (const period of periods) {
    const sides = byPeriod.get(period.id);
    const decimals = minorUnits(period.currencyCode);
    if (!sides) {
      checks[period.id] = {
        balanced: null,
        earningsBalance: 0,
        balance: 0,
        employerCost: null,
      };
      continue;
    }
    const gross = Number(period.totalGross);
    const net = Number(period.totalNet);
    const earningsBalance = roundToMinorUnits(gross - sides.earnings, decimals);
    const balance = roundToMinorUnits(gross - net - sides.deductions, decimals);
    checks[period.id] = {
      balanced: earningsBalance === 0 && balance === 0,
      earningsBalance,
      balance,
      employerCost: roundToMinorUnits(sides.employerCost, decimals),
    };
  }

  return checks;
}

/**
 * Step 11b: the categories already decided for this company, plus whatever the
 * admin just chose in the wizard.
 *
 * Reads `component_categories` — the same table the annual engine reads as
 * `savedCategories`, deliberately. The plan names both that table and
 * `company_column_mappings` as places a per-company answer could live, and this
 * is the one that settles the question for the engine: an answer written to the
 * mappings table would leave `ambiguityFor` still firing on the dashboard, which
 * is exactly the after-the-fact question step 11b exists to remove.
 *
 * The request's answers win over the saved ones, so an admin correcting a column
 * on this upload is not told their own choice is already decided otherwise.
 */
async function answeredCategories(
  db: ProtectedContext["db"],
  companyId: string,
  mappings: readonly { mappedComponent: string; resolvedCategory?: Category | null }[],
): Promise<Record<string, Category>> {
  const saved = await db
    .select({
      componentKey: componentCategories.componentKey,
      category: componentCategories.category,
    })
    .from(componentCategories)
    .where(eq(componentCategories.companyId, companyId));

  const answers: Record<string, Category> = {};
  for (const row of saved) answers[row.componentKey] = row.category as Category;
  for (const m of mappings) {
    if (m.resolvedCategory) answers[m.mappedComponent] = m.resolvedCategory;
  }
  return answers;
}

/**
 * Step 11b: persists the answers given in the wizard, so the question is asked
 * once per company per column.
 *
 * Upserts, like `annual.setComponentCategories`, and writes the same audit row:
 * a category chosen at upload is the same decision as one chosen in the
 * category manager, and the log should not be able to tell which screen it came
 * from while missing one of them entirely.
 *
 * Called after the period is written, not before: a choice saved for an import
 * that then failed would answer a question about a register nobody accepted.
 */
async function saveResolvedCategories(
  ctx: MemberContext & { currentUser: { id: string } },
  mappings: readonly { mappedComponent: string; resolvedCategory?: Category | null }[],
): Promise<void> {
  const entries = mappings
    .filter((m) => m.resolvedCategory)
    .map((m) => ({ componentKey: m.mappedComponent, category: m.resolvedCategory as Category }));
  if (entries.length === 0) return;

  const existing = await ctx.db
    .select()
    .from(componentCategories)
    .where(eq(componentCategories.companyId, ctx.companyId));
  const before = new Map(existing.map((e) => [e.componentKey, e.category]));

  const now = new Date();
  await ctx.db
    .insert(componentCategories)
    .values(
      entries.map((e) => ({
        companyId: ctx.companyId,
        componentKey: e.componentKey,
        category: e.category,
        updatedBy: ctx.currentUser.id,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [componentCategories.companyId, componentCategories.componentKey],
      set: {
        category: sql`excluded.category`,
        updatedBy: sql`excluded.updated_by`,
        updatedAt: now,
      },
    });

  const changed = entries.filter((e) => before.get(e.componentKey) !== e.category);
  if (changed.length === 0) return;

  await ctx.db.insert(annualAuditLog).values(
    changed.map((e) => ({
      companyId: ctx.companyId,
      userId: ctx.currentUser.id,
      entity: "component_category",
      entityKey: e.componentKey,
      oldValue: { category: before.get(e.componentKey) ?? null },
      // `source` so the log can tell an answer given at upload from one given
      // in the category manager; the existing writer omits it, which reads as
      // the manager.
      newValue: { category: e.category, source: "upload_wizard" },
    })),
  );
}
