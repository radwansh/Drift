import {
  openQuestionsFor,
  readColumnValues,
  unplacedQuestionsFor,
  isSnapshotField,
  type Category,
  type OpenQuestion,
  type SnapshotField,
} from "@saas/payroll-core";

/**
 * Which columns the upload wizard has to ask about, as a pure function.
 *
 * Review 3.2. This was a `useMemo` inside `upload-modal.tsx` testing
 * `ambiguityFor(m.mappedComponent)` and nothing else, which is why **an
 * unrecognised heading produced no question at all**: it was not on the
 * declared ambiguity list, so the wizard said nothing, the column was added to
 * gross, and the admin was shown per-row arithmetic errors about a file that
 * was correct. A different country or an unusual export will always produce
 * unknown columns, so the wizard needs a path for one even after 3.1 taught it
 * the US vocabulary.
 *
 * Out here rather than in the component for two reasons: it is the rule the
 * footer hint, the Next button and each row's panel all read, so one of them
 * cannot drift from the others; and it is testable without rendering, which is
 * what `test/upload-questions.test.ts` does against a real US header list.
 *
 * It must agree with `validateRows`, and it does so by construction — the same
 * two `payroll-core` functions decide which columns are asked about, and the
 * same `readColumnValues` reads the cells. The only thing added here is the
 * wizard's own exclusions: an identifier, a record role, an unmapped column,
 * an ignored column and a column the admin has just answered in this session.
 */

/** The parts of a mapping row this rule reads. */
export interface QuestionableColumn {
  sourceColumn: string;
  mappedComponent: string;
  isEmployeeId: boolean;
  isEmployeeName: boolean;
  isDepartment: boolean;
  isGrossSalary: boolean;
  isNetSalary: boolean;
  snapshotField?: SnapshotField | null;
  dimensionName?: string | null;
  /** The category chosen in this session, which is an answer like any other. */
  resolvedCategory?: Category | null;
}

export interface UploadQuestion extends OpenQuestion {
  /** The file column, so the question can be drawn on its own row. */
  sourceColumn: string;
}

export interface UploadQuestionsInput {
  columns: readonly QuestionableColumn[];
  /** The column's cells, keyed by `sourceColumn`, exactly as the file has them. */
  cells: Readonly<Record<string, readonly unknown[]>>;
  /** Categories this company has already saved, from `answeredComponents`. */
  answered?: Readonly<Record<string, Category>>;
  /** The register's currency minor units, for the totals. Defaults to 2. */
  decimals?: number;
}

/** A column that is a pay component rather than an identifier or a record. */
function isPayComponent(column: QuestionableColumn): boolean {
  return (
    !column.isEmployeeId &&
    !column.isEmployeeName &&
    !column.isDepartment &&
    !column.isGrossSalary &&
    !column.isNetSalary &&
    !isSnapshotField(column.snapshotField) &&
    !(column.dimensionName !== null && column.dimensionName !== undefined) &&
    column.mappedComponent !== "" &&
    column.mappedComponent !== "ignore" &&
    column.mappedComponent !== "__create__"
  );
}

export function uploadQuestions(input: UploadQuestionsInput): UploadQuestion[] {
  const answered = input.answered ?? {};
  const decimals = input.decimals ?? 2;
  const components = input.columns.filter(isPayComponent);

  /**
   * The first column mapped to each component, so a question lands on one row.
   * Two file columns can share a component key, and the answer is per key.
   */
  const rowFor = new Map<string, string>();
  const cellsFor = new Map<string, unknown[]>();
  for (const column of components) {
    if (!rowFor.has(column.mappedComponent)) {
      rowFor.set(column.mappedComponent, column.sourceColumn);
    }
    const cells = cellsFor.get(column.mappedComponent) ?? [];
    cells.push(...(input.cells[column.sourceColumn] ?? []));
    cellsFor.set(column.mappedComponent, cells);
  }

  // A category chosen on the row is an answer, and it suppresses the question
  // the same way a saved one does — so answering clears the row rather than
  // leaving it looking unanswered.
  const decided: Record<string, Category> = { ...answered };
  for (const column of components) {
    if (column.resolvedCategory) decided[column.mappedComponent] = column.resolvedCategory;
  }

  const keys = [...rowFor.keys()];
  const readings = keys.map((key) => ({
    componentKey: key,
    ...readColumnValues(cellsFor.get(key) ?? [], decimals),
  }));

  const questions: OpenQuestion[] = [
    ...openQuestionsFor(keys, decided),
    // A text column is not money, so it is not a category question: the file
    // says so, and the admin is told to record it as a dimension instead.
    ...unplacedQuestionsFor(
      readings.filter((reading) => !reading.isText),
      decided,
    ),
  ];

  return questions.map((question) => ({
    ...question,
    sourceColumn: rowFor.get(question.componentKey) ?? question.componentKey,
  }));
}
