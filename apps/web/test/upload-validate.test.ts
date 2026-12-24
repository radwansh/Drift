import { describe, it, expect } from "vitest";
import { validateRows } from "@/server/upload/validate";

/**
 * Step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md — the upload half of the gate.
 *
 * A repeated employee ID was raised as a *warning*, so `validation.valid`
 * stayed true, `payrollPeriods.ingest` wrote the period and marked it `ready`,
 * and the duplicate rows then disappeared inside the comparison: one person
 * paid twice produced a dashboard reading "no change". The register is the
 * thing to fix, so the error belongs at the door.
 */
const COLUMNS = [
  { sourceColumn: "Employee ID", mappedComponent: "", isEmployeeId: true, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: false },
  { sourceColumn: "Gross", mappedComponent: "", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: true, isNetSalary: false },
  { sourceColumn: "Net", mappedComponent: "", isEmployeeId: false, isEmployeeName: false, isDepartment: false, isGrossSalary: false, isNetSalary: true },
];

const row = (id: string, gross: number, net: number) => ({
  "Employee ID": id,
  Gross: String(gross),
  Net: String(net),
});

describe("validateRows - a duplicate employee ID is an error, not a warning", () => {
  it("refuses a register that pays one ID twice", () => {
    const result = validateRows(
      [row("E001", 5000, 5000), row("E001", 5000, 5000)],
      COLUMNS,
    );

    expect(
      result.valid,
      "a register that pays one employee ID twice must not be importable",
    ).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.severity).toBe("error");
    expect(result.errors[0]?.message).toBe("Duplicate employee ID E001: also on row 2");
    // Row 3 of the file: the header is row 1, so the second data row is 3.
    expect(result.errors[0]?.row).toBe(3);
    expect(result.warnings).toHaveLength(0);
  });

  it("reports the third occurrence as well, against the first row that held the ID", () => {
    const result = validateRows(
      [row("E001", 5000, 5000), row("E001", 5000, 5000), row("E001", 5000, 5000)],
      COLUMNS,
    );

    expect(
      result.valid,
      "a register that pays one employee ID three times must not be importable",
    ).toBe(false);
    expect(result.errors.map((e) => e.row)).toEqual([3, 4]);
    for (const e of result.errors) {
      expect(e.message).toBe("Duplicate employee ID E001: also on row 2");
    }
  });

  it("still totals the rows it refuses, so the figure at stake is visible", () => {
    // 5,000 + 5,000 = 10,000 gross presented; the first-row-only reading that
    // used to reach the dashboard was 5,000.
    const result = validateRows(
      [row("E001", 5000, 4500), row("E001", 5000, 4500)],
      COLUMNS,
    );
    expect(result.totalGross).toBe(10_000);
    expect(result.totalNet).toBe(9000);
    expect(result.employeeCount).toBe(2);
  });

  it("accepts a register whose IDs are unique", () => {
    const result = validateRows(
      [row("E001", 5000, 4500), row("E002", 3000, 2700), row("E003", 4000, 3600)],
      COLUMNS,
    );

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.totalGross).toBe(12_000);
    expect(result.totalNet).toBe(10_800);
  });

  it("leaves a missing ID as its own error rather than a duplicate", () => {
    const result = validateRows([row("", 5000, 4500), row("E002", 3000, 2700)], COLUMNS);

    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toBe("Missing employee ID");
  });

  it("refuses a negative net, which step 4 promoted from a warning", () => {
    // This was pinned the other way by step 2, which raised the duplicate check
    // to an error and said a negative net was "step 4's business, and it still
    // lets the upload through". Step 4 is check 4 of its own list — net ≥ 0 —
    // so it is an error now. Nobody is paid a negative amount, and a register
    // that says so is the thing to correct.
    const result = validateRows([row("E001", 5000, -100)], COLUMNS);

    expect(result.valid).toBe(false);
    // The row number comes with it: the admin is looking at a spreadsheet.
    expect(result.errors.map((e) => e.message)).toEqual(["E001 (row 2): net is -100.00."]);
    // The old row-level warning is still raised beside it, unchanged.
    expect(result.warnings.map((w) => w.message)).toEqual(["Negative net salary value"]);
  });
});

/**
 * **The register's own total columns have to be mapped.**
 *
 * An Australian construction register names its totals `Gross Earnings` and
 * `Net Pay`. The upload wizard recognised gross and net from a table of six
 * literal strings, so neither was flagged; `processUpload` stores
 * `grossMapping ? … : 0`; and every gross and net check in `validateRows` sits
 * inside `if (grossMapping)`. The file imported with no errors at all, 1,084
 * rows deep, with gross 0 and net 0 on every one of them.
 */
const col = (sourceColumn: string, over: Partial<Record<string, unknown>> = {}) => ({
  sourceColumn,
  mappedComponent: "",
  isEmployeeId: false,
  isEmployeeName: false,
  isDepartment: false,
  isGrossSalary: false,
  isNetSalary: false,
  ...over,
});

// Balanced to the cent, as a real register is: the earnings add up to
// Gross Earnings, and gross minus PAYG equals Net Pay. An unbalanced fixture
// would be refused by the reconciliation gate instead, which is a different
// test.
const AU_ROW = {
  "Employee ID": "TW-100001",
  "Base Pay": "8913.43",
  "Overtime (1.5x)": "1588.87",
  "Gross Earnings": "10502.30",
  "PAYG Withholding": "2593.00",
  "Net Pay": "7909.30",
};

describe("validateRows - an unmapped total column is refused", () => {
  const auColumns = (over: { gross?: boolean; net?: boolean } = {}) => [
    col("Employee ID", { isEmployeeId: true }),
    col("Base Pay", { mappedComponent: "base_salary" }),
    col("Overtime (1.5x)", { mappedComponent: "overtime" }),
    col("Gross Earnings", over.gross ? { isGrossSalary: true } : { mappedComponent: "ignore" }),
    col("PAYG Withholding", { mappedComponent: "income_tax" }),
    col("Net Pay", over.net ? { isNetSalary: true } : { mappedComponent: "ignore" }),
  ];

  it("refuses the register that started this, naming both columns", () => {
    const result = validateRows([AU_ROW], auColumns());

    expect(result.valid, "a register with its totals unmapped must not import").toBe(false);

    const messages = result.errors.map((e) => e.message);
    expect(messages.some((m) => m.includes("Gross Earnings") && m.includes("gross pay"))).toBe(true);
    expect(messages.some((m) => m.includes("Net Pay") && m.includes("net pay"))).toBe(true);
  });

  it("names the column rather than describing the problem in the abstract", () => {
    const result = validateRows([AU_ROW], auColumns({ net: true }));
    const error = result.errors.find((e) => e.column === "Gross Earnings");

    expect(error).toBeDefined();
    expect(error?.severity).toBe("error");
    // The admin has to know which of forty headings to go and map.
    expect(error?.message).toContain("Gross Earnings");
  });

  it("accepts the same register once both are mapped", () => {
    const result = validateRows([AU_ROW], auColumns({ gross: true, net: true }));

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.totalGross).toBeCloseTo(10502.3, 2);
    expect(result.totalNet).toBeCloseTo(7909.3, 2);
  });

  /**
   * A register of components with no total line is a real shape, and refusing
   * it would block an admin who has nothing to map. Still said out loud,
   * because every figure built on gross or net will be zero.
   */
  it("warns rather than refuses when the file has no total column to map", () => {
    const result = validateRows(
      [{ "Employee ID": "E1", "Base Pay": "1000" }],
      [col("Employee ID", { isEmployeeId: true }), col("Base Pay", { mappedComponent: "base_salary" })],
    );

    expect(result.valid, "a register with no total column at all is still importable").toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings.filter((w) => w.message.includes("gross pay"))).toHaveLength(1);
    expect(result.warnings.filter((w) => w.message.includes("net pay"))).toHaveLength(1);
  });

  /**
   * The reconciliation gate is skipped when either identity is missing, which
   * is why the identity gate has to be an error: with both switched off there
   * was nothing left to catch the register.
   */
  it("does not silently report a clean reconciliation when the totals are missing", () => {
    const result = validateRows([AU_ROW], auColumns());

    expect(result.reconciliation, "no identities means no reconciliation to report").toBeNull();
    expect(result.valid).toBe(false);
  });
});
