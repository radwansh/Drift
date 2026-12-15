import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { anomalyReviews, payrollPeriods } from "@saas/db";
import { editorProcedure, memberProcedure, router, type MemberContext } from "../trpc";

/**
 * **Review status for anomalies** (review PR 12.3).
 *
 * The anomaly panel listed what the detector found and gave nobody a way to say
 * "checked — this is the commission cycle". So whoever opened the US year faced
 * the same warnings every time, and a flag nobody had looked at was
 * indistinguishable from one somebody had settled months ago.
 *
 * **Nothing here is keyed on a comparison run**, and that is the design rather
 * than an accident. `comparisons.run` recomputes a pair whenever a period is
 * re-ingested, so a note keyed on the run would vanish at exactly the moment it
 * matters — the second look at a corrected register. The key is what the flag is
 * about: company, period pair, employee, flag type.
 */

const STATUS = z.enum(["open", "reviewed", "accepted"]);

const PairInput = z.object({
  currentPeriodId: z.string().uuid(),
  previousPeriodId: z.string().uuid(),
});

/**
 * Both periods must belong to the caller's company.
 *
 * Period ids are random UUIDs and that is not a defence — CLAUDE.md records two
 * leaks of exactly this shape (`ai.*` and `payrollPeriods.getById`) where an id
 * alone was the whole of the check. One query for the pair, so the scope check
 * costs one round trip rather than two.
 */
async function assertPairInCompany(
  ctx: MemberContext,
  currentPeriodId: string,
  previousPeriodId: string,
) {
  const rows = await ctx.db
    .select({ id: payrollPeriods.id })
    .from(payrollPeriods)
    .where(
      and(
        eq(payrollPeriods.companyId, ctx.companyId),
        inArray(payrollPeriods.id, [currentPeriodId, previousPeriodId]),
      ),
    );

  // Two distinct ids, both found. A pair of the same id would return one row,
  // and comparing a period with itself is not a comparison.
  const found = new Set(rows.map((r) => r.id));
  if (!found.has(currentPeriodId) || !found.has(previousPeriodId)) {
    // NOT_FOUND rather than FORBIDDEN, so a refusal does not confirm the id
    // exists somewhere else.
    throw new TRPCError({ code: "NOT_FOUND", message: "One or both periods not found" });
  }
}

export const anomalyReviewsRouter = router({
  /**
   * Every review for one period pair.
   *
   * A `memberProcedure`, because a viewer sees the anomaly panel already —
   * CLAUDE.md records viewers' access to employee-level comparison data as a
   * product decision — and hiding *which flags have been dealt with* from the
   * people reading the flags would make the panel worse rather than safer.
   */
  listForPair: memberProcedure.input(PairInput).query(async ({ ctx, input }) => {
    await assertPairInCompany(ctx, input.currentPeriodId, input.previousPeriodId);

    const rows = await ctx.db
      .select()
      .from(anomalyReviews)
      .where(
        and(
          eq(anomalyReviews.companyId, ctx.companyId),
          eq(anomalyReviews.currentPeriodId, input.currentPeriodId),
          eq(anomalyReviews.previousPeriodId, input.previousPeriodId),
        ),
      );

    return rows;
  }),

  /**
   * Record a judgement on one flag.
   *
   * An `editorProcedure`: saying an anomaly is settled is a company-wide
   * statement about the payroll, and the next person to open the panel sees it
   * as established. A viewer reads the notes and does not write them.
   *
   * An upsert on the natural key, so pressing the same button twice is the same
   * answer rather than a constraint violation — and so re-reviewing a flag
   * updates the note instead of leaving two rows and no rule about which wins.
   */
  set: editorProcedure
    .input(
      PairInput.extend({
        employeeExternalId: z.string().min(1).max(100),
        flagType: z.string().min(1).max(100),
        status: STATUS,
        /** Trimmed to null, so an empty box is "no note" and not `""`. */
        note: z.string().max(2000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertPairInCompany(ctx, input.currentPeriodId, input.previousPeriodId);

      const note = input.note?.trim() ? input.note.trim() : null;
      /**
       * `reviewed_at` and `reviewed_by_id` record who closed it and when, and
       * are cleared when a flag is reopened — a reopened flag with a signature
       * on it reads as settled to the next person.
       */
      const closing = input.status !== "open";

      const [row] = await ctx.db
        .insert(anomalyReviews)
        .values({
          companyId: ctx.companyId,
          currentPeriodId: input.currentPeriodId,
          previousPeriodId: input.previousPeriodId,
          employeeExternalId: input.employeeExternalId,
          flagType: input.flagType,
          status: input.status,
          note,
          reviewedById: closing ? ctx.currentUser.id : null,
          reviewedAt: closing ? new Date() : null,
        })
        .onConflictDoUpdate({
          target: [
            anomalyReviews.companyId,
            anomalyReviews.currentPeriodId,
            anomalyReviews.previousPeriodId,
            anomalyReviews.employeeExternalId,
            anomalyReviews.flagType,
          ],
          set: {
            status: input.status,
            note,
            reviewedById: closing ? ctx.currentUser.id : null,
            reviewedAt: closing ? new Date() : null,
            updatedAt: new Date(),
          },
        })
        .returning();

      return row;
    }),
});
