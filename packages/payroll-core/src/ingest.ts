/**
 * Step 9, part 2: reading a register's non-money columns.
 *
 * The migration added `hire_date`, `termination_date`, `fte` and `dimensions`
 * to `employee_snapshots`. Getting a value into them means coercing whatever a
 * payroll export actually contains, and for dates that is a genuine hazard:
 * `03/04/2026` is the 3rd of April on a French register and the 4th of March on
 * an American one, and nothing in the cell says which. A wrong hire date is
 * worse than a missing one — it makes step 5's joiner check fire on the wrong
 * people and silently exonerate the right ones.
 *
 * So the order is inferred **per column, from every value in it**, never per
 * cell: one `25/12/2025` in the column proves the whole column is day-first.
 * When no value in the column settles it, the column is reported as ambiguous
 * and nothing is written — the same rule step 11 applies to an unclassifiable
 * component, for the same reason.
 *
 * Pure, like the rest of this package: it takes the raw cells and returns
 * values plus problems, and the caller decides whether to import, ask, or
 * refuse.
 */

/**
 * Defined in `@saas/types` and re-exported here, so a caller that already has
 * the readers does not need a second import. One definition only: it is also
 * the CHECK in migration 0010 and the `employee_snapshots` column names, and a
 * second copy would drift from them silently.
 */
import {
  SNAPSHOT_FIELDS,
  isSnapshotField,
  type SnapshotField,
  PERIOD_FIELDS,
  isPeriodField,
  type PeriodField,
} from "@saas/types";

import { totalColumnSide } from "./annual/classify";

export { SNAPSHOT_FIELDS, isSnapshotField, type SnapshotField };
export { PERIOD_FIELDS, isPeriodField, type PeriodField };

/** What a column's two-part dates turned out to mean. */
export type DateOrder = "iso" | "dmy" | "mdy";

export type ColumnProblem =
  /** Two-part dates, and no value in the column says which part is the day. */
  | { code: "ambiguous_date_order"; samples: string[] }
  /** One value proves day-first and another proves month-first. */
  | { code: "inconsistent_date_order"; samples: string[] }
  /** Non-blank cells that are not readable at all. */
  | { code: "unreadable_values"; samples: string[] }
  /** Every FTE in the column is 10 or more, so the column is probably a percent. */
  | { code: "fte_looks_like_percent"; samples: string[] }
  /** An FTE that is not a positive number. The DB CHECK would reject it. */
  | { code: "fte_out_of_range"; samples: string[] };

export interface ColumnReading<T> {
  /** One entry per input cell, in order. `null` where nothing was written. */
  values: (T | null)[];
  /** Everything wrong with the column. Empty when it read cleanly. */
  problems: ColumnProblem[];
}

export interface DateColumnReading extends ColumnReading<string> {
  /** `null` when the column's order could not be settled, so nothing was read. */
  order: DateOrder | null;
}

/** How many distinct offending values a problem carries, to keep messages short. */
const MAX_SAMPLES = 3;

/**
 * Excel stores a date as days since 1899-12-30. Bounded deliberately: an
 * unbounded reading would turn a headcount of `2` into 1900-01-01, and a
 * payroll register has plenty of small integers in it. 20000 is 1954 and 80000
 * is 2119 — wide enough for any hire date, narrow enough that a quantity column
 * cannot wander in.
 */
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;
const MIN_EXCEL_SERIAL = 20_000;
const MAX_EXCEL_SERIAL = 80_000;

const ISO_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/;
const PAIR_RE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/;
const SERIAL_RE = /^\d+(\.\d+)?$/;
const NUMBER_RE = /^-?\d+(\.\d+)?$/;

function isoFromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function cellText(cell: unknown): string | null {
  if (cell === null || cell === undefined) return null;
  if (cell instanceof Date) {
    return Number.isNaN(cell.getTime()) ? null : isoFromUtc(cell.getTime());
  }
  const text = String(cell).trim();
  return text.length === 0 ? null : text;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** A real calendar date, or null. Rejects 2026-02-30 rather than rolling it over. */
function calendarDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2200) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  const back = new Date(Date.UTC(year, month - 1, day));
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** A cell after classification, before the column's order is known. */
type Classified =
  /** Settled on its own: ISO, an Excel serial, or a Date object. */
  | { kind: "fixed"; iso: string }
  /** Two small parts and a year. Which part is the day depends on the column. */
  | {
      kind: "pair";
      first: number;
      second: number;
      year: number;
      forces: DateOrder | null;
      text: string;
    }
  | { kind: "unreadable"; text: string };

function classify(text: string): Classified {
  const iso = ISO_RE.exec(text);
  if (iso) {
    const value = calendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return value ? { kind: "fixed", iso: value } : { kind: "unreadable", text };
  }

  const pair = PAIR_RE.exec(text);
  if (pair) {
    const first = Number(pair[1]);
    const second = Number(pair[2]);
    const yearText = pair[3] ?? "";
    // A two-digit year is this century: a payroll register is not from 1926.
    const year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
    // Only a part above 12 can settle the order, and only one part can.
    const forces: DateOrder | null = first > 12 ? "dmy" : second > 12 ? "mdy" : null;
    return { kind: "pair", first, second, year, forces, text };
  }

  if (SERIAL_RE.test(text)) {
    const serial = Number(text);
    if (serial >= MIN_EXCEL_SERIAL && serial <= MAX_EXCEL_SERIAL) {
      return { kind: "fixed", iso: isoFromUtc(EXCEL_EPOCH_UTC + Math.floor(serial) * MS_PER_DAY) };
    }
    return { kind: "unreadable", text };
  }

  return { kind: "unreadable", text };
}

function samplesOf(texts: readonly string[]): string[] {
  return [...new Set(texts)].slice(0, MAX_SAMPLES);
}

function addUnreadable(problems: ColumnProblem[], texts: readonly string[]): void {
  if (texts.length === 0) return;
  const existing = problems.find((p) => p.code === "unreadable_values");
  if (existing) {
    existing.samples = samplesOf([...existing.samples, ...texts]);
  } else {
    problems.push({ code: "unreadable_values", samples: samplesOf(texts) });
  }
}

/**
 * Reads a whole date column. Returns one ISO value per input cell, `null` where
 * the cell was blank or the column could not be read, plus every problem found.
 *
 * Nothing is written for a column with an order problem: every value comes back
 * `null`, because a transposed date is worse than no date. A column that is
 * merely *partly* unreadable still imports the cells that did read — one bad
 * cell is not a reason to lose the other three hundred.
 */
export function readDateColumn(cells: readonly unknown[]): DateColumnReading {
  const classified = cells.map((cell) => {
    const text = cellText(cell);
    return text === null ? null : classify(text);
  });

  const problems: ColumnProblem[] = [];
  addUnreadable(
    problems,
    classified.flatMap((c) => (c !== null && c.kind === "unreadable" ? [c.text] : [])),
  );

  const pairs = classified.flatMap((c) =>
    c !== null && c.kind === "pair" ? [c] : [],
  );
  const forcedDmy = pairs.filter((p) => p.forces === "dmy");
  const forcedMdy = pairs.filter((p) => p.forces === "mdy");

  let order: DateOrder | null;
  if (pairs.length === 0) {
    // ISO, Excel serials, or nothing at all. There is no order to infer.
    order = "iso";
  } else if (forcedDmy.length > 0 && forcedMdy.length > 0) {
    problems.push({
      code: "inconsistent_date_order",
      samples: samplesOf([...forcedDmy, ...forcedMdy].map((p) => p.text)),
    });
    order = null;
  } else if (forcedDmy.length > 0) {
    order = "dmy";
  } else if (forcedMdy.length > 0) {
    order = "mdy";
  } else {
    // Every pair in the column reads either way. Refuse rather than pick one.
    problems.push({ code: "ambiguous_date_order", samples: samplesOf(pairs.map((p) => p.text)) });
    order = null;
  }

  if (order === null) {
    return { order, values: cells.map(() => null), problems };
  }

  const resolvedOrder = order;
  const unresolved: string[] = [];
  const values = classified.map((c) => {
    if (c === null || c.kind === "unreadable") return null;
    if (c.kind === "fixed") return c.iso;
    const day = resolvedOrder === "mdy" ? c.second : c.first;
    const month = resolvedOrder === "mdy" ? c.first : c.second;
    const value = calendarDate(c.year, month, day);
    if (value === null) unresolved.push(c.text);
    return value;
  });

  // A column that reads as day-first can still contain 31/13/2026. Report it
  // with the other unreadable cells rather than dropping it silently.
  addUnreadable(problems, unresolved);

  return { order, values, problems };
}

/**
 * Reads an FTE column. Accepts `1`, `0.5`, `0,5` and `50%`.
 *
 * A bare `50` is not read as 50% — that would be guessing a scale, and an FTE
 * of 50 is not a real contracted fraction either. Instead a column whose every
 * value is 10 or more is reported as probably a percentage and nothing is
 * written, so the caller can ask rather than store nonsense. Values that are
 * not positive are dropped and reported: the DB CHECK would reject them anyway.
 */
export function readFteColumn(cells: readonly unknown[]): ColumnReading<number> {
  const problems: ColumnProblem[] = [];
  const unreadable: string[] = [];
  const outOfRange: string[] = [];

  const values = cells.map((cell) => {
    const text = cellText(cell);
    if (text === null) return null;

    const percent = text.endsWith("%");
    const body = (percent ? text.slice(0, -1) : text).trim().replace(",", ".");
    if (!NUMBER_RE.test(body)) {
      unreadable.push(text);
      return null;
    }

    const value = percent ? Number(body) / 100 : Number(body);
    if (!(value > 0)) {
      outOfRange.push(text);
      return null;
    }
    return value;
  });

  addUnreadable(problems, unreadable);
  if (outOfRange.length > 0) {
    problems.push({ code: "fte_out_of_range", samples: samplesOf(outOfRange) });
  }

  const present = values.flatMap((v) => (v === null ? [] : [v]));
  if (present.length > 0 && present.every((v) => v >= 10)) {
    problems.push({
      code: "fte_looks_like_percent",
      samples: samplesOf(present.map(String)),
    });
    return { values: cells.map(() => null), problems };
  }

  return { values, problems };
}

/**
 * A reporting dimension's value: trimmed text, or null when the cell is blank.
 *
 * Capped, because `dimensions` is jsonb and a register's free-text notes column
 * mapped as a dimension would otherwise land whole rows of prose in it. 200 is
 * the length `department` already uses.
 */
export const MAX_DIMENSION_LENGTH = 200;

export function readDimensionValue(cell: unknown): string | null {
  const text = cellText(cell);
  if (text === null) return null;
  return text.length > MAX_DIMENSION_LENGTH ? text.slice(0, MAX_DIMENSION_LENGTH) : text;
}

/** What a header looks like it records. `null` when it looks like pay. */
export type SuggestedRole =
  | { kind: "snapshotField"; field: SnapshotField }
  /**
   * Review PR 5.8: a fact about the **period**, not about the person on the
   * row. Today the pay date alone.
   */
  | { kind: "periodField"; field: PeriodField }
  | { kind: "dimension"; name: string };

interface RoleRule {
  /** All of these must appear in the normalised header, in any order. */
  words: readonly string[];
  role: SuggestedRole;
  /**
   * Any one of these vetoes the rule. For a word that names both a record and
   * an amount — `termination` — this is what keeps the money columns out.
   */
  unless?: readonly string[];
  /** Skipped when the company is Australian. See `AU_ONLY_COLLISIONS`. */
  notForAustralia?: boolean;
}

/**
 * Words that mean the column holds an amount, not a record.
 *
 * `{ words: ["termination"] }` claimed `Unused Annual Leave on Termination`,
 * `Annual Leave Loading on Termination` and `Employment Termination Payment` —
 * all money — and `suggestColumnRole` runs **before** `classifyComponent`, with
 * a snapshot role winning, so those columns never reached the classifier at
 * all. `readDateColumn` reads a bare number between 20,000 and 80,000 as an
 * Excel serial, so an ETP of `40000` was written as the termination date
 * `2009-07-06` and `52500.50` as `2043-09-26`. That is not cosmetic: the
 * termination date drives the leaver checks and the headcount roll-forward
 * (spec 9.3).
 *
 * A date word still wins, through the narrower `["termination", "date"]` rule
 * declared above the vetoed one, so `Termination Date` is unaffected — and so
 * is a bare `Termination` column, which carries no money word and is a date in
 * every register that prints it.
 *
 * **Review PR 5.6 made it veto the broad dimension rules too.** `{ words:
 * ["site"] }` claimed `Site Allowance`, a common Australian construction pay
 * item, so the money left earnings for the Location dimension and the register
 * stopped reconciling — the upload is refused, which is the loudest possible
 * way to lose a column and the hardest to diagnose. The same hole was open on
 * `Location Allowance`, `Branch Bonus`, `Position Allowance` and `Grade Pay`.
 *
 * The veto goes on the broad **single-word** rules only. `Pay Type` and `Pay
 * Frequency` carry `pay` and are genuinely text, and they are matched by their
 * own two-word rules, which are not vetoed. The cost of the veto is a header
 * like `Pay Location`: it falls through to the classifier and the admin
 * corrects it in the mapping step, which is the direction this function
 * already prefers — an unclaimed column is a question in step 3, while a money
 * column taken into a dimension is money silently removed from the register.
 */
const MONEY_WORDS: readonly string[] = [
  "pay", "payment", "payments", "paid", "amount", "amounts", "value",
  "leave", "loading", "lump", "sum", "etp", "unused", "redundancy", "severance",
  "gratuity", "allowance", "allowances", "benefit", "benefits", "entitlement",
  "entitlements", "balance", "accrual", "accrued", "super", "superannuation",
  "tax", "gross", "net", "total", "indemnite", "indemnity", "solde",
  // Review PR 5.6: an earnings or deduction word, wherever it appears.
  "rate", "rates", "hours", "hrs", "bonus", "commission", "deduction",
  "deductions", "earnings", "reimbursement", "levy",
];

/**
 * Header rules, English and French, in the order they are tried.
 *
 * Termination comes before hire because "date de sortie" and "date d'entrée"
 * share "date", and a rule that matched "date" alone would claim both. FTE is
 * last because "taux" also appears in tax headers, so it needs the narrower
 * words to have failed first.
 *
 * Deliberately conservative: a suggestion the admin has to correct is worse
 * than no suggestion, because the mapping step is where they stop reading.
 */
const ROLE_RULES: readonly RoleRule[] = [
  { words: ["termination", "date"], role: { kind: "snapshotField", field: "termination_date" } },
  {
    words: ["termination"],
    unless: MONEY_WORDS,
    role: { kind: "snapshotField", field: "termination_date" },
  },
  { words: ["leaving", "date"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["leave", "date"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["exit", "date"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["end", "date"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["date", "sortie"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["date", "depart"], role: { kind: "snapshotField", field: "termination_date" } },
  { words: ["date", "fin"], role: { kind: "snapshotField", field: "termination_date" } },

  { words: ["hire", "date"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["hired"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["joining", "date"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["join", "date"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["start", "date"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["date", "embauche"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["date", "entree"], role: { kind: "snapshotField", field: "hire_date" } },
  { words: ["seniority", "date"], role: { kind: "snapshotField", field: "hire_date" } },

  /**
   * **Review PR 5.8: the pay date.** `docs/AU_PAYROLL_SPEC.md` section 4.2
   * starts the Payday Super clock on the day the employee is paid, so the
   * column has to be recognised rather than left for an admin to find in a
   * list of forty headings.
   *
   * After the hire and termination rules on purpose, and not before them: a
   * `Pay Period End Date` carries both `pay`+`date` and `end`+`date`, and
   * whichever rule is declared first claims it. The existing reading is the
   * one every register already got, so the new rules are declared where they
   * cannot change it.
   *
   * No `MONEY_WORDS` veto, although `pay`, `payment` and `paid` are all on
   * that list: the veto is for the broad **single-word** rules, and each of
   * these pairs a money word with `date` or `day`. A money column is not
   * called `Pay Date`.
   */
  { words: ["pay", "date"], role: { kind: "periodField", field: "pay_date" } },
  { words: ["payment", "date"], role: { kind: "periodField", field: "pay_date" } },
  { words: ["paid", "date"], role: { kind: "periodField", field: "pay_date" } },
  { words: ["pay", "day"], role: { kind: "periodField", field: "pay_date" } },
  { words: ["date", "paiement"], role: { kind: "periodField", field: "pay_date" } },

  { words: ["fte"], role: { kind: "snapshotField", field: "fte" } },
  { words: ["full", "time", "equivalent"], role: { kind: "snapshotField", field: "fte" } },
  /**
   * `ETP` is *équivalent temps plein* on a French register and an Employment
   * Termination Payment on an Australian one — a direct collision between two
   * country vocabularies on a three-letter token, and no word on the header
   * settles it. So this is the one place section 1's currency proxy genuinely
   * earns its keep: the rule is skipped for an Australian company and the
   * column falls through to the classifier, which reads it as termination pay.
   *
   * Unknown jurisdiction keeps the French reading, which is what it has always
   * done. `readFteColumn` refuses an Australian ETP's values anyway
   * (`fte_looks_like_percent`, `fte_out_of_range`), so the cost of being wrong
   * this way is a lost column rather than a wrong figure — the opposite of the
   * `termination` collision above.
   */
  { words: ["etp"], notForAustralia: true, role: { kind: "snapshotField", field: "fte" } },
  { words: ["taux", "activite"], role: { kind: "snapshotField", field: "fte" } },
  { words: ["taux", "occupation"], role: { kind: "snapshotField", field: "fte" } },

  { words: ["cost", "centre"], role: { kind: "dimension", name: "Cost Centre" } },
  { words: ["cost", "center"], role: { kind: "dimension", name: "Cost Centre" } },
  { words: ["centre", "cout"], role: { kind: "dimension", name: "Cost Centre" } },
  /**
   * Review PR 5.6: every one of these is a single common word that a pay item
   * can carry — `Site Allowance`, `Location Allowance`, `Branch Bonus`,
   * `Position Allowance`, `Grade Pay` — so each is vetoed by `MONEY_WORDS`.
   * `Site`, `Work Site`, `Site Name` and `Site Code` carry none and stay.
   */
  { words: ["location"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Location" } },
  { words: ["site"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Location" } },
  { words: ["branch"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Location" } },
  { words: ["agence"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Location" } },
  { words: ["job", "title"], role: { kind: "dimension", name: "Job Title" } },
  { words: ["position"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Job Title" } },
  { words: ["poste"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Job Title" } },
  { words: ["grade"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Grade" } },
  { words: ["echelon"], unless: MONEY_WORDS, role: { kind: "dimension", name: "Grade" } },
  { words: ["contract", "type"], role: { kind: "dimension", name: "Contract Type" } },
  { words: ["type", "contrat"], role: { kind: "dimension", name: "Contract Type" } },

  /**
   * The categorical text a US register carries beside the money
   * (`docs/US_PAYROLL_SPEC.md` section 5).
   *
   * All four held text and all four were classified as **money**: `FLSA Status`
   * and `Work State` were `uncategorised` and therefore carried toward gross,
   * and `Pay Frequency` ("Bi-weekly") and `Pay Type` ("Salary") were read as
   * `base_salary` by the bare-salary rule and stored as `Number(val) || 0` —
   * 0.00 of base pay against every employee, in the bridge, with one
   * zero-valued component per head for the anomaly detector to flag.
   *
   * A dimension rather than `ignore`, because each is a real reporting
   * dimension and a later PR reads `FLSA Status` for the exempt-overtime check
   * (U4 in `samples/us-biweekly-2025-2026/README.md`). `classify.ts` keeps them
   * out of the money as well, for the admin who maps one as a component anyway.
   */
  { words: ["flsa"], role: { kind: "dimension", name: "FLSA Status" } },
  // The same column under the name ADP and Paychex print. One dimension
  // name for both, so `flsaStatusOf` finds it whichever heading arrived.
  { words: ["exempt", "status"], role: { kind: "dimension", name: "FLSA Status" } },
  { words: ["work", "state"], role: { kind: "dimension", name: "Work State" } },
  { words: ["pay", "frequency"], role: { kind: "dimension", name: "Pay Frequency" } },
  { words: ["pay", "type"], role: { kind: "dimension", name: "Pay Type" } },
];

/**
 * Strips accents and punctuation so "Date d'entrée" and "DATE ENTREE" both
 * reach the same rule. Mirrors what `annual/classify.ts` does to a component
 * key, for the same reason.
 */
function normaliseHeader(header: string): string {
  return header
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * What the caller knows about the company, for the one rule that needs it.
 *
 * `australian` comes from `isAustralianCompany()` in `src/au/jurisdiction.ts`
 * and nowhere else — the proxy lives in one named predicate so that adding a
 * `country` column to `companies` later is a backfill rather than a rewrite.
 * Omitted means "unknown", and unknown keeps the pre-Australian behaviour.
 */
export interface ColumnRoleContext {
  australian?: boolean;
}

/**
 * Suggests what a register column records, from its header alone.
 *
 * Only a suggestion: the admin confirms it in the mapping step, which is why a
 * near-miss is left as pay rather than guessed at. Returns `null` for anything
 * no rule claims.
 */
export function suggestColumnRole(
  header: string,
  context: ColumnRoleContext = {},
): SuggestedRole | null {
  const normalised = normaliseHeader(header);
  if (normalised.length === 0) return null;
  const words = new Set(normalised.split(" "));
  for (const rule of ROLE_RULES) {
    if (rule.notForAustralia && context.australian === true) continue;
    if (!rule.words.every((word) => words.has(word))) continue;
    if (rule.unless?.some((word) => words.has(word))) continue;
    return rule.role;
  }
  return null;
}

/* ------------------------------- identities ------------------------------- */

/**
 * The five columns that are facts about the row rather than pay: who the
 * person is, and the register's own two totals.
 *
 * These are the `is*` booleans on a mapping, and they are the reason this
 * function exists. They were detected in **two** places with two different
 * vocabularies, and neither was shared with the classifier that already knew
 * the answer:
 *
 * - the upload wizard matched a table of six literal strings — `"Employee ID"`,
 *   `"Employee Name"`, `"Full Name"`, `"Department"`, `"Gross Salary"`,
 *   `"Net Salary"` — so `Gross Earnings` and `Net Pay` were not identities, and
 *   an Australian register imported with gross 0 and net 0 on every row;
 * - `@saas/ai`'s `ROLE_KEYS` matched a different, wider list that *would* have
 *   caught `Net Pay`, and was not the path the wizard used.
 *
 * One vocabulary now, and the gross/net half of it defers to
 * `totalColumnSide`, so the question "is this the gross column?" has exactly
 * one answer in this repo.
 */
export type IdentityRole =
  | "employee_id"
  | "employee_name"
  | "department"
  | "gross_salary"
  | "net_salary";

/**
 * Whole normalised headers, not word rules: an identifier is a short, closed
 * set of names, and a `words.has("name")` rule would claim `Fund Name` and
 * `Job Name`. `normaliseHeader` folds punctuation and accents, so
 * `Employee ID`, `employee_id` and `EMPLOYEE-ID` are one entry.
 */
const IDENTITY_HEADERS: Readonly<Record<string, IdentityRole>> = {
  id: "employee_id",
  code: "employee_id",
  "employee code": "employee_id",
  "staff code": "employee_id",
  "payroll code": "employee_id",
  "employee id": "employee_id",
  employeeid: "employee_id",
  "emp id": "employee_id",
  empid: "employee_id",
  "employee number": "employee_id",
  "employee no": "employee_id",
  "payroll id": "employee_id",
  "payroll number": "employee_id",
  "personnel no": "employee_id",
  "personnel number": "employee_id",
  "staff id": "employee_id",
  "staff number": "employee_id",

  "employee name": "employee_name",
  employeename: "employee_name",
  "full name": "employee_name",
  fullname: "employee_name",
  "staff name": "employee_name",

  department: "department",
  dept: "department",
  "department name": "department",
  "dept name": "department",
};

/**
 * Which identity a header states, or `null` when it states none.
 *
 * Order matters. A record role wins first — `Termination Date` must not be
 * read as a money total by a later rule — then the closed identifier set, then
 * the two register totals.
 *
 * `context` is passed through to `suggestColumnRole` so the Australian
 * vocabulary applies where it should; the identifier and total answers do not
 * depend on it.
 */
export function suggestIdentityRole(
  header: string,
  context: ColumnRoleContext = {},
): IdentityRole | null {
  const normalised = normaliseHeader(header);
  if (normalised.length === 0) return null;

  // An identifier is a closed set of exact names, so it wins outright — the
  // precedence step 9 documents, and the reason a company whose department
  // column is also a dimension name still gets its department.
  const identifier = IDENTITY_HEADERS[normalised];
  if (identifier) return identifier;

  // A date, an FTE or a dimension is not a total. The role rules claim those
  // first, or `Termination Date` could reach the money rules below and put a
  // nine-digit number on the gross line.
  if (suggestColumnRole(header, context) !== null) return null;

  const side = totalColumnSide(header);
  if (side === "gross") return "gross_salary";
  if (side === "net") return "net_salary";

  return null;
}
