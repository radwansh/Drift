/**
 * **Several files in one go** (review PR 12.4 item 4).
 *
 * The US history is 48 files and the wizard took one at a time, with its five
 * steps repeated for each: pick the file, type two dates, map twenty columns,
 * check, import. The headers are identical across all 48, so nineteen of those
 * twenty mappings were the same answer typed again.
 *
 * This module is the part that can be decided without a server: which period
 * each file covers, what order they land in, and where the gaps between them
 * are. It is pure and separately tested, because the thing it must not get
 * wrong — two files silently assigned the same period — is invisible in a
 * screenshot and permanent in the database.
 *
 * **It does not check or import anything.** Each file is still checked by
 * `payrollPeriods.checkData` and landed by `payrollPeriods.ingest`, one at a
 * time, with the same gate, the same reconciliation and the same refusals as a
 * single upload. A batch is N ordinary uploads sharing one mapping, not a
 * second import path — which is why nothing on the server changed for this.
 */

import type { PeriodType } from "@saas/types";
import { datesFromFilename, suggestNextPeriod, type SuggestedPeriod } from "./suggest-period";
import { findPeriodGaps, type PeriodGap } from "@/lib/period-gaps";

export interface BatchFileInput {
  /** The file's name, which is where a period is read from when it carries one. */
  name: string;
  /** Its parsed rows, header row first — the shape `rowsFromData` consumes. */
  data: string[][];
}

export interface UploadedPeriodRef {
  periodType: string;
  periodStart: string;
  periodEnd: string;
}

/** Where a file's period came from. Shown per row, because a guess must say so. */
export type PeriodBasis = "filename" | "sequence" | "unknown";

export interface BatchEntry {
  /** Stable across sorts and re-checks, so a row's result cannot land on another row. */
  id: string;
  name: string;
  data: string[][];
  rowCount: number;
  periodType: PeriodType;
  periodStart: string;
  periodEnd: string;
  basis: PeriodBasis;
  /** In words, for the row's hint: "from the file name", "after 11 Oct 2026". */
  basisLabel: string;
}

export interface BatchPlan {
  entries: BatchEntry[];
  /**
   * Slots between the files in this batch with no file for them, by the same
   * function the periods list uses. The 2026 US year has one: 9–22 Aug.
   */
  gaps: PeriodGap[];
  /**
   * Files whose header row differs from the first file's. They are **excluded**
   * from `entries`, because one mapping cannot be right for two different
   * header rows and a mapping applied to the wrong columns imports plausible
   * nonsense rather than failing.
   */
  mismatched: { name: string; detail: string }[];
}

/**
 * The header row, normalised the way a human would compare two of them: case
 * and surrounding space ignored, because a file exported twice can differ by
 * those and mean the same thing. Order is **not** ignored: the mapping is
 * positional at the point it reaches `rowsFromData`, so two files with the same
 * columns in a different order are a genuine mismatch.
 */
function headerKey(data: string[][]): string {
  const header = data[0] ?? [];
  return header.map((h) => h.trim().toLowerCase()).join("\u0000");
}

function headerList(data: string[][]): string {
  return (data[0] ?? []).map((h) => h.trim()).join(", ");
}

/** Day difference, UTC, because these are dates with no time and no zone. */
function daysBetween(from: string, to: string): number {
  const a = Date.UTC(
    Number(from.slice(0, 4)),
    Number(from.slice(5, 7)) - 1,
    Number(from.slice(8, 10)),
  );
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((b - a) / 86_400_000);
}

function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Plan a batch: one entry per file, in period order.
 *
 * **A file's own name wins over the sequence.** A name carrying dates is the
 * payroll system's own answer about what the file is; the sequence is this
 * app's guess about what should come next. Dropping twenty-two files of a year
 * in whatever order the file picker returned them, the names are the only thing
 * that can put them right — and `suggestNextPeriod` alone would number them in
 * picker order, which is alphabetical and therefore wrong for any month-named
 * set (April before January).
 *
 * Files with no dates in their names are numbered **after** the named ones, by
 * stepping on from the latest period known: a run of the company's own history
 * plus whatever the named files established. That is the only safe order,
 * because a guessed period placed before a known one would have to be revised
 * when the known one arrives.
 */
export function planBatch(
  files: readonly BatchFileInput[],
  options: {
    uploadedPeriods: readonly UploadedPeriodRef[];
    payFrequency?: string | null;
  },
): BatchPlan {
  const [first, ...rest] = files;
  if (!first) return { entries: [], gaps: [], mismatched: [] };

  const expected = headerKey(first.data);
  const mismatched: BatchPlan["mismatched"] = [];
  const accepted: BatchFileInput[] = [first];

  for (const file of rest) {
    if (headerKey(file.data) === expected) {
      accepted.push(file);
      continue;
    }
    mismatched.push({
      name: file.name,
      detail: `Columns differ from ${first.name}: ${headerList(file.data)}`,
    });
  }

  /**
   * Named first, so the sequence steps on from everything already established
   * rather than guessing into a slot a named file is about to claim.
   */
  const named: BatchEntry[] = [];
  const unnamed: BatchFileInput[] = [];

  for (const file of accepted) {
    const fromName = datesFromFilename(file.name);
    if (!fromName) {
      unnamed.push(file);
      continue;
    }
    named.push({
      id: entryId(file),
      name: file.name,
      data: file.data,
      rowCount: Math.max(0, file.data.length - 1),
      periodType: fromName.periodType ?? inferCadence(fromName.periodStart, fromName.periodEnd),
      periodStart: fromName.periodStart,
      periodEnd: fromName.periodEnd,
      basis: "filename",
      basisLabel: "From the file name",
    });
  }

  named.sort((a, b) => a.periodStart.localeCompare(b.periodStart));

  /**
   * The running history the sequence steps on from: the company's own periods
   * plus the named files of this batch. Without the latter, twenty unnamed
   * files would all be proposed the same period — the one after the company's
   * last upload — and twenty rows would read identically with nothing saying
   * they collide.
   */
  const history: UploadedPeriodRef[] = [...options.uploadedPeriods, ...named];
  const sequenced: BatchEntry[] = [];

  for (const file of unnamed) {
    const next: SuggestedPeriod | null = suggestNextPeriod(history, options.payFrequency);
    if (!next) {
      // No history and no declared frequency: there is nothing to step on from,
      // so the row says so and the admin types the dates. A made-up period on
      // a row the admin may not read is worse than an empty one they must.
      sequenced.push({
        id: entryId(file),
        name: file.name,
        data: file.data,
        rowCount: Math.max(0, file.data.length - 1),
        periodType: "monthly",
        periodStart: "",
        periodEnd: "",
        basis: "unknown",
        basisLabel: "No dates in the name and nothing to count from — enter them",
      });
      continue;
    }
    sequenced.push({
      id: entryId(file),
      name: file.name,
      data: file.data,
      rowCount: Math.max(0, file.data.length - 1),
      periodType: next.periodType,
      periodStart: next.periodStart,
      periodEnd: next.periodEnd,
      basis: "sequence",
      basisLabel: next.basis,
    });
    history.push(next);
  }

  const entries = [...named, ...sequenced].sort((a, b) => {
    // A row with no period sorts last: it has nothing to sort by, and putting
    // it among the dated rows would read as a position it does not have.
    if (!a.periodStart) return 1;
    if (!b.periodStart) return -1;
    return a.periodStart.localeCompare(b.periodStart);
  });

  return { entries, gaps: gapsOf(entries), mismatched };
}

/**
 * The slots between these files with no file for them, from the same
 * `findPeriodGaps` the periods list uses — so the batch table and the list
 * cannot disagree about whether 9–22 Aug 2026 was uploaded.
 *
 * Only same-cadence runs are measured. A batch mixing cadences has no single
 * slot calendar to count on, and "no gaps" would be a claim rather than a
 * measurement.
 *
 * **The calendar-year default, deliberately**, exactly as the periods list uses
 * it: slots are generated for every calendar year the files touch and then
 * clipped to their span, so the fiscal start shifts which year a slot is filed
 * under rather than whether it exists. A July-start company gets the same
 * answer — `test/period-gaps.test.ts` asserts that both ways — so this does not
 * need the company's fiscal setting, and `settings.getCompany` does not have to
 * grow a field to supply one.
 */
function gapsOf(entries: readonly BatchEntry[]): PeriodGap[] {
  const dated = entries.filter((e) => e.periodStart && e.periodEnd);
  if (dated.length < 2) return [];
  const cadence = dated[0]!.periodType;
  if (dated.some((e) => e.periodType !== cadence)) return [];
  return findPeriodGaps(dated);
}

/** Stable per file, so a check result cannot be attributed to another row. */
function entryId(file: BatchFileInput): string {
  return `${file.name}:${file.data.length}`;
}

/**
 * A cadence from the span, for a file name that gave dates but no cadence word
 * (`payroll_2026-10-18_to_2026-10-31.csv`). The span is the evidence; the
 * company's declared frequency is not, because this file's own dates are more
 * specific than a setting that describes the usual case.
 */
function inferCadence(start: string, end: string): PeriodType {
  const span = daysBetween(start, end) + 1;
  if (span <= 10) return "weekly";
  if (span <= 20) return "bi_weekly";
  if (span <= 24) return "bi_monthly";
  return "monthly";
}

/** One row's state through check and import. */
export type BatchRowStatus =
  | "pending"
  | "checking"
  | "ready"
  | "blocked"
  | "importing"
  | "imported"
  | "failed"
  | "skipped";

export interface BatchRowResult {
  status: BatchRowStatus;
  employeeCount?: number;
  /**
   * As the check and the import return them: a number, already converted at
   * the server boundary. Rendered through `formatMoney`, never `toFixed` —
   * which drops the fils on KWD and invents two decimals on JPY.
   */
  totalGross?: number;
  totalNet?: number;
  /** The check's own words, or the import's error. Never invented here. */
  message?: string;
  blocking?: string[];
}

/**
 * Which rows may be imported: checked, not blocked, and carrying both dates.
 *
 * **A blocked file does not block the others** (review PR 12.4). April of the
 * Australian year fails its check by design — a negative net — and the other
 * eleven months must still land. So this is a filter and never an assertion:
 * the batch imports what passes and reports the rest, which is also what makes
 * a partial batch resumable rather than a thing to start again.
 */
export function importableEntries(
  entries: readonly BatchEntry[],
  results: Readonly<Record<string, BatchRowResult>>,
): BatchEntry[] {
  return entries.filter((e) => {
    if (!e.periodStart || !e.periodEnd) return false;
    return results[e.id]?.status === "ready";
  });
}

/** A one-line summary for the footer, so the button says what it will do. */
export function describeBatch(
  entries: readonly BatchEntry[],
  results: Readonly<Record<string, BatchRowResult>>,
): { ready: number; blocked: number; imported: number; failed: number } {
  let ready = 0;
  let blocked = 0;
  let imported = 0;
  let failed = 0;
  for (const e of entries) {
    const status = results[e.id]?.status ?? "pending";
    if (status === "ready") ready += 1;
    else if (status === "blocked") blocked += 1;
    else if (status === "imported") imported += 1;
    else if (status === "failed") failed += 1;
  }
  return { ready, blocked, imported, failed };
}

export function formatPeriodRange(entry: BatchEntry): string {
  if (!entry.periodStart || !entry.periodEnd) return "—";
  return `${formatDay(entry.periodStart)} – ${formatDay(entry.periodEnd)}`;
}
