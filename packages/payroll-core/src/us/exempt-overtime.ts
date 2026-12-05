import { classifyComponent } from "../annual/classify";
import type { Category } from "../annual/types";

/**
 * **Overtime paid to an employee marked Exempt** (review PR 5.5).
 *
 * PO-0106 is FLSA **Exempt** and was paid overtime of 1,104.48 in each of the
 * three periods ending 3, 17 and 31 October 2026: 3,313.44 in all. Paying
 * overtime to an exempt employee is **allowed** — 29 CFR 541.604(a) lets an
 * employer pay extra compensation above the guaranteed salary without losing
 * the exemption — so this is never an error and never blocks an upload. It is
 * still worth a look, because it usually means the FLSA status or the pay item
 * is wrong, and until now the register said "Exempt" in a column nothing read.
 *
 * **The rule gates itself on the register, not on the country.** An FLSA status
 * is a US concept and no other register carries one, so a company predicate in
 * front of this would buy nothing and add a gate that can be wrong — the same
 * reasoning that keeps the Australian vocabulary ungated (`au/jurisdiction.ts`).
 * A company with no FLSA column mapped gets no findings, whatever its country
 * says. There is deliberately **no Australian version**: the equivalent
 * question there is about award entitlements, which a register cannot answer.
 */

/** The three answers, and "unknown" is one of them rather than a default. */
export type FlsaStatus = "exempt" | "non_exempt" | "unknown";

/**
 * Whether a dimension holds an FLSA status.
 *
 * Matched on the **name** rather than on an exact string, because the name
 * reaching this function is whatever the admin accepted in the wizard:
 * `suggestColumnRole` proposes `FLSA Status` for a header containing `flsa`,
 * and an admin may type `Exempt Status` or `FLSA Classification` instead.
 */
function isFlsaDimension(name: string): boolean {
  const text = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return /\bflsa\b/.test(text) || /\bexempt\b/.test(text);
}

/**
 * `"Exempt"`, `"Non-Exempt"`, `"NONEXEMPT"`, `"N/A"` → the three values.
 *
 * **Non-exempt is tested first**, because every spelling of it contains the
 * word "exempt": a prefix test in the other order reads `Non-exempt` as exempt
 * and flags the whole hourly workforce.
 */
export function normaliseFlsaStatus(value: string | null | undefined): FlsaStatus {
  if (value === null || value === undefined) return "unknown";
  const text = value.toLowerCase().replace(/[^a-z]+/g, " ").trim();
  if (text.length === 0) return "unknown";
  if (/\bnon\s*exempt\b/.test(text) || text === "non" || text === "nonexempt") return "non_exempt";
  if (/\bexempt\b/.test(text)) return "exempt";
  if (text === "hourly") return "non_exempt";
  if (text === "salary" || text === "salaried") return "unknown";
  return "unknown";
}

/**
 * The FLSA status on a row's dimensions, or `unknown`.
 *
 * **`Pay Type` is not this.** It holds `Salary` or `Hourly`, and salaried
 * non-exempt staff are owed overtime: reading it as an exemption would flag
 * every salaried employee who worked an extra hour and miss the one case this
 * rule exists for. `suggestColumnRole` keeps the two as separate dimensions for
 * that reason, and `salary` here answers `unknown` rather than `exempt` even if
 * somebody maps that column as the FLSA one.
 */
export function flsaStatusOf(
  dimensions: Readonly<Record<string, string>> | undefined,
): FlsaStatus {
  if (!dimensions) return "unknown";
  for (const [name, value] of Object.entries(dimensions)) {
    if (!isFlsaDimension(name)) continue;
    const status = normaliseFlsaStatus(value);
    if (status !== "unknown") return status;
  }
  return "unknown";
}

/** What the rule needs from a row, and nothing more, so a test can pass a literal. */
export interface ExemptOvertimeRow {
  /** `employee_snapshots.dimensions`, as the register's own names and values. */
  dimensions?: Readonly<Record<string, string>>;
  /** Component totals as the register names them. Null and absent are the same. */
  components: Readonly<Record<string, number | null | undefined>>;
}

export interface ExemptOvertimeOptions {
  /**
   * The company's own answer for what a component is, falling back to the
   * built-in vocabulary — the `saved ?? classifyComponent` order every other
   * engine in this package uses.
   */
  categoryOf?: (componentKey: string) => Category;
  /**
   * How to print an amount. Injected, because `payroll-core` has no currency.
   * The default is the two-decimal grouping the detector's own messages use,
   * and this is the hook PR 7.2 extends to the rest of them.
   */
  formatMoney?: (amount: number) => string;
}

export interface ExemptOvertimeFinding {
  /** The overtime total for the period, as the register paid it. */
  overtime: number;
  /** The component keys that made it up, so a caller can name them. */
  overtimeKeys: string[];
  /** The sentence, with the amount formatted. */
  description: string;
}

function defaultMoney(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * The finding for one row in one period, or `null` when the rule does not fire.
 *
 * **Positive overtime only.** A negative figure is a reversal of overtime paid
 * in error, which is the correction rather than the thing to look at — and
 * "Overtime of USD -1,104.48 paid to an employee marked Exempt" would read as
 * an accusation about the fix.
 */
export function detectExemptOvertime(
  row: ExemptOvertimeRow,
  options: ExemptOvertimeOptions = {},
): ExemptOvertimeFinding | null {
  if (flsaStatusOf(row.dimensions) !== "exempt") return null;

  const categoryOf = options.categoryOf ?? classifyComponent;
  const money = options.formatMoney ?? defaultMoney;

  let overtime = 0;
  const overtimeKeys: string[] = [];

  for (const [key, raw] of Object.entries(row.components)) {
    const value = raw ?? 0;
    if (value === 0) continue;
    if (categoryOf(key) !== "overtime") continue;
    overtime += value;
    overtimeKeys.push(key);
  }

  if (overtime <= 0) return null;

  return {
    overtime,
    overtimeKeys,
    description:
      `Overtime of ${money(overtime)} paid to an employee marked Exempt. ` +
      "This is allowed, but check the FLSA status and the pay item.",
  };
}
