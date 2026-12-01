import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { eq, and, desc, sql } from "drizzle-orm";
import { exportHistory } from "@saas/db";
import { memberProcedure, router } from "../trpc";

/**
 * The export history: **two readers, and no writer here.**
 *
 * `requestExport` used to be the writer and it was a stub — it inserted a row
 * with status `pending` and returned it, and nothing in the repo ever processed
 * one. There was no worker, no queue and no renderer; `server/export/excel-generator.ts`
 * was the only thing that could have produced a file and nothing called it. So
 * a caller got an id for an export that would never exist.
 *
 * The real export is `comparisons.exportWorkbook`: it builds the file in the
 * request, hands the bytes to the browser, and writes the one `export_history`
 * row — `completed`, with `fileKey` null, because nothing is stored. These two
 * procedures read those rows. A queue would be a reasonable thing to build the
 * day an export outgrows a request; it is not a reasonable thing to leave
 * half-built beside a working one, which is how this screen ended up with an
 * Export button that spun for 1.5 seconds and downloaded nothing.
 *
 * `memberProcedure` throughout: it resolves the caller's user row once and puts
 * `companyId` on the context, which replaces the manual `users` lookup each
 * procedure used to repeat and is what CLAUDE.md asks new code to prefer.
 *
 * The tenancy hole this router was written to close is still closed and still
 * matters: `getStatus` matched on the export id alone, so any signed-in user of
 * any company could read any export record — including its `fileKey`. It
 * answers NOT_FOUND rather than FORBIDDEN, so the error does not confirm that
 * the id exists. `requestExport`'s own hole — it stamped the caller's company
 * onto a row without checking the comparison run belonged to it — is now
 * `comparisons.exportWorkbook`'s to hold, and `test/tenant-scoping.test.ts`
 * follows it there.
 */
export const exportsRouter = router({
  getStatus: memberProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const record = await ctx.db.query.exportHistory.findFirst({
        where: and(
          eq(exportHistory.id, input.id),
          eq(exportHistory.companyId, ctx.companyId),
        ),
      });
      if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "Export not found" });
      return record;
    }),

  list: memberProcedure
    .input(z.object({
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(20),
    }))
    .query(async ({ ctx, input }) => {
      const offset = (input.page - 1) * input.pageSize;

      const [data, total] = await Promise.all([
        ctx.db.select().from(exportHistory)
          .where(eq(exportHistory.companyId, ctx.companyId))
          .orderBy(desc(exportHistory.createdAt))
          .limit(input.pageSize)
          .offset(offset),
        ctx.db.select({ count: sql<number>`count(*)` }).from(exportHistory)
          .where(eq(exportHistory.companyId, ctx.companyId)),
      ]);

      return { data, total: Number(total[0].count), page: input.page, pageSize: input.pageSize };
    }),
});
