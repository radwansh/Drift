"use client";

import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import {
  planBatch,
  importableEntries,
  describeBatch,
  formatPeriodRange,
  type BatchPlan,
  type BatchFileInput,
  type BatchRowResult,
  type BatchRowStatus,
} from "./upload-batch";
import type { EmployeeRecord } from "@saas/payroll-core";
import * as XLSX from "xlsx";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Badge,
  Button,
  DriftStrip,
  Icon,
  Notice,
  TextField,
  type IconName,
} from "@/components/cv";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { MappingRow } from "./mapping-row";
import { ArrowLeft, FileSpreadsheet, RefreshCw } from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import { formatPeriodLabel } from "@/lib/date";
import { datesFromFilename, suggestNextPeriod } from "./suggest-period";
import type { PeriodType } from "@saas/types";
import {
  isAustralianCompany,
  suggestColumnRole,
  suggestIdentityRole,
  type Category,
  type PeriodField,
  type SnapshotField,
} from "@saas/payroll-core";
import { uploadQuestions, type UploadQuestion } from "./upload-questions";
import { PERIOD_TYPE_HINTS, PERIOD_TYPE_LABELS } from "@/lib/constants";

/**
 * The upload wizard, on Ink & Signal (canvas boards "Upload payroll file",
 * steps 1 to 5).
 *
 * **Nothing about the upload path moved.** Every step's validation, the upload
 * itself — the `checkData` and `ingest` mutations — the suggestion pass and the
 * reconciliation gate are the code that was here before, line for line. The
 * gate is server-side (`validateRows` treats a repeated employee id as an
 * error and `payrollPeriods.ingest` throws before `processUpload` runs), and
 * step 4 exists to show what that gate will decide: its blocking panel still
 * says, in those words, that nothing is saved until the register is corrected
 * and re-uploaded. That sentence is the only part that matters to somebody
 * holding a spreadsheet, so it is the one sentence a restyle must not
 * paraphrase.
 *
 * What changed is the frame: one 600px dialog at every step (it used to jump to
 * 896px at step 3), a header with five progress ticks, and a footer that says
 * why Next is disabled instead of leaving the admin to find the disabled
 * button. The `Validation Summary` tiles that printed `$12K` are a definition
 * list through `formatCurrency`, so the figures read `USD 12,480.00` like every
 * other amount in the product — a dollar sign on a EUR register was a
 * mislabelled figure, not a shorthand.
 */

interface ColumnMappingState {
  sourceColumn: string;
  mappedComponent: string;
  isEmployeeId: boolean;
  isEmployeeName: boolean;
  isDepartment: boolean;
  isGrossSalary: boolean;
  isNetSalary: boolean;
  /** Step 9: what the column records when it is not a pay component. */
  snapshotField: SnapshotField | null;
  dimensionName: string | null;
  /** Review PR 5.8: the column holds the period's pay date. */
  periodField: PeriodField | null;
  /** Step 11b: the category chosen for a column the classifier cannot place. */
  resolvedCategory: Category | null;
}

const STEP_COUNT = 5;

const STEP_TITLES: Record<number, string> = {
  1: "Choose a file",
  2: "Period details",
  3: "Column mapping",
  4: "Data check",
  5: "Processing",
};

/**
 * One line of the Data check panel.
 *
 * `muted` is for a check that was not run rather than one that passed — an
 * unsupplied control total is neither a tick nor a cross, and showing it as a
 * tick is exactly the claim this panel must not make. The word beside the icon
 * is not decoration: a status colour never stands on its own in this system,
 * and "passed" is the part a screen reader and a printed board both need.
 */
function CheckLine({
  passed,
  label,
  detail,
  muted = false,
}: {
  passed: boolean;
  label: string;
  detail?: string;
  muted?: boolean;
}) {
  const state: { icon: IconName; tone: string; word: string } = muted
    ? { icon: "info", tone: "text-cv-ink-subtle", word: "Not checked" }
    : passed
      ? { icon: "check-circle", tone: "text-cv-success-ink", word: "Passed" }
      : { icon: "x-circle", tone: "text-cv-danger-ink", word: "Failed" };

  return (
    <li className="flex items-start gap-2 px-3 py-2">
      <Icon name={state.icon} size={16} className={cn("mt-0.5 shrink-0", state.tone)} />
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] leading-[18px] text-cv-ink">{label}</span>
        {detail && (
          <span className="mt-0.5 block font-cv-mono text-xs leading-4 text-cv-ink-subtle">
            {detail}
          </span>
        )}
      </span>
      <span className={cn("shrink-0 text-[13px] font-medium leading-[18px]", state.tone)}>
        {state.word}
      </span>
    </li>
  );
}

/**
 * Step 4: a control total the admin typed, or null when the box is empty.
 *
 * Empty is 'not supplied', which the check reports rather than treating as
 * agreement. A box with something unparseable in it is also null rather than
 * 0 — 0 would be a stated total that disagrees with every real register.
 */
function parseControlTotal(text: string): number | null {
  const trimmed = text.trim().replace(/[,s]/g, "");
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/**
 * Review PR 5.8: a calendar date plus n days, in UTC.
 *
 * UTC because these are dates with no time and no zone: stepping one through
 * a local-time `Date` puts it a day out for half the year, and a pay date a
 * day out is a due date a day out.
 */
function addDays(date: string, days: number): string {
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed)) return date;
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10);
}

/** Review PR 5.8: where the proposed pay date came from, in one line. */
function payDateHintText(
  hint: { lagDays: number | null; from: string | null } | null,
  proposed: string | null,
): string {
  const what =
    "The day employees were paid, which starts the superannuation clock. Leave it blank if you do not know it.";
  if (proposed === null) return what;
  if (hint?.lagDays === null || hint === null) {
    return `${what} Proposed as the period end; no earlier upload has a pay date to learn your usual gap from.`;
  }
  const days = hint.lagDays;
  const gap =
    days === 0
      ? "your last upload was paid on its period end"
      : `your last upload was paid ${days} ${days === 1 ? "day" : "days"} after its period end`;
  return `${what} Proposed from ${gap}.`;
}

/**
 * Step 9: a column recorded as a date, an FTE or a dimension is not pay —
 * and review PR 5.8's pay date is not pay either.
 */
function hasRecordRole(m: ColumnMappingState): boolean {
  return m.snapshotField !== null || m.dimensionName !== null || m.periodField !== null;
}

/**
 * Step 9: what to tell the admin about a column the reader refused.
 *
 * Each says what to change in the file, not what the code decided — "mixed
 * formats" is actionable and "ambiguous_date_order" is not.
 */
const COLUMN_ISSUE_MESSAGES: Record<string, string> = {
  ambiguous_date_order:
    "every date reads both ways, so none was imported. Use YYYY-MM-DD, or include one date past the 12th.",
  inconsistent_date_order:
    "the column mixes day-first and month-first dates, so none was imported. Use YYYY-MM-DD.",
  unreadable_values: "some values could not be read and were left out.",
  fte_looks_like_percent:
    "the values look like percentages, so none was imported. Use 0.5 for a half-timer, or add a % sign.",
  fte_out_of_range: "some values were not positive and were left out.",
};

interface UploadModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * **The period this was opened for** (review PR 12.5).
   *
   * A gap row on the periods list knows exactly which slot is missing, so the
   * wizard opens on those dates rather than on a guess. Applied when the modal
   * opens and not afterwards, so it seeds the form without fighting whoever is
   * typing in it.
   */
  defaults?: { periodType?: string; periodStart?: string; periodEnd?: string } | null;
}

const PERIOD_TYPE_OPTIONS = Object.entries(PERIOD_TYPE_LABELS).map(([value, label]) => ({
  value,
  label,
}));

const MONTH_OPTIONS = [
  { value: "01", label: "January" },
  { value: "02", label: "February" },
  { value: "03", label: "March" },
  { value: "04", label: "April" },
  { value: "05", label: "May" },
  { value: "06", label: "June" },
  { value: "07", label: "July" },
  { value: "08", label: "August" },
  { value: "09", label: "September" },
  { value: "10", label: "October" },
  { value: "11", label: "November" },
  { value: "12", label: "December" },
];

const currentYear = new Date().getFullYear();
const YEAR_OPTIONS = Array.from({ length: 5 }, (_, i) => {
  const y = currentYear - 2 + i;
  return { value: String(y), label: String(y) };
});

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        result.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * The sheet as objects keyed by trimmed header, which is the shape the server's
 * `validateRows`/`processUpload` expect and matches `mapping.sourceColumn`.
 */
function rowsFromData(data: string[][]): Record<string, unknown>[] {
  const headers = data[0];
  if (!headers) return [];
  return data.slice(1).map((row) => {
    const obj: Record<string, unknown> = {};
    headers.forEach((header, i) => {
      obj[header.trim()] = row[i] ?? "";
    });
    return obj;
  });
}

function parseEmployeesFromData(
  data: string[][],
  mappings: ColumnMappingState[],
): EmployeeRecord[] {
  if (data.length < 2) return [];
  const headers = data[0];
  const rows = data.slice(1);

  const colIndex: Record<string, number> = {};
  mappings.forEach((m) => {
    const idx = headers.indexOf(m.sourceColumn);
    if (idx >= 0) colIndex[m.sourceColumn] = idx;
  });

  const employeeIdCol = mappings.find((m) => m.isEmployeeId)?.sourceColumn;
  const employeeNameCol = mappings.find((m) => m.isEmployeeName)?.sourceColumn;
  const departmentCol = mappings.find((m) => m.isDepartment)?.sourceColumn;
  const grossSalaryCol = mappings.find((m) => m.isGrossSalary)?.sourceColumn;
  const netSalaryCol = mappings.find((m) => m.isNetSalary)?.sourceColumn;
  const componentCols = mappings.filter(
    (m) =>
      m.mappedComponent &&
      m.mappedComponent !== "ignore" &&
      !m.isEmployeeId &&
      !m.isEmployeeName &&
      !m.isDepartment &&
      !m.isGrossSalary &&
      !m.isNetSalary &&
      // Step 9: matches the server's filter, so the preview shows the same
      // components the import will write.
      !hasRecordRole(m),
  );

  let rowCounter = 0;
  return rows.map((row) => {
    const getVal = (col: string | undefined) => {
      if (!col) return undefined;
      const idx = colIndex[col];
      return idx !== undefined ? row[idx] : undefined;
    };

    const components: Record<string, number | null> = {};
    componentCols.forEach((m) => {
      const val = getVal(m.sourceColumn);
      components[m.mappedComponent] = val ? parseFloat(val) || 0 : null;
    });

    const externalId = getVal(employeeIdCol) || `row-${++rowCounter}`;
    const name = getVal(employeeNameCol) || `Employee ${externalId}`;

    return {
      externalId,
      name,
      department: getVal(departmentCol) || null,
      components,
      grossSalary: parseFloat(getVal(grossSalaryCol) || "0") || 0,
      netSalary: parseFloat(getVal(netSalaryCol) || "0") || 0,
    };
  });
}

/**
 * **One file's state, in a word and a colour** (review PR 12.4 item 4).
 *
 * Ink & Signal: a status colour never travels alone, so each carries an icon
 * and a word. Danger is crimson and kept away from rust — a file that did not
 * pass its check is an error, not a change.
 *
 * A blocked row prints the gate's own sentences. Nothing here decides what is
 * wrong with a register; it reports what the check said, which is the same
 * text the single-file panel shows.
 */
function BatchStatusCell({
  status,
  message,
  blocking,
  busy,
}: {
  status: BatchRowStatus;
  message?: string;
  blocking?: string[];
  busy: boolean;
}) {
  if (busy || status === "checking" || status === "importing") {
    return (
      <span className="text-cv-ink-subtle">
        {status === "importing" ? "Importing…" : "Checking…"}
      </span>
    );
  }

  if (status === "pending") return <span className="text-cv-ink-subtle">Not checked</span>;

  if (status === "ready") {
    return (
      <Badge tone="success" icon="check">
        Passed
      </Badge>
    );
  }

  if (status === "imported") {
    return (
      <Badge tone="success" icon="check">
        Imported
      </Badge>
    );
  }

  if (status === "skipped") return <span className="text-cv-ink-subtle">Skipped</span>;

  return (
    <div className="flex flex-col gap-1">
      <Badge tone="danger" icon="alert">
        {status === "failed" ? "Failed" : "Did not pass"}
      </Badge>
      {message && <span className="text-xs text-cv-ink-subtle">{message}</span>}
      {blocking && blocking.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {blocking.slice(0, 3).map((b) => (
            <li key={b} className="text-xs text-cv-ink-subtle">
              {b}
            </li>
          ))}
          {blocking.length > 3 && (
            <li className="text-xs text-cv-ink-subtle">
              and {blocking.length - 3} more
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
/**
 * **One file to a grid of strings** (review PR 12.4 item 4).
 *
 * Lifted out of `handleFile` unchanged so a batch parses each of its files
 * exactly as a single upload parses one. A second copy of this is how two
 * upload paths come to disagree about what a file contains.
 *
 * Resolves to `[]` for anything it cannot read — an unsupported extension, an
 * empty sheet, a read error — so a batch can drop one file and carry on
 * rather than rejecting and losing the other twenty-one.
 */
function readSpreadsheet(file: File): Promise<string[][]> {
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === undefined || !["csv", "xlsx", "xls"].includes(ext)) return Promise.resolve([]);

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve([]);
    reader.onload = (e) => {
      let data: string[][] = [];
      try {
        if (ext === "csv") {
          const text = e.target?.result as string;
          const rawLines = text
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .split("\n");
          const kept = rawLines.filter((l) => l.trim());
          data = kept.map((l) => parseCsvLine(l));
        } else {
          const arrayBuf = e.target?.result as ArrayBuffer;
          const workbook = XLSX.read(arrayBuf, { type: "array" });
          const sheetName = workbook.SheetNames[0];
          if (sheetName) {
            const sheet = workbook.Sheets[sheetName];
            const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
              header: 1,
              defval: "",
            }) as unknown[][];
            data = raw
              .filter((row) => row.some((cell) => cell !== ""))
              .map((row) => row.map((cell) => String(cell ?? "").trim()));
          }
        }
      } catch {
        data = [];
      }
      resolve(data);
    };
    if (ext === "csv") reader.readAsText(file);
    else reader.readAsArrayBuffer(file);
  });
}

export function UploadModal({ open, onOpenChange, defaults }: UploadModalProps) {
  const utils = trpc.useUtils();
  const ingest = trpc.payrollPeriods.ingest.useMutation();
  const checkData = trpc.payrollPeriods.checkData.useMutation();
  // Step 11b: so a column answered on a previous upload is not asked again.
  const answeredQuery = trpc.payrollPeriods.answeredComponents.useQuery(undefined, {
    enabled: open,
  });
  /**
   * The company, for one column-role decision and nothing else.
   *
   * `ETP` is *équivalent temps plein* on a French register and an Employment
   * Termination Payment on an Australian one, and no word on the header settles
   * it — so `suggestColumnRole` takes the jurisdiction, through the one named
   * predicate that holds the currency proxy. Read-only, and while the query is
   * in flight the answer is the pre-Australian one, which is what an unknown
   * jurisdiction means.
   */
  const companyQuery = trpc.settings.getCompany.useQuery(undefined, { enabled: open });
  /**
   * Review PR 5.8: this company's usual gap between the period end and the
   * day it pays, learnt from its own last upload. There is no setting for it.
   */
  const payDateHint = trpc.payrollPeriods.payDateHint.useQuery(undefined, {
    enabled: open,
  });
  const australian = isAustralianCompany(companyQuery.data ?? null);
  /**
   * **The company's currency, for every call this modal makes.**
   *
   * All four of them — both data checks and both imports — sent the literal
   * `"USD"`. The server stores `detectedCurrency ?? input.currencyCode`, and
   * `detectedCurrency` comes from a currency *column* in the file, which most
   * registers do not have. So an Australian company's periods were all
   * written as USD.
   *
   * Nothing then agreed about the money. The comparison reads the company
   * (`comparisons.ts`: `company?.currencyCode`) and said AUD; the annual view
   * prefers the company's currency only when the year's periods carry it and
   * otherwise falls back to the most frequent stored one, so it said USD —
   * two screens labelling one register in two currencies.
   *
   * `batchCurrency` already read this for the batch table's display. It was
   * the only place that did, which is why the table looked right while the
   * rows it described were being written as dollars.
   */
  const companyCurrency = companyQuery.data?.currencyCode ?? "USD";
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{
    employeeCount: number;
    totalGross: number;
    totalNet: number;
    warnings: number;
    /** Step 9: columns that were mapped but could not be read. */
    columnIssues: {
      sourceColumn: string;
      target: string;
      problem: { code: string; samples: string[] };
    }[];
    /** Review PR 5.8: the pay date that was stored, and where it came from. */
    payDate: string | null;
    payDateSource: "column" | "entered" | null;
    payDateDistinct: number;
  } | null>(null);
  const [step, setStep] = useState(1);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileData, setFileData] = useState<string[][] | null>(null);
  const [periodType, setPeriodType] = useState<PeriodType>("monthly");
  const [selectedMonth, setSelectedMonth] = useState("");
  const [selectedYear, setSelectedYear] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  /**
   * Review PR 5.8: the QE day. Empty means "not known", which is a real
   * answer and what every period uploaded before 0015 has.
   *
   * `payDateEdited` is what stops the proposal from overwriting a date the
   * admin typed when they then change the period end.
   */
  /**
   * Seed the period from the row that opened this (review PR 12.5).
   *
   * On `open` only: re-applying while the modal is up would overwrite a date
   * the person had just corrected. A monthly slot also sets the month and year
   * dropdowns, which are what the monthly form actually reads.
   */
  useEffect(() => {
    if (!open || !defaults) return;
    if (defaults.periodType) setPeriodType(defaults.periodType as PeriodType);
    if (defaults.periodStart) setDateFrom(defaults.periodStart);
    if (defaults.periodEnd) setDateTo(defaults.periodEnd);
    if (defaults.periodType === "monthly" && defaults.periodEnd) {
      setSelectedYear(defaults.periodEnd.slice(0, 4));
      setSelectedMonth(String(Number(defaults.periodEnd.slice(5, 7))));
    }
    // `defaults` is read once per opening; see the comment above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /**
   * **What kind of run this is, asked only when it has to be** (review PR
   * 12.7).
   *
   * `null` means unasked — the ordinary case, where nothing with these dates
   * exists and the column is left NULL rather than guessed as "regular". The
   * question appears only when the chosen dates already have a period, because
   * that is the only time the answer changes anything: one answer replaces the
   * stored register, the other adds a second pay run beside it, and getting it
   * wrong silently removed a whole register from the year.
   */
  const [runKind, setRunKind] = useState<"replacement" | "supplementary" | null>(null);

  const [payDate, setPayDate] = useState("");
  const [payDateEdited, setPayDateEdited] = useState(false);
  const [mappings, setMappings] = useState<ColumnMappingState[]>([]);
  const [validating, setValidating] = useState(false);
  const [processing, setProcessing] = useState(false);
  /**
   * Step 4: the real check, from `payrollPeriods.checkData`.
   *
   * This used to be four counts with `errors: 0, warnings: 0` as literals, so
   * the panel headed "Validation Summary" reported "All clear" on a register
   * that was 520.00 out.
   */
  const [validationResult, setValidationResult] = useState<
    RouterOutputs["payrollPeriods"]["checkData"] | null
  >(null);
  /** What the admin says the register's own export totalled. */
  const [controlGross, setControlGross] = useState("");
  const [controlNet, setControlNet] = useState("");
  const [dropActive, setDropActive] = useState(false);
  /**
   * **The batch, or `null` for an ordinary single-file upload** (review PR 12.4).
   *
   * `null` is the whole of the switch: every step below reads it to decide
   * whether it is looking at one file or many, and the single-file path is
   * untouched when it is null.
   */
  const [batch, setBatch] = useState<BatchPlan | null>(null);
  /**
   * Per file, keyed on `BatchEntry.id` rather than on an index, so a result
   * cannot land on another row when the table re-sorts.
   */
  const [batchResults, setBatchResults] = useState<Record<string, BatchRowResult>>({});
  /** The row being checked or imported, for the progress line. */
  const [batchBusy, setBatchBusy] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [createComponentColumn, setCreateComponentColumn] = useState<string | null>(null);
  const [newComponentName, setNewComponentName] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const simulateAiSuggestions = useCallback((headers: string[], isAustralian: boolean) => {
    const result = headers.map((header) => {
      const trimmed = header.trim();
      /**
       * `suggestIdentityRole` replaced a table of six literal strings here —
       * `"Employee ID"`, `"Employee Name"`, `"Full Name"`, `"Department"`,
       * `"Gross Salary"`, `"Net Salary"`. An exact match is a vocabulary of
       * one spelling: a register whose totals are named `Gross Earnings` and
       * `Net Pay` had neither recognised, so `processUpload` stored gross 0
       * and net 0 for every row and nothing complained. The comparison then
       * called all 1,030 matched people "unchanged" and the pay-run-cost card
       * showed employer super alone.
       *
       * One shared vocabulary now, in `@saas/payroll-core`, whose gross/net
       * half is the classifier's own `totalColumnSide`.
       */
      const identity = suggestIdentityRole(trimmed, { australian: isAustralian });
      const ident: Partial<ColumnMappingState> =
        identity === "employee_id"
          ? { isEmployeeId: true }
          : identity === "employee_name"
            ? { isEmployeeName: true }
            : identity === "department"
              ? { isDepartment: true }
              : identity === "gross_salary"
                ? { isGrossSalary: true }
                : identity === "net_salary"
                  ? { isNetSalary: true }
                  : {};
      const isIdent = identity !== null;
      // Step 9: an identifier header wins, then a record role, then pay. The
      // admin confirms whatever this picks in the mapping step.
      const role = isIdent ? null : suggestColumnRole(trimmed, { australian: isAustralian });
      const snapshotField = role?.kind === "snapshotField" ? role.field : null;
      const dimensionName = role?.kind === "dimension" ? role.name : null;
      // Review PR 5.8: a `Pay Date` column is recognised rather than left for
      // the admin to find among forty headings.
      const periodField = role?.kind === "periodField" ? role.field : null;
      return {
        sourceColumn: trimmed,
        mappedComponent: isIdent || role !== null ? "" : trimmed,
        isEmployeeId: ident.isEmployeeId ?? false,
        isEmployeeName: ident.isEmployeeName ?? false,
        isDepartment: ident.isDepartment ?? false,
        isGrossSalary: ident.isGrossSalary ?? false,
        isNetSalary: ident.isNetSalary ?? false,
        snapshotField,
        dimensionName,
        periodField,
        resolvedCategory: null,
      };
    });

    return result;
  }, []);

  /**
   * The company's own periods and settings, read above the callbacks that need
   * them: a `const` declared further down is in the temporal dead zone when a
   * `useCallback` dependency array evaluates, which throws on first render
   * rather than when the callback runs.
   */
  const existingPeriods = trpc.payrollPeriods.list.useQuery(
    { page: 1, pageSize: 100, status: "ready" },
    { enabled: open },
  );

  const settings = trpc.settings.getCompany.useQuery(undefined, { enabled: open });

  const handleFile = useCallback(
    (file: File) => {
      void readSpreadsheet(file).then((data) => {
        if (data.length === 0) return;
        setFileName(file.name);
        setBatch(null);
        setBatchResults({});
        setFileData(data);
        setMappings(simulateAiSuggestions(data[0], australian));
        setValidationResult(null);
        setControlGross("");
        setControlNet("");
        setStep(2);
      });
    },
    [simulateAiSuggestions, australian],
  );

  /**
   * **Several files in one go** (review PR 12.4 item 4).
   *
   * The US history is 48 files and this wizard took one at a time, repeating
   * five steps for each: pick the file, type two dates, map twenty columns,
   * check, import. The headers are identical across all 48, so nineteen of
   * those twenty mappings were the same answer typed again.
   *
   * **One file still takes the single-file path, untouched.** A batch is N
   * ordinary uploads sharing one mapping — each checked by
   * `payrollPeriods.checkData` and landed by `payrollPeriods.ingest`, one at a time,
   * with the same gate, the same reconciliation and the same refusals.
   * Nothing on the server changed for this, which is the point: the upload
   * gate is the last thing that should grow a second path.
   *
   * The mapping comes from the **first** file and the rest are checked
   * against its header row. A file whose columns differ is excluded and
   * named, because a mapping applied to the wrong columns imports plausible
   * nonsense rather than failing.
   */
  const handleFiles = useCallback(
    async (files: File[]) => {
      const usable = files.filter((f) => {
        const ext = f.name.split(".").pop()?.toLowerCase();
        return ext !== undefined && ["csv", "xlsx", "xls"].includes(ext);
      });
      if (usable.length === 0) return;
      if (usable.length === 1) {
        handleFile(usable[0]!);
        return;
      }

      const parsed: BatchFileInput[] = [];
      for (const f of usable) {
        const data = await readSpreadsheet(f);
        if (data.length > 0) parsed.push({ name: f.name, data });
      }
      if (parsed.length === 0) return;
      if (parsed.length === 1) {
        // Everything but one file failed to parse. The single-file path says
        // more about one file than a batch table of one row can.
        const only = usable.find((f) => f.name === parsed[0]!.name);
        if (only) handleFile(only);
        return;
      }

      const plan = planBatch(parsed, {
        uploadedPeriods: (existingPeriods.data?.data ?? []).map((row) => ({
          periodType: row.periodType,
          periodStart: row.periodStart,
          periodEnd: row.periodEnd,
        })),
        payFrequency: settings.data?.payFrequency ?? null,
      });
      const first = plan.entries[0];
      if (!first) return;

      setBatch(plan);
      setBatchResults({});
      setFileName(plan.entries.length + " files");
      // Steps 2 and 3 read `fileData` for the header row, and the first
      // file's is the one every mapping is built from.
      setFileData(first.data);
      setMappings(simulateAiSuggestions(first.data[0], australian));
      setValidationResult(null);
      setControlGross("");
      setControlNet("");
      // Step 2 is the period's dates, which a batch answers per file, so it
      // is skipped rather than shown with nothing to fill in.
      setStep(3);
    },
    [handleFile, simulateAiSuggestions, australian, existingPeriods.data, settings.data],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDropActive(false);
      void handleFiles(Array.from(e.dataTransfer.files));
    },
    [handleFiles],
  );

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setDropActive(true);
  };

  const handleDragLeave = () => setDropActive(false);

  /**
   * Step 3 of docs/ANNUAL_PAGE_FIX_PLAN.md.
   *
   * Both stages used to be `setTimeout` fakes — a 1s "Validating…" and a 2.5s
   * "Processing your payroll data…" — after which the data was pushed into a
   * React context and nothing was ever sent anywhere. "Upload complete!" was
   * shown unconditionally. The validation summary is now computed immediately
   * (it is a local calculation and had no reason to be delayed) and the import
   * calls `payrollPeriods.ingest`, which writes the period, the employee
   * snapshots and the per-period aggregates.
   */
  const handleNextStep = async () => {
    if (step === 2) {
      if (periodType === "monthly" && (!selectedMonth || !selectedYear)) return;
      if (periodType !== "monthly" && (!dateFrom || !dateTo)) return;
      setStep(3);
      return;
    }

    if (step === 3) {
      // Review PR 12.4: a batch checks every file through the same procedure,
      // one at a time, and shows one row each.
      if (batch) {
        setStep(4);
        await runBatchChecks(batch);
        return;
      }
      // Step 4: the real check, on the server. The browser has the rows, but
      // the gate is server-side and the panel has to show what the gate will
      // decide — anything computed here could disagree with it.
      setValidating(true);
      setImportError(null);
      try {
        const range = periodRange();
        const result = await checkData.mutateAsync({
          rows: fileData ? rowsFromData(fileData) : [],
          mappings,
          currencyCode: companyCurrency,
          controlTotalGross: parseControlTotal(controlGross),
          controlTotalNet: parseControlTotal(controlNet),
          // The same dates the import will use, so the check reports on the
          // period the admin is about to land rather than on an unknown one —
          // the pay date included (review PR 10 item 4), because on the
          // pay-date statutory basis it decides which tax year this register's
          // wages are measured against.
          periodStart: range.from || null,
          periodEnd: range.to || null,
          payDate: payDate || null,
        });
        setValidationResult(result);
        setStep(4);
      } catch (error) {
        setImportError(error instanceof Error ? error.message : "The data check could not be run.");
      } finally {
        setValidating(false);
      }
      return;
    }

    if (step === 4) {
      if (batch) {
        await runBatchImport(batch);
        return;
      }
      await runImport();
    }
  };

  /**
   * The period the admin chose, as two ISO dates.
   *
   * Hoisted out of `runImport` because the data check needs the same two dates:
   * the Payday Super check reads the financial year off them, and a check run
   * on a different period from the one being imported would report on a period
   * nobody is landing.
   */
  /**
   * **Does something already hold these dates?** (review PR 12.7)
   *
   * Reads the periods list the page has already fetched — the same query key,
   * so React Query serves it from cache and this costs no request. Matched on
   * the exact start and end: an *overlap* in the looser sense (a fortnight
   * inside a month) is a different question with a different answer, and
   * asking "is this a replacement?" about a period that merely intersects
   * would be wrong.
   *
   * `ready` only. A period still processing, or one that failed, is not a
   * register this could be a second run of.
   */

  const periodRange = () => {
    const monthly = periodType === "monthly" && selectedYear && selectedMonth;
    return {
      from: monthly ? `${selectedYear}-${selectedMonth}-01` : dateFrom,
      to: monthly
        ? (new Date(Date.UTC(parseInt(selectedYear), parseInt(selectedMonth), 0))
            .toISOString()
            .split("T")[0] ?? "")
        : dateTo,
    };
  };

  /**
   * **Review PR 5.8: what to propose as the pay date.**
   *
   * The period end plus this company's own usual lag, from `payDateHint`. A
   * fifth empty date box is a box nobody fills in, and with nothing stored
   * there is no due date and the whole super panel reads "not known".
   *
   * Null until the period end is known, and null while the hint is in flight —
   * proposing the period end and then moving it under the admin would be
   * worse than proposing nothing for a moment. With no earlier pay date to
   * learn from the lag is 0, which is the period end itself, and the hint
   * below says that is a guess rather than this company's habit.
   */
  /**
   * **What to propose, and where the proposal came from** (review PR 12.4).
   *
   * The file name first, then the period after the last upload. The file name
   * wins because it is about *this* file, where the sequence is about the last
   * one — somebody re-uploading an older month wants that month, not the next
   * one.
   *
   * `null` for both means four empty boxes, which is right: an invented date
   * is worse than none.
   */
  const proposedPeriod = useMemo(() => {
    const fromName = fileName ? datesFromFilename(fileName) : null;
    if (fromName) {
      return {
        periodType: fromName.periodType ?? null,
        periodStart: fromName.periodStart,
        periodEnd: fromName.periodEnd,
        basis: "the file name",
      };
    }

    const sequence = suggestNextPeriod(
      (existingPeriods.data?.data ?? []).map((row) => ({
        periodType: row.periodType,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
      })),
      settings.data?.payFrequency ?? null,
    );
    return sequence
      ? {
          periodType: sequence.periodType as string,
          periodStart: sequence.periodStart,
          periodEnd: sequence.periodEnd,
          basis: sequence.basis,
        }
      : null;
  }, [fileName, existingPeriods.data, settings.data]);

  /**
   * Fill the empty boxes from the proposal, and never over a typed date or a
   * gap row's own dates.
   *
   * `dateFrom` being empty is the test rather than a "touched" flag: the admin
   * clearing a box back to empty is them asking for the proposal again, and the
   * pay-date field beside this uses the same shape for the same reason.
   */
  useEffect(() => {
    if (!open || !proposedPeriod || defaults) return;
    if (dateFrom || dateTo) return;
    if (proposedPeriod.periodType) setPeriodType(proposedPeriod.periodType as PeriodType);
    setDateFrom(proposedPeriod.periodStart);
    setDateTo(proposedPeriod.periodEnd);
    if (proposedPeriod.periodType === "monthly") {
      setSelectedYear(proposedPeriod.periodEnd.slice(0, 4));
      setSelectedMonth(String(Number(proposedPeriod.periodEnd.slice(5, 7))));
    }
    // Only when the boxes are empty; see the comment above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, proposedPeriod, defaults]);

  /**
   * The stored period these dates would land on, or `null`.
   *
   * Recomputed as the dates change, so answering the question and then editing
   * a date cannot leave a stale answer attached to a different period.
   */
  const overlappingPeriod = useMemo(() => {
    const { from, to } = periodRange();
    if (!from || !to) return null;
    return (
      existingPeriods.data?.data.find(
        (row) => row.periodType === periodType && row.periodStart === from && row.periodEnd === to,
      ) ?? null
    );
    // `periodRange` is a plain function over exactly the state in these deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingPeriods.data, periodType, dateFrom, dateTo, selectedMonth, selectedYear]);

  /**
   * An answer only means anything while the question is on screen. Clearing it
   * when the overlap goes away stops a `replacement` chosen for one set of
   * dates riding along to another.
   */
  useEffect(() => {
    if (!overlappingPeriod) setRunKind(null);
  }, [overlappingPeriod]);

  const proposedPayDate = (() => {
    const end = periodRange().to;
    if (!end || payDateHint.isPending) return null;
    return addDays(end, payDateHint.data?.lagDays ?? 0);
  })();

  /**
   * Fill the box from the proposal, once, and never over a typed date.
   *
   * Changing the period end re-proposes, because the lag is measured from it
   * — but only while the admin has not touched the field themselves.
   */
  useEffect(() => {
    if (payDateEdited || proposedPayDate === null) return;
    setPayDate(proposedPayDate);
  }, [payDateEdited, proposedPayDate]);

  /**
   * **Check every file, one at a time** (review PR 12.4 item 4).
   *
   * Sequential rather than parallel, for two reasons. Twenty-two concurrent
   * `checkData` calls is a burst a Neon branch answers slowly and a rate
   * limiter answers with a refusal; and a reader watching rows resolve in
   * order can tell which file a problem belongs to, where twenty-two
   * spinners finishing at once tell them nothing.
   *
   * **A file that fails its check does not stop the run.** April of the
   * Australian year fails by design — a negative net — and the other eleven
   * months must still be checked and offered.
   */
  const runBatchChecks = async (plan: BatchPlan) => {
    setImportError(null);
    setValidating(true);
    try {
      for (const entry of plan.entries) {
        if (!entry.periodStart || !entry.periodEnd) {
          // No period means nothing to check against: the row says so and is
          // never silently given one.
          setBatchResults((prev) => ({
            ...prev,
            [entry.id]: {
              status: "blocked",
              message: "No period for this file. Upload it on its own and enter the dates.",
            },
          }));
          continue;
        }

        setBatchBusy(entry.id);
        setBatchResults((prev) => ({ ...prev, [entry.id]: { status: "checking" } }));
        try {
          const result = await checkData.mutateAsync({
            rows: rowsFromData(entry.data),
            mappings,
            currencyCode: companyCurrency,
            // Control totals are per file and a batch has none typed, so
            // they are sent as null rather than as the single-file boxes'
            // values, which belong to a different register.
            controlTotalGross: null,
            controlTotalNet: null,
            periodStart: entry.periodStart,
            periodEnd: entry.periodEnd,
            payDate: null,
          });

          setBatchResults((prev) => ({
            ...prev,
            [entry.id]: {
              status: result.valid ? "ready" : "blocked",
              employeeCount: result.employeeCount,
              totalGross: result.totalGross,
              totalNet: result.totalNet,
              // The gate's own words. Nothing here decides what is wrong with
              // a register; it only reports what the gate said.
              blocking: result.errors?.map((e) => e.message) ?? [],
            },
          }));
        } catch (error) {
          setBatchResults((prev) => ({
            ...prev,
            [entry.id]: {
              status: "failed",
              message:
                error instanceof Error
                  ? error.message
                  : "The data check could not be run for this file.",
            },
          }));
        }
      }
    } finally {
      setBatchBusy(null);
      setValidating(false);
    }
  };

  /**
   * **Import the files that passed**, in period order, one at a time.
   *
   * Period order matters: `suggestNextPeriod` and the reconciliation gate
   * both read the company's latest period, so landing August before July
   * would have each file judged against a history that is not yet true.
   *
   * A failure is recorded against its own row and the loop continues. Twenty
   * files landing and two failing is a better outcome than twenty-two
   * refused, and the two can be retried without re-doing the twenty.
   */
  const runBatchImport = async (plan: BatchPlan) => {
    setImportError(null);
    setProcessing(true);
    setStep(5);
    try {
      for (const entry of importableEntries(plan.entries, batchResults)) {
        setBatchBusy(entry.id);
        setBatchResults((prev) => ({
          ...prev,
          [entry.id]: { ...prev[entry.id], status: "importing" },
        }));
        try {
          const result = await ingest.mutateAsync({
            rows: rowsFromData(entry.data),
            mappings,
            periodType: entry.periodType,
            periodStart: entry.periodStart,
            periodEnd: entry.periodEnd,
            // Review PR 5.8: empty is null, never the period end.
            payDate: null,
            // Review PR 12.7: a batch never answers the overlap question on
            // the admin's behalf. An overlapping file is refused by the
            // server and reported on its row, where the admin can land it on
            // its own and say what kind of run it is.
            runKind: undefined,
            currencyCode: companyCurrency,
            filename: entry.name,
            controlTotalGross: null,
            controlTotalNet: null,
          });
          setBatchResults((prev) => ({
            ...prev,
            [entry.id]: {
              status: "imported",
              employeeCount: result.employeeCount,
              totalGross: result.totalGross,
              totalNet: result.totalNet,
            },
          }));
        } catch (error) {
          setBatchResults((prev) => ({
            ...prev,
            [entry.id]: {
              status: "failed",
              message:
                error instanceof Error ? error.message : "This file could not be imported.",
            },
          }));
        }
      }
      await utils.payrollPeriods.list.invalidate();
      setSaved(true);
    } finally {
      setBatchBusy(null);
      setProcessing(false);
    }
  };
  /**
   * The real import. Separate from `handleNextStep` because "Try again" on a
   * failure runs it while `step` is already 5.
   */
  const runImport = async () => {
    const { from: effectiveFrom, to: effectiveTo } = periodRange();
    setImportError(null);
    setProcessing(true);
    setStep(5);

    try {
      const result = await ingest.mutateAsync({
        rows: fileData ? rowsFromData(fileData) : [],
        mappings,
        periodType,
        periodStart: effectiveFrom,
        periodEnd: effectiveTo,
        // Review PR 5.8. Empty is sent as null rather than as the period end:
        // the two dates are different facts, and a confident wrong QE day
        // would produce a confident wrong due date.
        payDate: payDate || null,
        /**
         * Review PR 12.7. Sent only when the question was asked and answered;
         * `undefined` reaches the column as NULL, which is the pre-0017 rule
         * and not a guessed "regular".
         */
        runKind: runKind ?? undefined,
        currencyCode: companyCurrency,
        filename: fileName ?? "unknown",
        controlTotalGross: parseControlTotal(controlGross),
        controlTotalNet: parseControlTotal(controlNet),
      });

      setImportResult({
        employeeCount: result.employeeCount,
        totalGross: result.totalGross,
        totalNet: result.totalNet,
        warnings: result.warnings.length,
        columnIssues: result.columnIssues,
        payDate: result.payDate,
        payDateSource: result.payDateSource,
        payDateDistinct: result.payDateDistinct,
      });

      await utils.payrollPeriods.list.invalidate();
      setSaved(true);
    } catch (error) {
      setImportError(
        error instanceof Error ? error.message : "The import failed. Please try again.",
      );
    } finally {
      setProcessing(false);
    }
  };

  const availableComponents = useMemo(() => {
    const comps = new Set<string>();
    mappings.forEach((m) => {
      if (m.isEmployeeId || m.isEmployeeName || m.isDepartment || m.isGrossSalary || m.isNetSalary)
        return;
      // Step 9: a hire date is not a component anyone should be able to pick.
      if (hasRecordRole(m)) return;
      comps.add(m.sourceColumn);
      if (
        m.mappedComponent &&
        m.mappedComponent !== "ignore" &&
        m.mappedComponent !== "__create__"
      ) {
        comps.add(m.mappedComponent);
      }
    });
    return Array.from(comps);
  }, [mappings]);

  /**
   * The file's cells per column, which the question rule needs to tell an
   * empty pay item from a column carrying money nobody has placed.
   */
  const cellsByColumn = useMemo(() => {
    const out: Record<string, unknown[]> = {};
    const headers = fileData?.[0];
    if (!headers) return out;
    headers.forEach((header, i) => {
      out[header.trim()] = fileData.slice(1).map((row) => row[i] ?? "");
    });
    return out;
  }, [fileData]);

  /**
   * Columns whose question nobody has answered yet.
   *
   * Step 11b asked only about the declared ambiguity list, so a column the
   * classifier could not place at all got **no question**, was added to gross,
   * and the admin met it as row errors in step 4 blaming their own file
   * (review 3.2). The rule now covers both kinds and lives in
   * `upload-questions.ts`, built on the two `payroll-core` functions
   * `validateRows` uses — so Next is disabled for exactly the columns the
   * server would ask about, and the admin is not sent to a Data check that
   * tells them to come back here.
   */
  const unansweredQuestions = useMemo(
    () =>
      uploadQuestions({
        columns: mappings,
        cells: cellsByColumn,
        answered: answeredQuery.data ?? {},
      }),
    [mappings, cellsByColumn, answeredQuery.data],
  );

  /** The question on a given row, for `MappingRow` to draw. */
  const questionFor = useMemo(() => {
    const byColumn = new Map<string, UploadQuestion>();
    for (const question of unansweredQuestions) byColumn.set(question.sourceColumn, question);
    return byColumn;
  }, [unansweredQuestions]);

  const handleCreateComponent = (sourceColumn: string) => {
    setCreateComponentColumn(sourceColumn);
    setNewComponentName("");
  };

  const handleConfirmCreateComponent = () => {
    if (createComponentColumn && newComponentName.trim()) {
      setMappings((prev) =>
        prev.map((m) =>
          m.sourceColumn === createComponentColumn
            ? { ...m, mappedComponent: newComponentName.trim() }
            : m,
        ),
      );
      setCreateComponentColumn(null);
      setNewComponentName("");
    }
  };

  const handlePrevStep = () => {
    /**
     * A batch skips step 2 — the period's dates, which it answers per file —
     * so Back from the mapping step returns to the file picker rather than
     * stranding the admin on a form with nothing to fill in.
     */
    if (batch && step === 3) {
      setStep(1);
      return;
    }
    if (step > 1) setStep(step - 1);
  };

  const reset = () => {
    setStep(1);
    setFileName(null);
    setFileData(null);
    // Review PR 12.4: or the next upload, of one file, is still in batch mode.
    setBatch(null);
    setBatchResults({});
    setBatchBusy(null);
    setPeriodType("monthly");
    setSelectedMonth("");
    setSelectedYear("");
    setDateFrom("");
    setDateTo("");
    setPayDate("");
    setPayDateEdited(false);
    setMappings([]);
    setValidating(false);
    setProcessing(false);
    setValidationResult(null);
    setControlGross("");
    setControlNet("");
    // Review PR 12.7: unasked again next time, rather than carrying an answer
    // about one period's dates into another upload.
    setRunKind(null);
    setSaved(false);
    setImportError(null);
    setImportResult(null);
  };

  const handleOpenChangeWrapper = (open: boolean) => {
    if (!open && step > 1 && !saved) {
      if (!window.confirm("Close upload? Your progress will be lost.")) return;
    }
    if (!open) reset();
    onOpenChange(open);
  };

  /**
   * Why Next is off, named rather than left to be discovered.
   *
   * These four predicates are the ones the button's `disabled` already used,
   * pulled out under names so the footer hint and the button cannot drift
   * apart: one is the reason, the same expression is the disablement.
   */
  const needsPeriodDates =
    step === 2 &&
    (periodType === "monthly" ? !selectedMonth || !selectedYear : !dateFrom || !dateTo);
  /**
   * **Review PR 12.7: the overlap question has to be answered, not defaulted.**
   *
   * Leaving it unanswered stores NULL, and NULL is newest-wins — the exact
   * behaviour that took the US regular register off its slot when the March
   * bonus arrived with the same dates. There is no safe default here: one
   * answer deletes a register from the year and the other keeps two, so the
   * person uploading is the only one who knows.
   */
  const needsRunKind = step === 2 && overlappingPeriod !== null && runKind === null;
  const needsIdentifier = step === 3 && !mappings.some((m) => m.isEmployeeId || m.isEmployeeName);
  const needsAnswers = step === 3 && unansweredQuestions.length > 0;
  const blockedByChecks =
    step === 4 && !batch && validationResult !== null && !validationResult.valid;

  /**
   * **A batch's step 4 blocks only when nothing passed** (review PR 12.4).
   *
   * A blocked file is left out, not a reason to refuse the run — April of the
   * Australian year fails by design and the other eleven must still land. With
   * nothing passing there is no import to confirm, so the button is disabled
   * rather than offering an action that would do nothing.
   */
  const batchNothingToImport =
    step === 4 && batch !== null && importableEntries(batch.entries, batchResults).length === 0;

  const nextDisabled =
    needsPeriodDates ||
    needsRunKind ||
    needsIdentifier ||
    needsAnswers ||
    blockedByChecks ||
    batchNothingToImport ||
    validating ||
    processing;

  const footerHint = (() => {
    if (step === 1) return "CSV, XLSX or XLS.";
    if (needsPeriodDates) {
      return periodType === "monthly"
        ? "Choose a month and a year."
        : "Choose a start and an end date.";
    }
    if (needsRunKind) {
      return "Say whether this replaces the stored period or is an extra run for the same dates.";
    }
    if (needsIdentifier) return "Tick Employee ID or Employee name on at least one column.";
    if (needsAnswers) {
      return unansweredQuestions.length === 1
        ? "1 column still needs a category."
        : `${unansweredQuestions.length} columns still need a category.`;
    }
    if (blockedByChecks) return "Nothing is saved until the register is corrected and re-uploaded.";
    if (step === 3) return "Nothing is saved yet. The next step checks the register.";
    if (step === 4 && batch) {
      const counts = describeBatch(batch.entries, batchResults);
      if (validating) return "Checking each file against the same gate, one at a time.";
      if (counts.ready === 0) return "No file passed its check. Nothing will be written.";
      return `Confirming writes ${counts.ready} ${
        counts.ready === 1 ? "period" : "periods"
      } to your company.`;
    }
    if (step === 4) return "Confirming writes this period to your company.";
    if (step === 5 && importError) return "Nothing was saved.";
    return "";
  })();

  /**
   * The currency every figure in step 4 is printed in.
   *
   * **The same fallback chain the server stores by**, deliberately:
   * `payrollPeriods.ingest` writes `detectedCurrency ?? input.currencyCode`,
   * so reading the company here means the admin confirms the figures in the
   * currency they will be saved in.
   *
   * It fell back to a literal `"USD"`, and `detectedCurrency` needs a currency
   * *column* in the file, which most registers do not have — so an Australian
   * register showed the admin "USD 11,312,550.04" on the one screen where the
   * gross and the net are read before confirming the import.
   */
  const checkCurrency = validationResult?.detectedCurrency ?? companyCurrency;

  /**
   * The currency the batch table prints in (review PR 12.4).
   *
   * The company's own, not a per-file detection: every row of one batch is the
   * same payroll, and a table whose rows disagree about the currency would be
   * reporting a difference that is not there. `formatCurrency` is always
   * `USD 1,234.56` and never `$1,234.56`, which is the point of using it here
   * rather than `toFixed`.
   */
  const batchCurrency = companyCurrency;

  /**
   * Review 3.2, point 4: with a money column unplaced, neither identity was
   * computed, so step 4's two lines say "Not checked" rather than "Passed".
   *
   * The whole defect was the opposite of this — the sums *were* run, with an
   * unplaced deduction counted as an earning, and the result was presented as
   * 84 facts about the admin's rows.
   */
  const unplacedList = validationResult?.reconciliation?.unplacedColumns ?? [];
  const unplacedColumns = unplacedList.length > 0;
  const unplacedDetail = `Not checked: ${unplacedList.map((c) => c.componentKey).join(", ")} ${
    unplacedList.length === 1 ? "has no category" : "have no category"
  }`;

  return (
    <Dialog open={open} onOpenChange={handleOpenChangeWrapper}>
      <DialogTrigger asChild>
        <Button iconLeft="upload">Upload period</Button>
      </DialogTrigger>
      <DialogContent
        className="gap-4 sm:max-w-[600px]"
        onInteractOutside={(e) => {
          if (step > 1 && !saved) {
            if (!window.confirm("Close upload? Your progress will be lost.")) {
              e.preventDefault();
            }
          }
        }}
        onEscapeKeyDown={(e) => {
          if (step > 1 && !saved) {
            if (!window.confirm("Close upload? Your progress will be lost.")) {
              e.preventDefault();
            }
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{batch ? "Upload payroll files" : "Upload payroll file"}</DialogTitle>
          <DialogDescription>
            {/*
              A batch skips step 2 — the period's dates, which it answers per
              file — so the count says "of 4" rather than leaving a reader to
              wonder what they missed between 1 and 3.
            */}
            {batch
              ? `Step ${step > 2 ? step - 1 : step} of ${STEP_COUNT - 1} · ${
                  STEP_TITLES[step] ?? ""
                }`
              : `Step ${step} of ${STEP_COUNT} · ${STEP_TITLES[step] ?? ""}`}
          </DialogDescription>
          {/* Five ticks: ink for the steps behind you, hairline for the rest.
              Decorative — the sentence above already says where you are. */}
          <div className="flex items-center gap-1.5 pt-1" aria-hidden="true">
            {Array.from({ length: STEP_COUNT }, (_, i) => (
              <span
                key={i}
                className={cn("h-1 flex-1 rounded-cv-xs", i < step ? "bg-cv-ink" : "bg-cv-line")}
              />
            ))}
          </div>
        </DialogHeader>

        <div className="max-h-[60vh] overflow-y-auto">
          {step === 1 && (
            <div className="flex flex-col gap-3">
              <div
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                role="button"
                tabIndex={0}
                className={cn(
                  "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-cv-lg border border-dashed bg-cv-surface-sunken p-10 text-center transition-colors duration-[120ms]",
                  "focus-visible:shadow-cv-focus-ring focus-visible:outline-none",
                  dropActive
                    ? "border-cv-accent bg-cv-accent-soft"
                    : "border-cv-border hover:border-cv-ink-muted",
                )}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  /* Review PR 12.4: the US history is 48 files. */
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void handleFiles(Array.from(e.target.files ?? []));
                  }}
                />
                {fileName ? (
                  <>
                    <FileSpreadsheet className="h-6 w-6 text-cv-ink-muted" aria-hidden="true" />
                    <span className="rounded-cv-sm bg-cv-surface px-2 py-1 font-cv-mono text-xs text-cv-ink">
                      {fileName}
                    </span>
                    <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                      {batch ? "Click to choose different files" : "Click to choose a different file"}
                    </p>
                  </>
                ) : (
                  <>
                    <Icon name="upload" size={24} className="text-cv-ink-muted" />
                    <p className="m-0 text-sm font-medium leading-5 text-cv-ink">
                      Drag your payroll files here
                    </p>
                    <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                      or click to browse — one file, or a whole year
                    </p>
                  </>
                )}
              </div>
              <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                Supported formats: CSV, XLSX and XLS. One file per payroll period — choose
                several and the columns are mapped once for all of them.
              </p>
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-2 rounded-cv-md bg-cv-surface-sunken px-3 py-2">
                <FileSpreadsheet
                  className="h-4 w-4 shrink-0 text-cv-ink-muted"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate font-cv-mono text-xs text-cv-ink">
                  {fileName}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  iconLeft="x"
                  aria-label="Choose a different file"
                  onClick={() => {
                    setStep(1);
                    setFileName(null);
                    setFileData(null);
                  }}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="upload-period-type"
                  className="text-[13px] font-medium leading-[18px] text-cv-ink"
                >
                  Period type
                </label>
                <Select
                  value={periodType}
                  onValueChange={(val) => setPeriodType(val as PeriodType)}
                >
                  <SelectTrigger id="upload-period-type">
                    {/* The trigger carries the short label on its own; the
                        glosses below are what tell "Bi-monthly" from
                        "Bi-weekly" at the moment of choosing. */}
                    <SelectValue>{PERIOD_TYPE_LABELS[periodType] ?? periodType}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {PERIOD_TYPE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value} textValue={opt.label}>
                        <span className="flex items-baseline gap-2">
                          <span>{opt.label}</span>
                          {PERIOD_TYPE_HINTS[opt.value] && (
                            <span className="text-[13px] text-cv-ink-subtle">
                              {PERIOD_TYPE_HINTS[opt.value]}
                            </span>
                          )}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {PERIOD_TYPE_HINTS[periodType] && (
                  <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                    {PERIOD_TYPE_HINTS[periodType]}.
                  </p>
                )}
              </div>

              {periodType === "monthly" ? (
                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="upload-month"
                      className="text-[13px] font-medium leading-[18px] text-cv-ink"
                    >
                      Month
                    </label>
                    <Select value={selectedMonth} onValueChange={setSelectedMonth}>
                      <SelectTrigger id="upload-month">
                        <SelectValue placeholder="Select month…" />
                      </SelectTrigger>
                      <SelectContent>
                        {MONTH_OPTIONS.map((m) => (
                          <SelectItem key={m.value} value={m.value}>
                            {m.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor="upload-year"
                      className="text-[13px] font-medium leading-[18px] text-cv-ink"
                    >
                      Year
                    </label>
                    <Select value={selectedYear} onValueChange={setSelectedYear}>
                      <SelectTrigger id="upload-year">
                        <SelectValue placeholder="Select year…" />
                      </SelectTrigger>
                      <SelectContent>
                        {YEAR_OPTIONS.map((y) => (
                          <SelectItem key={y.value} value={y.value}>
                            {y.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-4">
                  <TextField
                    label="Start date"
                    type="date"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                  />
                  <TextField
                    label="End date"
                    type="date"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                  />
                </div>
              )}

              {/*
                Review PR 5.8. The QE day: `docs/AU_PAYROLL_SPEC.md` section 4.2
                starts the superannuation clock on the day the employee is paid,
                which is neither the period end nor the day the run was
                processed. Optional — blank is stored as "not known", and the
                compliance panel says so rather than showing a date it worked
                out from the wrong day.
              */}
              {/*
                Review PR 12.4: the proposal, and where it came from.
                A guess the admin cannot see would be worse than four empty
                boxes — these are the dates that decide which slot a register
                lands on, so the basis is printed and the fields stay editable.
              */}
              {proposedPeriod &&
                dateFrom === proposedPeriod.periodStart &&
                dateTo === proposedPeriod.periodEnd && (
                  <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
                    Proposed from {proposedPeriod.basis}. Change it if this file covers a
                    different period.
                  </p>
                )}

              {/*
                Review PR 12.7. A second pay run carrying the regular period's
                own dates used to supersede it: the US March 2026 bonus, paid
                over 22 Feb–7 Mar 2026, took 129,502.95 of gross off that slot
                and left "1 superseded upload ignored" as the only trace.
                Asked here because the dates are chosen here, and only when
                something already holds them.
              */}
              {overlappingPeriod && (
                <Notice tone="warning" title="A period with these dates already exists">
                  <p>
                    {formatPeriodLabel(
                      overlappingPeriod.periodType,
                      overlappingPeriod.periodStart,
                      overlappingPeriod.periodEnd,
                    )}{" "}
                    was uploaded from {overlappingPeriod.sourceFilename ?? "an earlier file"}. Which
                    is this?
                  </p>
                  <div className="mt-3 flex flex-col gap-2">
                    <label className="flex items-start gap-2 text-[13px]">
                      <input
                        type="radio"
                        name="run-kind"
                        className="mt-1"
                        checked={runKind === "replacement"}
                        onChange={() => setRunKind("replacement")}
                      />
                      <span>
                        <span className="font-medium">A corrected version of that period.</span>{" "}
                        <span className="text-cv-ink-muted">
                          It replaces the stored register, and the year reports this one.
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-[13px]">
                      <input
                        type="radio"
                        name="run-kind"
                        className="mt-1"
                        checked={runKind === "supplementary"}
                        onChange={() => setRunKind("supplementary")}
                      />
                      <span>
                        <span className="font-medium">An extra pay run for the same dates.</span>{" "}
                        <span className="text-cv-ink-muted">
                          A bonus or off-cycle run. Both are kept, and the year adds them together.
                        </span>
                      </span>
                    </label>
                  </div>
                </Notice>
              )}

              <TextField
                label="Pay date"
                type="date"
                value={payDate}
                max={periodRange().to ? addDays(periodRange().to, 60) : undefined}
                onChange={(e) => {
                  setPayDate(e.target.value);
                  setPayDateEdited(true);
                }}
                hint={payDateHintText(payDateHint.data ?? null, proposedPayDate)}
              />
            </div>
          )}

          {step === 3 && (
            <div className="flex flex-col gap-3">
              {/*
                **Why there were no date boxes** (review PR 12.4). A reader who
                went from the file picker straight to here is owed an account of
                the step they did not see, and the next screen is where the
                periods it worked out are shown and can be read.
              */}
              {batch && (
                <Notice tone="info" title={`${batch.entries.length} files, mapped once`}>
                  <p className="m-0 text-[13px] leading-[18px]">
                    The columns below come from{" "}
                    <span className="font-cv-mono">{batch.entries[0]?.name}</span> and are used for
                    every file. Each file&apos;s period is read from its own name, or counted on
                    from your last upload — the next step lists them and checks each file before
                    anything is written.
                  </p>
                </Notice>
              )}
              <p className="m-0 text-[13px] leading-[18px] text-cv-ink-muted">
                Every column of your {batch ? "files is" : "file is"} listed below with a suggested
                mapping. Review and adjust: map a column to a pay component, or tick an identifier
                field (Employee ID and the rest) so employees can be matched between periods. A
                column marked as both a salary component <em>and</em> an identifier is treated as an
                identifier only.
              </p>

              <div className="flex flex-col gap-2">
                {mappings.map((mapping, idx) => (
                  <MappingRow
                    key={mapping.sourceColumn}
                    {...mapping}
                    sample={fileData?.[1]?.[idx] ?? null}
                    availableComponents={availableComponents}
                    question={questionFor.get(mapping.sourceColumn)}
                    alreadyAnswered={answeredQuery.data?.[mapping.mappedComponent] !== undefined}
                    aiConfidence={0.75 + (idx % 3) * 0.08}
                    onChange={(updated) =>
                      setMappings((prev) =>
                        prev.map((m) => (m.sourceColumn === updated.sourceColumn ? updated : m)),
                      )
                    }
                  />
                ))}
              </div>

              {/*
                Step 11b: why Next is disabled, said once rather than only on the
                rows. The rows carry the question; this is the count.
              */}
              {unansweredQuestions.length > 0 && (
                <Notice
                  tone="warning"
                  title={
                    unansweredQuestions.length === 1
                      ? "1 column needs a decision"
                      : `${unansweredQuestions.length} columns need a decision`
                  }
                >
                  Clarivo cannot tell which category{" "}
                  {unansweredQuestions.map((q) => q.componentKey).join(", ")} belongs to, and the
                  answer changes which report it appears in — and whether the column counts toward
                  gross at all, so the totals cannot be checked until it is placed. Choose above.
                  Your answer is saved for this company, so you will not be asked again.
                </Notice>
              )}

              {/*
                Step 4's control total, asked here because this is the last step
                before the check: the admin still has the export they uploaded in
                front of them. Optional, and the next panel says "not supplied"
                rather than ticking it, because Clarivo's own totals can only ever
                agree with themselves.
              */}
              <div className="rounded-cv-md border border-cv-line bg-cv-surface p-3">
                <p className="m-0 text-[13px] font-medium leading-[18px] text-cv-ink">
                  Control totals from your payroll export{" "}
                  <span className="font-normal text-cv-ink-subtle">(optional)</span>
                </p>
                <p className="m-0 mt-0.5 text-[13px] leading-[18px] text-cv-ink-subtle">
                  The figures printed on the report you exported. Clarivo ticks what it adds up from
                  the rows against them, and refuses the import if they disagree.
                </p>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <TextField
                    id="control-gross"
                    label="Total gross"
                    mono
                    inputMode="decimal"
                    value={controlGross}
                    onChange={(e) => setControlGross(e.target.value)}
                    placeholder="Leave blank to skip"
                  />
                  <TextField
                    id="control-net"
                    label="Total net"
                    mono
                    inputMode="decimal"
                    value={controlNet}
                    onChange={(e) => setControlNet(e.target.value)}
                    placeholder="Leave blank to skip"
                  />
                </div>
              </div>
            </div>
          )}

          {/*
            **One row per file** (review PR 12.4 item 4): period, employees,
            gross, net, check result. Shown at steps 4 and 5 both, because the
            import writes its outcome into the same rows the check filled —
            a second screen listing the same twenty-two files would make the
            reader match them up by eye.
          */}
          {batch && (step === 4 || step === 5) && (
            <div className="flex flex-col gap-3">
              {batch.mismatched.length > 0 && (
                <Notice tone="warning" title="Left out: the columns do not match">
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {batch.mismatched.map((m) => (
                      <li key={m.name} className="text-[13px] leading-[18px]">
                        <span className="font-cv-mono">{m.name}</span> — {m.detail}
                      </li>
                    ))}
                  </ul>
                  <p className="m-0 mt-2 text-[13px] leading-[18px]">
                    One mapping cannot be right for two different header rows. Upload these
                    separately.
                  </p>
                </Notice>
              )}

              {batch.gaps.length > 0 && (
                <Notice tone="warning" title={batch.gaps.length === 1 ? "One period is missing" : batch.gaps.length + " periods are missing"}>
                  <p className="m-0 text-[13px] leading-[18px]">
                    No file here covers{" "}
                    {batch.gaps.map((g) => g.label).join(", ")}. The files on either side will
                    still import; the comparison across the gap will say it spans one.
                  </p>
                </Notice>
              )}

              <div className="overflow-hidden rounded-cv-md border border-cv-line">
                <table className="w-full border-collapse text-[13px] leading-[18px]">
                  <thead>
                    <tr className="border-b border-cv-line bg-cv-surface-sunken text-left">
                      <th scope="col" className="px-3 py-2 font-medium text-cv-ink-muted">File</th>
                      <th scope="col" className="px-3 py-2 font-medium text-cv-ink-muted">Period</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium text-cv-ink-muted">
                        Employees
                      </th>
                      <th scope="col" className="px-3 py-2 text-right font-medium text-cv-ink-muted">
                        Gross
                      </th>
                      <th scope="col" className="px-3 py-2 text-right font-medium text-cv-ink-muted">
                        Net
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium text-cv-ink-muted">Check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batch.entries.map((entry) => {
                      const row = batchResults[entry.id];
                      const status = row?.status ?? "pending";
                      return (
                        <tr
                          key={entry.id}
                          className="border-b border-cv-line last:border-b-0 align-top"
                        >
                          <td className="px-3 py-2">
                            <span className="font-cv-mono text-xs text-cv-ink">{entry.name}</span>
                          </td>
                          <td className="px-3 py-2">
                            <div className="text-cv-ink">{formatPeriodRange(entry)}</div>
                            {/* A guess says it is one. */}
                            <div className="text-xs text-cv-ink-subtle">{entry.basisLabel}</div>
                          </td>
                          <td className="px-3 py-2 text-right font-cv-mono text-cv-ink">
                            {row?.employeeCount ?? "—"}
                          </td>
                          <td className="px-3 py-2 text-right font-cv-mono text-cv-ink">
                            {row?.totalGross === undefined
                              ? "—"
                              : formatCurrency(row.totalGross, batchCurrency)}
                          </td>
                          <td className="px-3 py-2 text-right font-cv-mono text-cv-ink">
                            {row?.totalNet === undefined
                              ? "—"
                              : formatCurrency(row.totalNet, batchCurrency)}
                          </td>
                          <td className="px-3 py-2">
                            <BatchStatusCell
                              status={status}
                              message={row?.message}
                              blocking={row?.blocking}
                              busy={batchBusy === entry.id}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                {(() => {
                  const counts = describeBatch(batch.entries, batchResults);
                  if (step === 5) {
                    return counts.failed === 0
                      ? counts.imported + " of " + batch.entries.length + " files imported."
                      : counts.imported +
                          " imported, " +
                          counts.failed +
                          " failed. A failure does not undo the others — fix those files and upload them again.";
                  }
                  if (counts.blocked === 0) {
                    return counts.ready + " of " + batch.entries.length + " files pass their check.";
                  }
                  return (
                    counts.ready +
                    " will import. " +
                    counts.blocked +
                    " did not pass and will be left out — a blocked file does not block the others."
                  );
                })()}
              </p>
            </div>
          )}
          {step === 4 && !batch && validationResult && (
            <div className="flex flex-col gap-4">
              {/* What the check read, before what it decided. Through the money
                  formatter, so a EUR register is not labelled in dollars. */}
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-cv-md bg-cv-surface-sunken p-3 sm:grid-cols-4">
                <div>
                  <dt className="m-0 text-xs font-medium leading-4 text-cv-ink-subtle">Rows</dt>
                  <dd className="cv-num m-0 mt-0.5 text-left text-cv-ink">
                    {validationResult.totalRows}
                  </dd>
                </div>
                <div>
                  <dt className="m-0 text-xs font-medium leading-4 text-cv-ink-subtle">
                    Employees
                  </dt>
                  <dd className="cv-num m-0 mt-0.5 text-left text-cv-ink">
                    {validationResult.employeeCount}
                  </dd>
                </div>
                <div>
                  <dt className="m-0 text-xs font-medium leading-4 text-cv-ink-subtle">
                    Total gross
                  </dt>
                  <dd className="cv-num m-0 mt-0.5 text-left text-cv-ink">
                    {formatCurrency(validationResult.totalGross, checkCurrency)}
                  </dd>
                </div>
                <div>
                  <dt className="m-0 text-xs font-medium leading-4 text-cv-ink-subtle">
                    Total net
                  </dt>
                  <dd className="cv-num m-0 mt-0.5 text-left text-cv-ink">
                    {formatCurrency(validationResult.totalNet, checkCurrency)}
                  </dd>
                </div>
              </dl>

              {/*
                Step 4: the two identities that define a correct register.
                Shown as a check each, with the figures, because "520.00 of
                earnings is not in your Gross column" is actionable and
                "1 error" is not.
              */}
              {validationResult.reconciliation && (
                <div className="rounded-cv-md border border-cv-line bg-cv-surface">
                  <p className="m-0 border-b border-cv-line px-3 py-2 text-[13px] font-medium leading-[18px] text-cv-ink-muted">
                    Data check
                  </p>
                  <ul className="m-0 list-none divide-y divide-cv-line p-0">
                    <CheckLine
                      passed={
                        !validationResult.errors.some((e) => e.message.includes("Gross says"))
                      }
                      label="Earnings add up to gross"
                      // Not a tick when nothing is mapped on that side: there
                      // is no statement to verify, and showing a tick would
                      // claim one. Review 3.2 adds the second case — an
                      // unplaced column means the sum was not run, and a tick
                      // here would be the same false claim.
                      muted={!validationResult.reconciliation.coverage.earnings || unplacedColumns}
                      detail={
                        unplacedColumns
                          ? unplacedDetail
                          : validationResult.reconciliation.coverage.earnings
                            ? `${formatCurrency(validationResult.reconciliation.totals.earnings + validationResult.reconciliation.totals.unplaced, checkCurrency)} against ${formatCurrency(validationResult.reconciliation.totals.gross, checkCurrency)}`
                            : "No earnings columns mapped"
                      }
                    />
                    <CheckLine
                      passed={!validationResult.errors.some((e) => e.message.includes("Net says"))}
                      label="Gross minus deductions equals net"
                      muted={
                        !validationResult.reconciliation.coverage.deductions || unplacedColumns
                      }
                      detail={
                        unplacedColumns
                          ? unplacedDetail
                          : validationResult.reconciliation.coverage.deductions
                            ? `${formatCurrency(validationResult.reconciliation.totals.gross - validationResult.reconciliation.totals.deductions, checkCurrency)} against ${formatCurrency(validationResult.reconciliation.totals.net, checkCurrency)}`
                            : "No deduction columns mapped"
                      }
                    />
                    <CheckLine
                      passed={
                        !validationResult.errors.some((e) => e.message.includes("is above gross"))
                      }
                      label="No net above its gross"
                    />
                    <CheckLine
                      passed={!validationResult.errors.some((e) => e.message.includes("net is"))}
                      label="No negative net"
                    />
                    <CheckLine
                      passed={
                        !validationResult.errors.some((e) =>
                          e.message.includes("Duplicate employee ID"),
                        )
                      }
                      label="No employee ID used twice"
                    />
                    <CheckLine
                      passed={validationResult.openQuestions.length === 0}
                      label="Every component has a category"
                      detail={
                        validationResult.openQuestions.length === 0
                          ? undefined
                          : validationResult.openQuestions.map((q) => q.componentKey).join(", ")
                      }
                    />
                    <CheckLine
                      passed={validationResult.controlTotals.length === 0}
                      label="Control totals"
                      detail={
                        validationResult.controlTotalsMissing.length === 2
                          ? "Not supplied"
                          : validationResult.controlTotalsMissing.length === 1
                            ? `${validationResult.controlTotalsMissing[0]} not supplied`
                            : "Both lines agree"
                      }
                      muted={validationResult.controlTotalsMissing.length > 0}
                    />
                  </ul>
                </div>
              )}

              {validationResult.errors.length > 0 && (
                <Notice
                  tone="danger"
                  title={
                    validationResult.errors.length === 1
                      ? "1 problem stops this import"
                      : `${validationResult.errors.length} problems stop this import`
                  }
                >
                  <p className="mb-2">
                    Nothing is saved until the register is corrected and re-uploaded.
                  </p>
                  <ul className="m-0 list-none space-y-1 p-0">
                    {validationResult.errors.slice(0, 8).map((e, i) => (
                      <li key={i} className="text-[13px] leading-[18px]">
                        {e.message}
                      </li>
                    ))}
                  </ul>
                  {validationResult.errors.length > 8 && (
                    <p className="mt-2 text-[13px] leading-[18px] text-cv-ink-muted">
                      and {validationResult.errors.length - 8} more.
                    </p>
                  )}
                </Notice>
              )}

              {validationResult.warnings.length > 0 && (
                <Notice
                  tone="warning"
                  title={
                    validationResult.warnings.length === 1
                      ? "1 thing worth a look"
                      : `${validationResult.warnings.length} things worth a look`
                  }
                >
                  <p className="mb-2">These do not stop the import.</p>
                  <ul className="m-0 list-none space-y-1 p-0">
                    {validationResult.warnings.slice(0, 6).map((w, i) => (
                      <li key={i} className="text-[13px] leading-[18px]">
                        {w.message}
                      </li>
                    ))}
                  </ul>
                  {validationResult.warnings.length > 6 && (
                    <p className="mt-2 text-[13px] leading-[18px] text-cv-ink-muted">
                      and {validationResult.warnings.length - 6} more.
                    </p>
                  )}
                </Notice>
              )}

              {validationResult.errors.length === 0 && validationResult.warnings.length === 0 && (
                <Notice tone="success" title="The register reconciles">
                  Both totals tie out to the {validationResult.detectedCurrency ?? "currency"}
                  &rsquo;s smallest unit. Ready to import.
                </Notice>
              )}
            </div>
          )}

          {step === 5 && !batch && (
            <div className="flex flex-col gap-3">
              {processing ? (
                <div className="flex flex-col items-center justify-center gap-3 py-8">
                  <DriftStrip size="lg" count={24} animate="scan" label="Saving" />
                  <p className="m-0 text-sm font-medium leading-5 text-cv-ink">
                    Saving your payroll data…
                  </p>
                  <p className="m-0 text-[13px] leading-[18px] text-cv-ink-subtle">
                    This may take a few moments.
                  </p>
                </div>
              ) : importError ? (
                <Notice tone="danger" title="Import failed">
                  <p className="m-0">{importError}</p>
                  <p className="m-0 mt-1">
                    Nothing was saved. Go back to adjust the mapping, or try again.
                  </p>
                </Notice>
              ) : (
                <>
                  <Notice
                    tone="success"
                    title="Upload complete"
                    action={
                      <Button variant="secondary" size="sm" href="/dashboard">
                        Open the dashboard
                      </Button>
                    }
                  >
                    {importResult
                      ? `Saved ${importResult.employeeCount} employee${
                          importResult.employeeCount === 1 ? "" : "s"
                        } for this period.${
                          importResult.warnings > 0
                            ? ` ${importResult.warnings} warning${
                                importResult.warnings === 1 ? "" : "s"
                              } recorded.`
                            : ""
                        }`
                      : "Your payroll period has been saved."}
                  </Notice>

                  {/*
                    Review PR 5.8. Said here rather than left to be discovered on
                    the compliance panel a week later: which date starts the
                    superannuation clock for this period, and — where the
                    register's own column held more than one — that the earliest
                    was taken.
                  */}
                  {importResult && importResult.payDateDistinct > 1 && (
                    <Notice tone="warning" title="More than one pay date on the register">
                      The pay-date column holds {importResult.payDateDistinct} different dates.
                      The earliest, {importResult.payDate}, is stored for the period: it is the
                      earliest the seven-business-day window can close, so meeting it meets
                      every later one. Clarivo holds one pay date per period.
                    </Notice>
                  )}

                  {importResult && importResult.payDate === null && (
                    <Notice tone="info" title="No pay date recorded">
                      The superannuation due date is counted from the day the employee is paid,
                      which is not the period end — so this period shows no due date. Map a
                      pay-date column, or enter it on the next upload.
                    </Notice>
                  )}

                  {/*
                    Step 9. A column the reader refused leaves its field empty,
                    and an empty field looks like a register that did not carry
                    the data. Saying which column and why is the difference
                    between "your file has no hire dates" and "fix the format".
                  */}
                  {importResult && importResult.columnIssues.length > 0 && (
                    <Notice tone="warning" title="The pay imported. These columns did not.">
                      <ul className="m-0 list-none space-y-1.5 p-0">
                        {importResult.columnIssues.map((issue, i) => (
                          <li
                            key={`${issue.sourceColumn}-${i}`}
                            className="text-[13px] leading-[18px]"
                          >
                            <span className="font-cv-mono text-xs">{issue.sourceColumn}</span>
                            {" — "}
                            {COLUMN_ISSUE_MESSAGES[issue.problem.code] ?? "could not be read."}
                            {issue.problem.samples.length > 0 && (
                              <span className="text-cv-ink-muted">
                                {" "}
                                e.g. {issue.problem.samples.join(", ")}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </Notice>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/*
          "Create salary component", as the board draws it: its own dialog, so
          it traps focus and closes on Escape without taking the wizard with
          it. It was a hand-rolled `fixed inset-0` panel over a black scrim
          before, and it is still unreachable — `handleCreateComponent` has no
          caller, because `MappingRow` has never offered the option. That is
          how this screen arrived and wiring it up would be a new way to invent
          a component name mid-upload, which is a product decision rather than
          a restyle. Left exactly as reachable as it was, and no less.
        */}
        <Dialog
          open={createComponentColumn !== null}
          onOpenChange={(next) => {
            if (!next) setCreateComponentColumn(null);
          }}
        >
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>Create salary component</DialogTitle>
              <DialogDescription>
                Name the new salary component mapped from &ldquo;{createComponentColumn}&rdquo;.
              </DialogDescription>
            </DialogHeader>
            <TextField
              label="Component name"
              value={newComponentName}
              onChange={(e) => setNewComponentName(e.target.value)}
              placeholder="Component name…"
              onKeyDown={(e) => {
                if (e.key === "Enter") handleConfirmCreateComponent();
              }}
              autoFocus
            />
            <DialogFooter className="sm:justify-end">
              <Button variant="secondary" size="sm" onClick={() => setCreateComponentColumn(null)}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleConfirmCreateComponent}
                disabled={!newComponentName.trim()}
              >
                Create
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <DialogFooter className="items-center border-t border-cv-line pt-4 sm:justify-between">
          <p className="m-0 mb-3 text-[13px] leading-[18px] text-cv-ink-subtle sm:mb-0">
            {footerHint}
          </p>
          <div className="flex items-center gap-2">
            {(step < STEP_COUNT || importError) && (
              <Button
                variant="secondary"
                icon={<ArrowLeft />}
                onClick={() => {
                  if (importError) {
                    setImportError(null);
                    setStep(4);
                    return;
                  }
                  handlePrevStep();
                }}
                disabled={step <= 1 || processing}
              >
                Back
              </Button>
            )}
            {step === STEP_COUNT && importError ? (
              <Button icon={<RefreshCw />} onClick={() => void runImport()} disabled={processing}>
                Try again
              </Button>
            ) : step === STEP_COUNT ? (
              <Button onClick={() => handleOpenChangeWrapper(false)} disabled={processing}>
                Done
              </Button>
            ) : (
              <Button
                onClick={() => void handleNextStep()}
                disabled={nextDisabled}
                loading={validating || processing}
                iconLeft={step === 4 && !validating && !processing ? "check" : undefined}
                iconRight={step < 4 && !validating && !processing ? "arrow-right" : undefined}
              >
                {validating
                  ? "Checking…"
                  : processing
                    ? "Saving…"
                    : step === 4
                      ? batch
                        ? `Import ${describeBatch(batch.entries, batchResults).ready} ${
                            describeBatch(batch.entries, batchResults).ready === 1
                              ? "file"
                              : "files"
                          }`
                        : "Confirm import"
                      : "Next"}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
