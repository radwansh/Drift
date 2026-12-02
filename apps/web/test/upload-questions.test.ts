import { describe, it, expect } from "vitest";
import {
  uploadQuestions,
  type QuestionableColumn,
} from "@/components/payroll-periods/upload-questions";
import { suggestColumnRole, type Category } from "@saas/payroll-core";

/**
 * Review 3.2: which columns the upload wizard asks about.
 *
 * The rule used to be a `useMemo` in `upload-modal.tsx` testing
 * `ambiguityFor(mappedComponent)` and nothing else, so a column the classifier
 * could not place at all raised **no question**: it was added to gross, and the
 * admin met it as per-row arithmetic errors in step 4 blaming their own file.
 * There was nothing in the screen to answer.
 *
 * It is a pure function now, which is what makes this a test rather than a
 * render: the footer hint, the Next button's `disabled` and each row's panel all
 * read the same list, and the list is built from the two `payroll-core`
 * functions `validateRows` uses — so the wizard cannot ask about a column the
 * server would not, or stay silent about one it would.
 *
 * The header list is the first US register's, because that is the file the
 * review measured.
 */

/**
 * Annotated rather than `satisfies`, so the flags stay `boolean`: under
 * `satisfies` each is the literal `false` and no case below could set one.
 */
const BASE: Omit<QuestionableColumn, "sourceColumn"> = {
  mappedComponent: "",
  isEmployeeId: false,
  isEmployeeName: false,
  isDepartment: false,
  isGrossSalary: false,
  isNetSalary: false,
  snapshotField: null,
  dimensionName: null,
  resolvedCategory: null,
};

const US_HEADERS =
  "Employee ID,Employee Name,Department,Job Title,FLSA Status,Work State,Regular Hours,Overtime Hours,Regular Earnings,Overtime Earnings,Holiday Pay,PTO Pay,Bonus,Commission,Retro Pay,Gross Pay,Federal Income Tax,Employee Social Security,Employee Medicare,State Income Tax,401(k) Pre-Tax,Medical Pre-Tax,Dental Pre-Tax,Child Support,Net Pay,Employer Social Security,Employer Medicare,Employer FUTA,Employer SUTA,401(k) Employer Match,Employer Health Insurance,Hire Date,Termination Date".split(
    ",",
  );

/** One row of the first register, so every column has a real value under it. */
const US_ROW: Record<string, string> = {
  "Employee ID": "PO-0101",
  "Employee Name": "Caroline Whitaker",
  Department: "Executive",
  "Job Title": "Chief Executive Officer",
  "FLSA Status": "Exempt",
  "Work State": "IL",
  "Regular Hours": "72.00",
  "Overtime Hours": "0.00",
  "Regular Earnings": "9173.11",
  "Overtime Earnings": "0.00",
  "Holiday Pay": "1019.20",
  "PTO Pay": "0.00",
  Bonus: "0.00",
  Commission: "0.00",
  "Retro Pay": "0.00",
  "Gross Pay": "10192.31",
  "Federal Income Tax": "1852.26",
  "Employee Social Security": "617.91",
  "Employee Medicare": "144.51",
  "State Income Tax": "447.69",
  "401(k) Pre-Tax": "815.38",
  "Medical Pre-Tax": "212.00",
  "Dental Pre-Tax": "14.00",
  "Child Support": "0.00",
  "Net Pay": "6088.56",
  "Employer Social Security": "617.91",
  "Employer Medicare": "144.51",
  "Employer FUTA": "42.00",
  "Employer SUTA": "298.99",
  "401(k) Employer Match": "407.69",
  "Employer Health Insurance": "905.00",
  "Hire Date": "2014-03-03",
  "Termination Date": "",
};

/**
 * The mapping the modal builds: identity by hand, then `suggestColumnRole`,
 * then the column is a pay component — which is what `review-au-us.test.ts`
 * does on the server side, so the two measure the same customer.
 */
function usColumns(headers: readonly string[] = US_HEADERS): QuestionableColumn[] {
  const identity: Record<string, Partial<QuestionableColumn>> = {
    "Employee ID": { isEmployeeId: true },
    "Employee Name": { isEmployeeName: true },
    Department: { isDepartment: true },
    "Gross Pay": { isGrossSalary: true },
    "Net Pay": { isNetSalary: true },
  };

  return headers.map((header) => {
    const ident = identity[header];
    if (ident) return { ...BASE, ...ident, sourceColumn: header };
    const role = suggestColumnRole(header, { australian: false });
    if (role?.kind === "snapshotField") {
      return { ...BASE, sourceColumn: header, snapshotField: role.field };
    }
    if (role?.kind === "dimension") {
      return { ...BASE, sourceColumn: header, dimensionName: role.name };
    }
    return { ...BASE, sourceColumn: header, mappedComponent: header };
  });
}

/** Each column's cells, from one row unless a value is overridden. */
function usCells(
  row: Record<string, string> = US_ROW,
  headers: readonly string[] = US_HEADERS,
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const header of headers) out[header] = [row[header] ?? ""];
  return out;
}

function ask(
  columns: QuestionableColumn[],
  cells: Record<string, unknown[]>,
  answered: Record<string, Category> = {},
) {
  return uploadQuestions({ columns, cells, answered });
}

describe("the US register the review measured", () => {
  it("asks nothing, now that the classifier knows the vocabulary", () => {
    // PR 3.1's whole point, measured where the admin meets it: 33 columns, nine
    // of which were in no vocabulary at all, and not one question left.
    expect(ask(usColumns(), usCells())).toEqual([]);
  });

  it("asks about an unrecognised column, once, and only that one", () => {
    const headers = US_HEADERS.map((h) => (h === "Medical Pre-Tax" ? "Wellness Stipend" : h));
    const row = { ...US_ROW, "Wellness Stipend": US_ROW["Medical Pre-Tax"] ?? "0" };

    const questions = ask(usColumns(headers), usCells(row, headers));

    expect(questions.map((q) => q.componentKey)).toEqual(["Wellness Stipend"]);
    expect(questions[0]?.kind).toBe("unplaced");
    expect(questions[0]?.sourceColumn).toBe("Wellness Stipend");
  });

  it("offers the whole model, grouped, and the column's own figures", () => {
    const headers = US_HEADERS.map((h) => (h === "Medical Pre-Tax" ? "Wellness Stipend" : h));
    const row = { ...US_ROW, "Wellness Stipend": "212.00" };

    const question = ask(usColumns(headers), usCells(row, headers))[0];

    // Eleven categories across six groups: this is Clarivo admitting it cannot
    // read a heading, not a payroll question with two answers.
    expect(question?.candidates.length).toBeGreaterThan(2);
    expect(question?.candidates).toContain("base_salary");
    expect(question?.candidates).toContain("social_security_employer");
    expect(question?.candidates).toContain("ignore");
    // `uncategorised` is the state being left, not an answer.
    expect(question?.candidates).not.toContain("uncategorised");
    // The total and the sample values, so the admin can answer without
    // reopening the spreadsheet.
    expect(question?.total).toBe(212);
    expect(question?.samples).toEqual(["212.00"]);
  });
});

describe("the columns that are never a question", () => {
  /** Every exclusion, each as the kind of column a register actually carries. */
  const cases: [string, QuestionableColumn][] = [
    ["an employee id", { ...BASE, sourceColumn: "Code 9", isEmployeeId: true }],
    ["an employee name", { ...BASE, sourceColumn: "Code 9", isEmployeeName: true }],
    ["a department", { ...BASE, sourceColumn: "Code 9", isDepartment: true }],
    ["the gross column", { ...BASE, sourceColumn: "Code 9", isGrossSalary: true }],
    ["the net column", { ...BASE, sourceColumn: "Code 9", isNetSalary: true }],
    [
      "a hire date",
      { ...BASE, sourceColumn: "Code 9", snapshotField: "hire_date" },
    ],
    [
      "a reporting dimension",
      { ...BASE, sourceColumn: "Code 9", dimensionName: "Location" },
    ],
    ["an ignored column", { ...BASE, sourceColumn: "Code 9", mappedComponent: "ignore" }],
    ["an unmapped column", { ...BASE, sourceColumn: "Code 9", mappedComponent: "" }],
  ];

  it.each(cases)("does not ask about %s", (_label, column) => {
    // Each carries a real amount, so only the exclusion can be what silences it.
    expect(ask([column], { "Code 9": ["500.00"] })).toEqual([]);
  });

  it("does not ask about a pay item that was empty this period", () => {
    // A commission column on a bi-weekly cadence is blank in half the periods,
    // and a wizard that asked about twenty empty columns is a wizard that gets
    // switched off. Zero and blank both count as empty.
    const column = { ...BASE, sourceColumn: "Code 9", mappedComponent: "Code 9" };
    expect(ask([column], { "Code 9": ["0.00", "0", ""] })).toEqual([]);
    expect(ask([column], { "Code 9": ["", "", ""] })).toEqual([]);
  });

  it("asks as soon as that column carries an amount", () => {
    const column = { ...BASE, sourceColumn: "Code 9", mappedComponent: "Code 9" };
    expect(ask([column], { "Code 9": ["0.00", "0.00", "41.30"] })).toHaveLength(1);
  });

  it("does not ask about a column whose cells are text", () => {
    // The file settles it, so no vocabulary has to. `validateRows` reports it
    // as a text column and tells the admin to record it as a dimension — a
    // category question about "Bi-weekly" would be a question with no right
    // answer.
    const column = { ...BASE, sourceColumn: "Code 9", mappedComponent: "Code 9" };
    expect(ask([column], { "Code 9": ["Bi-weekly", "Bi-weekly"] })).toEqual([]);
  });

  it("does not ask about a column the classifier can place", () => {
    const column = {
      ...BASE,
      sourceColumn: "Regular Earnings",
      mappedComponent: "Regular Earnings",
    };
    expect(ask([column], { "Regular Earnings": ["9173.11"] })).toEqual([]);
  });

  it("does not ask about a total, a rate or a date mapped as a component", () => {
    // Each classifies as `ignore`, which is an answer: "not pay" is a placement
    // and not a gap.
    for (const key of ["Gross Pay", "Annual Salary", "Hire Date"]) {
      const column = { ...BASE, sourceColumn: key, mappedComponent: key };
      expect(ask([column], { [key]: ["12000.00"] }), key).toEqual([]);
    }
  });
});

describe("an answer stops the question", () => {
  const column = { ...BASE, sourceColumn: "Wellness Stipend", mappedComponent: "Wellness Stipend" };
  const cells = { "Wellness Stipend": ["212.00"] };

  it("stops when the company has saved one", () => {
    // `saveResolvedCategories` writes `component_categories` on import, and
    // `answeredComponents` is what the wizard reads back — so the next upload
    // does not ask again.
    expect(ask([column], cells, { "Wellness Stipend": "other_deduction" })).toEqual([]);
  });

  it("stops as soon as the admin picks one on the row", () => {
    expect(ask([{ ...column, resolvedCategory: "other_deduction" }], cells)).toEqual([]);
  });

  it("ignores an answer saved against a different column", () => {
    expect(ask([column], cells, { "Base Salary": "base_salary" })).toHaveLength(1);
  });

  it("asks again when the column is remapped to a name still nobody knows", () => {
    // The answer was saved against the old component key, and the key is what
    // carries a category — so it does not follow a remap. The modal clears
    // `resolvedCategory` on a remap for the same reason.
    const remapped = { ...column, mappedComponent: "Code 217" };
    expect(ask([remapped], cells, { "Wellness Stipend": "other_deduction" })).toHaveLength(1);
  });

  it("stops when the column is remapped to something the vocabulary knows", () => {
    // Renaming `Wellness Stipend` to `Wellness Allowance` in the dropdown is
    // itself the answer: the classifier places an allowance, so there is
    // nothing left to ask.
    const remapped = { ...column, mappedComponent: "Wellness Allowance" };
    expect(ask([remapped], cells)).toEqual([]);
  });
});

describe("two file columns mapped to one component", () => {
  it("asks once, on the first row, with both columns counted", () => {
    const columns: QuestionableColumn[] = [
      { ...BASE, sourceColumn: "Stipend A", mappedComponent: "Wellness Stipend" },
      { ...BASE, sourceColumn: "Stipend B", mappedComponent: "Wellness Stipend" },
    ];
    const questions = ask(columns, { "Stipend A": ["100.00"], "Stipend B": ["112.00"] });

    expect(questions).toHaveLength(1);
    expect(questions[0]?.sourceColumn).toBe("Stipend A");
    // The answer is per component key, so the total has to be the component's.
    expect(questions[0]?.total).toBe(212);
  });

  it("stays silent when neither column carries anything", () => {
    const columns: QuestionableColumn[] = [
      { ...BASE, sourceColumn: "Stipend A", mappedComponent: "Wellness Stipend" },
      { ...BASE, sourceColumn: "Stipend B", mappedComponent: "Wellness Stipend" },
    ];
    expect(ask(columns, { "Stipend A": ["0"], "Stipend B": [""] })).toEqual([]);
  });
});

describe("the ambiguity question that was already here", () => {
  it("still asks about a bare Maladie, with its own two candidates", () => {
    const column = { ...BASE, sourceColumn: "Maladie", mappedComponent: "Maladie" };
    const questions = ask([column], { Maladie: ["120.00"] });

    expect(questions).toHaveLength(1);
    expect(questions[0]?.kind).toBe("ambiguous");
    expect(questions[0]?.candidates).toEqual(["absence_deduction", "other_deduction"]);
    expect(questions[0]?.question).toContain("sick-leave");
  });

  it("asks about it even when the column is empty this period", () => {
    // The two kinds differ here, deliberately. An ambiguous column is a
    // question about the *register* — which report this pay item belongs in —
    // and it is answerable, and worth asking, whether or not anybody was paid
    // under it this fortnight. An unrecognised column with nothing in it is
    // just noise.
    const column = { ...BASE, sourceColumn: "Maladie", mappedComponent: "Maladie" };
    expect(ask([column], { Maladie: ["0"] })).toHaveLength(1);
  });

  it("asks each kind once when a register carries both", () => {
    const columns: QuestionableColumn[] = [
      { ...BASE, sourceColumn: "Maladie", mappedComponent: "Maladie" },
      { ...BASE, sourceColumn: "Wellness Stipend", mappedComponent: "Wellness Stipend" },
      { ...BASE, sourceColumn: "Base Salary", mappedComponent: "Base Salary" },
    ];
    const questions = ask(columns, {
      Maladie: ["120.00"],
      "Wellness Stipend": ["212.00"],
      "Base Salary": ["3000.00"],
    });

    expect(questions.map((q) => [q.componentKey, q.kind])).toEqual([
      ["Maladie", "ambiguous"],
      ["Wellness Stipend", "unplaced"],
    ]);
  });
});
