import * as XLSX from "xlsx";
import {
  CATEGORY_LABELS,
  EMPLOYER_COST_CATEGORIES,
  QUANTITY_CATEGORIES,
  roundToMinorUnits,
  type AggregatedSummary,
  type Category,
  type ComparisonOutput,
} from "@saas/payroll-core";

/**
 * The Detailed View's export, built server-side from one comparison run.
 *
 * Modelled on `annual-workbook.ts` (step 42) deliberately: a pure function over
 * the rows and the aggregate the screen itself renders, so "the workbook carries
 * the same figures as the screen" is a property a test can assert rather than
 * something to eyeball. The screen's own numbers come from `aggregateResults`,
 * and so do this file's — one computation, two renderings.
 *
 * It replaces a `setTimeout(1500)` and a `console.log`. A payroll manager signs
 * off a pay run from the variance report they exported, so a button that spins
 * and produces nothing was the worst defect on this screen.
 *
 * **Money is written as a number, never as text.** Every money cell carries the
 * currency's own minor units as its Excel number format, so the figures sum and
 * sort in the spreadsheet. The previous (uncalled) `excel-generator.ts` wrote
 * "Increase: 1234.56 (3.2%)" into a cell and called it a total.
 *
 * **Not every figure is money.** A component the classifier resolves to a
 * quantity — absence days, hours, an FTE — gets the quantity format instead.
 * `formatMoney` over an FTE is the bug `CLAUDE.md` records against the Employee
 * File's change log, where a part-time conversion printed as "USD 1.00 → USD
 * 0.50", and a workbook can make the same mistake in a cell format.
 *
 * ## The one definition worth stating: "Net change"
 *
 * Per employee it is `(current net or 0) − (previous net or 0)`, which is
 * exactly the arithmetic `aggregateResults` performs on each side of its own
 * total: a departed employee contributes its previous net and no current, a
 * joiner the reverse. So the column **sums to the run's
 * `totalPayrollVariance.absolute`**, and that tie-out is the assertion that
 * catches a broken export.
 *
 * A figure absent for any other reason is a data gap, and a gap must never read
 * as zero. The period cell is left **empty** rather than written as 0 — an
 * empty cell says "not supplied" where a 0 would be a claim — and the Summary
 * sheet counts the gaps on its own line, from `incompleteTotals`.
 *
 * ## Deliberately not here
 *
 * The review specifies a **Bridge** sheet (gross-to-net for a comparison) and a
 * per-flag **exposure amount** in sections 9.1 and 9.3, which are a later piece
 * of work that does not exist yet — neither has a definition in this repo to
 * build against, and inventing one would put a number a payroll manager would
 * reconcile against nothing into a file they sign off from. Left out, named
 * here, and named in the pull request.
 */

/** The formats this builder can put on a cell. */
type Fmt = "money" | "percent" | "quantity";

/** A number with the format it should carry. `null` writes an empty cell. */
interface Figure {
  readonly value: number | null;
  readonly fmt: Fmt;
}

type Cell = string | number | null | Figure;

function isFigure(cell: Cell): cell is Figure {
  return typeof cell === "object" && cell !== null && "fmt" in cell;
}

const money = (value: number | null): Figure => ({ value, fmt: "money" });
const percent = (value: number | null): Figure => ({ value, fmt: "percent" });
const quantity = (value: number | null): Figure => ({ value, fmt: "quantity" });

/**
 * Excel number formats.
 *
 * Money follows the currency's minor units, so JPY gets no decimals and KWD
 * three — the same rule `minorUnits()` applies everywhere else. A percentage is
 * stored as the number the screen shows (−3.2, not −0.032) with the sign in the
 * format, because every percentage in `payroll-core` is already ×100.
 */
function numberFormat(fmt: Fmt, decimals: number): string {
  if (fmt === "percent") return '0.0"%"';
  // One to four decimals, ungrouped: hours, days and an FTE are counts.
  if (fmt === "quantity") return "#,##0.0###";
  return decimals > 0 ? `#,##0.${"0".repeat(decimals)}` : "#,##0";
}

function sheet(rows: Cell[][], decimals: number): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(
    rows.map((row) => row.map((cell) => (isFigure(cell) ? cell.value : cell))),
  );
  rows.forEach((row, r) => {
    row.forEach((cell, c) => {
      if (!isFigure(cell) || cell.value === null) return;
      const target = ws[XLSX.utils.encode_cell({ r, c })];
      if (!target) return;
      target.t = "n";
      target.z = numberFormat(cell.fmt, decimals);
    });
  });
  return ws;
}

export interface ComparisonPeriodMeta {
  label: string;
  start: string;
  end: string;
}

export interface ComparisonWorkbookMeta {
  companyName: string;
  currency: string;
  /** The currency's minor units, from `minorUnits()`. */
  decimals: number;
  current: ComparisonPeriodMeta;
  previous: ComparisonPeriodMeta;
  generatedAt: Date;
  generatedBy: string;
  /** The filters the screen had applied, in words, or "none". */
  filterNote: string;
  /**
   * Component key -> category, with the company's own overrides already
   * applied. Passed in rather than imported so the workbook cannot disagree
   * with what the rest of the app calls a component.
   */
  categoryOf: (key: string) => Category;
}

/** The sheets, in order. Exported so the UI and the tests can name them. */
export const COMPARISON_WORKBOOK_SHEETS = ["Summary", "Employees", "Components", "Flags"] as const;

/** The movement that each side of the run's own total is made of. */
function netChangeOf(r: ComparisonOutput): number {
  return (r.currentNet ?? 0) - (r.previousNet ?? 0);
}

function grossChangeOf(r: ComparisonOutput): number {
  return (r.currentGross ?? 0) - (r.previousGross ?? 0);
}

/** Percentage of the previous figure, or null when there is nothing to divide by. */
function pctOf(change: number, previous: number | null): number | null {
  if (previous === null || previous === 0) return null;
  return (change / previous) * 100;
}

/**
 * The employer-side cost carried in a period's components.
 *
 * Employer costs sit outside gross, so they are their own line rather than part
 * of either total. Resolved through `categoryOf`, which is the company's
 * override first and the shared classifier second — the same resolution the
 * annual dashboard uses, so the two cannot label one column differently.
 */
export function employerCostOf(
  components: Record<string, number | null>,
  categoryOf: (key: string) => Category,
): number {
  let total = 0;
  for (const [key, value] of Object.entries(components)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (EMPLOYER_COST_CATEGORIES.includes(categoryOf(key))) total += value;
  }
  return total;
}

function isQuantity(category: Category): boolean {
  return (QUANTITY_CATEGORIES as readonly Category[]).includes(category);
}

/**
 * The Employees sheet: the columns on screen, one row per employee in the run.
 *
 * Exported because the CSV is this sheet and nothing else, so there is one
 * definition of "a row of the export" rather than two that can drift.
 */
export function employeeRows(
  results: readonly ComparisonOutput[],
  meta: ComparisonWorkbookMeta,
): Cell[][] {
  const round = (v: number) => roundToMinorUnits(v, meta.decimals);
  return [
    [
      "Employee ID",
      "Employee",
      "Department",
      "Status",
      "Previous gross",
      "Current gross",
      "Gross change",
      "Gross change %",
      "Previous net",
      "Current net",
      "Net change",
      "Net change %",
      "Flags",
    ],
    ...results.map<Cell[]>((r) => [
      r.employeeExternalId,
      r.employeeName,
      r.department ?? "",
      r.status,
      money(r.previousGross === null ? null : round(r.previousGross)),
      money(r.currentGross === null ? null : round(r.currentGross)),
      money(round(grossChangeOf(r))),
      percent(pctOf(grossChangeOf(r), r.previousGross)),
      money(r.previousNet === null ? null : round(r.previousNet)),
      money(r.currentNet === null ? null : round(r.currentNet)),
      money(round(netChangeOf(r))),
      percent(pctOf(netChangeOf(r), r.previousNet)),
      (r.anomalyFlags ?? []).map((f) => `${f.severity}: ${f.type}`).join("; "),
    ]),
  ];
}

/** One row per employee per component. */
function componentRows(
  results: readonly ComparisonOutput[],
  meta: ComparisonWorkbookMeta,
  columns: readonly string[] | undefined,
): Cell[][] {
  const wanted = columns ? new Set(columns) : null;
  const round = (v: number) => roundToMinorUnits(v, meta.decimals);
  const rows: Cell[][] = [
    [
      "Employee ID",
      "Employee",
      "Department",
      "Component",
      "Category",
      "Previous",
      "Current",
      "Change",
      "Change %",
    ],
  ];

  for (const r of results) {
    for (const d of r.componentDeltas) {
      if (wanted && !wanted.has(d.component)) continue;
      const category = meta.categoryOf(d.component);
      // A quantity is not money, and rounding one to the currency's minor
      // units would be meaningless as well as wrong.
      const figure = isQuantity(category)
        ? quantity
        : (v: number | null) => money(v === null ? null : round(v));
      rows.push([
        r.employeeExternalId,
        r.employeeName,
        r.department ?? "",
        d.component,
        CATEGORY_LABELS[category],
        figure(d.previousValue),
        figure(d.currentValue),
        figure(d.absoluteDiff),
        percent(d.percentageDiff),
      ]);
    }
  }

  return rows;
}

export interface FlagReviewRow {
  employeeExternalId: string;
  flagType: string;
  status: string;
  note: string | null;
}

/**
 * One row per flag, **with whatever anybody has concluded about it** (review
 * PR 12.3).
 *
 * Without the review columns the file was a list of everything the detector
 * ever found, so the US year exported 345 commission warnings a payroll
 * manager had already settled — and whoever received the file had no way to
 * tell which of them anyone had looked at. This is the file that goes to an
 * auditor or into a board pack, which is exactly where "checked, and here is
 * why" belongs.
 *
 * `Review` reads "Open" for a flag with no row: the absence of a review is the
 * same fact as an open one, and an empty cell would read as missing data.
 *
 * The lookup key is `JSON.stringify([id, type])` rather than a joined string,
 * so no separator can appear inside an employee id or a flag type and collide.
 */
function flagRows(
  results: readonly ComparisonOutput[],
  reviews: readonly FlagReviewRow[] = [],
): Cell[][] {
  const rows: Cell[][] = [
    [
      "Employee ID",
      "Employee",
      "Department",
      "Severity",
      "Type",
      "Description",
      "Review",
      "Note",
    ],
  ];

  const byKey = new Map(
    reviews.map((r) => [JSON.stringify([r.employeeExternalId, r.flagType]), r] as const),
  );

  const label = (status: string) =>
    status === "reviewed" ? "Reviewed" : status === "accepted" ? "Accepted" : "Open";

  for (const r of results) {
    for (const f of r.anomalyFlags ?? []) {
      const review = byKey.get(JSON.stringify([r.employeeExternalId, f.type]));
      rows.push([
        r.employeeExternalId,
        r.employeeName,
        r.department ?? "",
        f.severity,
        f.type,
        f.description,
        label(review?.status ?? "open"),
        review?.note ?? "",
      ]);
    }
  }
  return rows;
}

function summaryRows(
  results: readonly ComparisonOutput[],
  summary: AggregatedSummary,
  meta: ComparisonWorkbookMeta,
): Cell[][] {
  const round = (v: number) => roundToMinorUnits(v, meta.decimals);

  const employerCurrent = round(
    results.reduce((a, r) => a + employerCostOf(r.currentComponents, meta.categoryOf), 0),
  );
  const employerPrevious = round(
    results.reduce((a, r) => a + employerCostOf(r.previousComponents, meta.categoryOf), 0),
  );
  const employerChange = round(employerCurrent - employerPrevious);

  // Present in each period, read off the status the classifier assigned.
  const headcountCurrent = results.filter((r) => r.status !== "departed").length;
  const headcountPrevious = results.filter((r) => r.status !== "new").length;

  const severities = { critical: 0, warning: 0, info: 0 };
  for (const a of summary.anomalies) severities[a.severity] += 1;

  return [
    ["Payroll comparison"],
    ["Company", meta.companyName],
    ["Current period", meta.current.label, meta.current.start, meta.current.end],
    ["Previous period", meta.previous.label, meta.previous.start, meta.previous.end],
    ["Currency", meta.currency],
    ["Rows in this export", results.length],
    ["Filters applied", meta.filterNote],
    ["Generated at", meta.generatedAt.toISOString()],
    ["Generated by", meta.generatedBy],
    [],
    ["", "Previous", "Current", "Change", "Change %"],
    [
      "Gross",
      money(summary.totalGross.previous),
      money(summary.totalGross.current),
      money(summary.totalGross.absolute),
      percent(summary.totalGross.percentage),
    ],
    [
      "Net",
      money(summary.totalNet.previous),
      money(summary.totalNet.current),
      money(summary.totalNet.absolute),
      percent(summary.totalNet.percentage),
    ],
    [
      // Outside gross, and not part of either total above.
      "Employer cost",
      money(employerPrevious),
      money(employerCurrent),
      money(employerChange),
      percent(pctOf(employerChange, employerPrevious)),
    ],
    [
      "Headcount",
      headcountPrevious,
      headcountCurrent,
      headcountCurrent - headcountPrevious,
      percent(pctOf(headcountCurrent - headcountPrevious, headcountPrevious)),
    ],
    [],
    ["Joiners", summary.newEmployees],
    ["Leavers", summary.departedEmployees],
    ["Employees increased", summary.employeesAffected.increased],
    ["Employees decreased", summary.employeesAffected.decreased],
    ["Employees unchanged", summary.employeesAffected.unchanged],
    ["Employees in total", summary.employeesAffected.total],
    [],
    // A null figure must never read as zero: these are the rows whose gross or
    // net was absent, so the totals above exclude them.
    ["Employees with no gross figure", summary.incompleteTotals.grossMissing],
    ["Employees with no net figure", summary.incompleteTotals.netMissing],
    [],
    ["Anomaly flags", "Count"],
    ["Critical", severities.critical],
    ["Warning", severities.warning],
    ["Info", severities.info],
    ["All severities", summary.anomalies.length],
  ];
}

export interface ComparisonWorkbookOptions {
  /** Component keys to carry on the Components sheet. All of them when absent. */
  columns?: readonly string[];
  /**
   * **Review PR 12.3: what anybody has concluded about each flag.**
   *
   * From `anomaly_reviews`, for this period pair. Absent means no review state
   * is available and every flag exports as "Open" — which is also what an
   * untouched comparison looks like, correctly.
   */
  reviews?: readonly FlagReviewRow[];
}

/** Builds the workbook. Returns the raw bytes, base64-encoded for transport. */
export function buildComparisonWorkbook(
  results: readonly ComparisonOutput[],
  summary: AggregatedSummary,
  meta: ComparisonWorkbookMeta,
  options: ComparisonWorkbookOptions = {},
): string {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet(summaryRows(results, summary, meta), meta.decimals), "Summary");
  XLSX.utils.book_append_sheet(wb, sheet(employeeRows(results, meta), meta.decimals), "Employees");
  XLSX.utils.book_append_sheet(
    wb,
    sheet(componentRows(results, meta, options.columns), meta.decimals),
    "Components",
  );
  XLSX.utils.book_append_sheet(
    wb,
    sheet(flagRows(results, options.reviews ?? []), meta.decimals),
    "Flags",
  );

  return XLSX.write(wb, { type: "base64", bookType: "xlsx" });
}

/**
 * The byte-order mark Excel needs to read a UTF-8 CSV as UTF-8.
 *
 * Without it Excel on Windows decodes the file in the system codepage, so a
 * name carrying an accent or Arabic script arrives mangled — on a payroll
 * register, in a column a person's pay is filed under.
 *
 * Built from its code point rather than written as the character: U+FEFF is
 * invisible in an editor, and a literal one here is a byte somebody tidies away
 * without ever seeing it. It encodes to EF BB BF when the caller writes the
 * string as UTF-8, which is what `test/detailed-export.test.ts` asserts.
 */
export const CSV_BOM = String.fromCharCode(0xfeff);

function csvValue(cell: Cell, decimals: number): string {
  if (cell === null) return "";
  if (isFigure(cell)) {
    if (cell.value === null) return "";
    // Plain, unformatted and ungrouped, so the consumer parses a number rather
    // than a string with a thousands separator in it.
    if (cell.fmt === "money") return cell.value.toFixed(decimals);
    if (cell.fmt === "percent") return cell.value.toFixed(1);
    return String(cell.value);
  }
  if (typeof cell === "number") return String(cell);
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/**
 * The CSV: the Employees sheet and nothing else, UTF-8 with a BOM.
 *
 * One sheet because a CSV is one table — a four-sheet workbook flattened into
 * one file would need a convention for which rows belong to which sheet, and
 * every consumer would have to know it.
 */
export function buildComparisonCsv(
  results: readonly ComparisonOutput[],
  meta: ComparisonWorkbookMeta,
): string {
  const rows = employeeRows(results, meta);
  return (
    CSV_BOM +
    rows.map((row) => row.map((cell) => csvValue(cell, meta.decimals)).join(",")).join("\r\n")
  );
}
