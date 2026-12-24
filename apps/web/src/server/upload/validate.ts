import {
  reconcileRegister,
  runPaydaySuperCheck,
  runUsStatutoryCheck,
  checkControlTotals,
  describeBreach,
  openQuestionsFor,
  unplacedQuestionsFor,
  readColumnValues,
  readDateColumn,
  detectPaidAfterTermination,
  detectExemptOvertime,
  classifyComponent,
  totalColumnSide,
  minorUnits,
  isSnapshotField,
  isPeriodField,
  CATEGORY_LABELS,
  type Category,
  type ColumnValueReading,
  type JurisdictionCompany,
  type OpenQuestion,
  type PaydaySuperReport,
  type ReconcileRow,
  type TerminationPayFinding,
  type ExemptOvertimeFinding,
  type ReconciliationReport,
  type ControlTotals,
  type ControlTotalCheck,
  type UsStatutoryReport,
  type UsYearToDate,
} from "@saas/payroll-core";
import { formatMoney } from "@/components/annual/annual-utils";

interface Mapping {
  sourceColumn: string;
  mappedComponent: string;
  isEmployeeId: boolean;
  isEmployeeName: boolean;
  isDepartment: boolean;
  isGrossSalary: boolean;
  isNetSalary: boolean;
  /** Step 9: a column recorded as a date, an FTE or a dimension is not money. */
  snapshotField?: string | null;
  dimensionName?: string | null;
  /** Review PR 5.8: a column holding the period's pay date is not money. */
  periodField?: string | null;
}

interface ValidationError {
  row?: number;
  column?: string;
  message: string;
  severity: "error" | "warning";
}

interface ValidationResult {
  valid: boolean;
  totalRows: number;
  errors: ValidationError[];
  warnings: ValidationError[];
  totalGross: number;
  totalNet: number;
  employeeCount: number;
  detectedCurrency: string | null;
  /**
   * Step 4: the reconciliation, for the wizard's Data check panel. Present
   * whenever both a gross and a net column are mapped; `null` when they are
   * not, because neither identity can be stated without them.
   */
  reconciliation: ReconciliationReport | null;
  /** Lines where the admin's stated total disagrees with the computed one. */
  controlTotals: ControlTotalCheck[];
  /** Which control lines the admin left blank. Absence is not agreement. */
  controlTotalsMissing: ("gross" | "net")[];
  /**
   * Columns nobody has answered, of both kinds (`OpenQuestion.kind`).
   *
   * Step 11b's `ambiguous` question is also an **error**, so the import is
   * blocked until one is chosen — the question has to be answered *before* the
   * data carries the ambiguity.
   *
   * Review 3.2's `unplaced` question is a **warning**, which is the same
   * distinction `unplacedColumns` has always drawn: "your register does not add
   * up" stops an upload and "Clarivo cannot read this heading" does not, or the
   * gate would refuse the first real register from any country whose vocabulary
   * is not in yet. What changes is that there is now a question to answer —
   * before, such a column produced **no question at all**, was counted toward
   * gross, and the admin was shown per-row arithmetic errors blaming their file.
   */
  openQuestions: OpenQuestion[];
  /**
   * Mapped component columns whose cells are text rather than numbers.
   *
   * `Pay Frequency` holds "Bi-weekly" and the upload writes a component as
   * `Number(val) || 0`, so it would store 0.00 against every employee. Reported
   * so the admin can record it as a dimension or ignore it, and excluded from
   * the money here either way.
   */
  textColumns: string[];
  /**
   * The Payday Super check (`docs/AU_PAYROLL_SPEC.md` section 7), or `null`
   * when the caller did not supply the company and the period it needs.
   *
   * **Never an error.** A finding here says what the register shows, not that
   * anybody breached anything (spec 8), so it cannot block an upload — the
   * figures are the employer's own and refusing their file over the ATO's 12%
   * would be refusing it over a conclusion Clarivo is not entitled to draw.
   * The headline and any wrong-jurisdiction notice go in `warnings`.
   */
  paydaySuper: PaydaySuperReport | null;
  /**
   * Rows paid in a period that **begins after** their termination date
   * (review PR 5.2).
   *
   * **Never an error**, for the same reason the Payday Super report is not:
   * it says what the register shows. US PO-0218 was paid for 80 hours in the
   * fortnight after his termination date and for 72 in the one after that,
   * and the admin should see that before the period lands rather than find it
   * in a comparison a week later — but the file is still theirs to upload.
   *
   * Empty when no termination-date column is mapped, or when the caller sent
   * no period: the rule needs both, and guessing either is how a final pay
   * gets reported as an overpayment.
   */
  paidAfterTermination: PaidAfterTerminationRow[];
  /**
   * Rows marked FLSA Exempt that carry overtime (review PR 5.5).
   *
   * **Never an error**: 29 CFR 541.604(a) allows an exempt employee to be
   * paid extra compensation above the guaranteed salary without losing the
   * exemption. It is still worth a look, because it usually means the FLSA
   * status or the pay item is wrong, and PO-0106's three October periods
   * carried 1,104.48 each in a column nothing read.
   *
   * Empty when no FLSA column is mapped, which is every non-US register.
   */
  exemptOvertime: ExemptOvertimeRow[];
  /**
   * The US statutory checks (review PR 5.3): the Social Security wage base
   * both sides, the 402(g) deferral limit and Additional Medicare.
   *
   * `null` when the caller did not supply the company and the period, exactly
   * as `paydaySuper` is — and for the same reason: guessing a jurisdiction is
   * the one thing the spec says not to do quietly.
   *
   * **Never an error.** Every figure in it says what the uploaded registers
   * show, not that anybody under-withheld (US spec 8), so it cannot block an
   * upload. A finding that PO-0101's Social Security is 3,979.60 past the 2026
   * maximum is the employer's own figure, and refusing their file over it
   * would be refusing it over a conclusion Clarivo is not entitled to draw.
   */
  usStatutory: UsStatutoryReport | null;
}

export interface ExemptOvertimeRow extends ExemptOvertimeFinding {
  /** The register's own employee id, or `row N` when none is mapped. */
  employeeId: string;
  /** The spreadsheet row, counting the header, as every other warning does. */
  row: number;
}

export interface PaidAfterTerminationRow extends TerminationPayFinding {
  /** The register's own employee id, or `row N` when none is mapped. */
  employeeId: string;
  /** The spreadsheet row, counting the header, as every other warning does. */
  row: number;
}

export interface ValidateOptions {
  /** The currency's minor units decide the tolerance. Defaults to 2. */
  currencyCode?: string | null;
  /** What the admin says the register's own export totalled. */
  controlTotals?: ControlTotals;
  /**
   * Step 11b: categories already decided for this company, from
   * `component_categories` plus whatever the admin just chose in the wizard. A
   * decided column is not asked about again.
   *
   * Passed in rather than read here, because this function is pure and sync and
   * the saved answers live in Postgres. The router that has `ctx.db` merges the
   * two before calling.
   */
  answeredCategories?: Readonly<Record<string, Category>>;
  /**
   * The **company's** currency, and the period being uploaded, for the Payday
   * Super check.
   *
   * Separate from `currencyCode` above on purpose, and section 1.2 is why:
   * `currencyCode` here is the period's, which `payroll_periods.currency_code`
   * stores and which can disagree with the company's — `annual/warnings.ts`
   * already reports mixed currency across periods. The jurisdiction proxy is
   * the **company's**, because a per-period read would turn the check on and
   * off between periods of one year.
   *
   * Absent means the check does not run and `paydaySuper` is `null`. It is not
   * defaulted here: guessing a jurisdiction is the one thing section 1 says not
   * to do quietly.
   */
  paydaySuper?: {
    company: JurisdictionCompany;
    period: { start: string; end: string };
  };
  /**
   * The period being uploaded, for every check that compares a date on a row
   * with the window it was paid in (review PR 5.2).
   *
   * Separate from `paydaySuper.period`, which gates on jurisdiction as well:
   * being paid after a termination date is not an Australian question, and a
   * US register is where it was found. Absent, the check does not run.
   */
  period?: { start: string; end: string };
  /**
   * The company, the period and the year-to-date figures the US statutory
   * checks need (review PR 5.3).
   *
   * Separate from `paydaySuper` rather than folded into one "jurisdiction"
   * option, because the two need different things: the Payday Super check is a
   * single-period question, and every US limit is annual, so this one carries
   * what the periods already uploaded add up to. `server/us-statutory.ts`
   * reads those in the one query the review asks for; the figures are passed in
   * because `validateRows` is pure and sync and they live in Postgres.
   *
   * `priorYearToDate` absent means Clarivo holds no earlier period of the year,
   * which is a fact about the data rather than a reason to skip the check —
   * `uploadedPeriods` is what makes the resulting total an "at least".
   */
  usStatutory?: {
    company: JurisdictionCompany;
    period: { start: string; end: string };
    priorYearToDate?: Readonly<Record<string, UsYearToDate>>;
    uploadedPeriods?: readonly { start: string; end: string }[];
  };
}

export function validateRows(
  rows: Record<string, unknown>[],
  mappings: Mapping[],
  options: ValidateOptions = {},
): ValidationResult {
  const errors: ValidationError[] = [];
  const warnings: ValidationError[] = [];
  /** First file row that held each employee ID, so a repeat can name its pair. */
  const employeeIdRows = new Map<string, number>();
  let totalGross = 0;
  let totalNet = 0;
  let employeeCount = 0;

  const empIdMapping = mappings.find((m) => m.isEmployeeId);
  const grossMapping = mappings.find((m) => m.isGrossSalary);
  const netMapping = mappings.find((m) => m.isNetSalary);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2;

    if (empIdMapping) {
      const empId = row[empIdMapping.sourceColumn];
      if (empId === null || empId === undefined || String(empId).trim() === "") {
        errors.push({
          row: rowNum,
          column: empIdMapping.sourceColumn,
          message: "Missing employee ID",
          severity: "error",
        });
      } else {
        const idStr = String(empId).trim();
        const firstRow = employeeIdRows.get(idStr);
        if (firstRow !== undefined) {
          // An error, not a warning (step 2 of docs/PAYROLL_AUDIT_FIX_PLAN.md).
          // As a warning the upload completed and the period was marked
          // `ready` with both rows in it; the comparison then kept the first
          // row per ID and dropped the rest, so one person paid twice produced
          // a dashboard reading "no change" with no flag of any kind. The
          // register is what has to be corrected, so the gate is at the door.
          // The first row holding the ID is named because that is the pair the
          // payroll admin has to look at.
          errors.push({
            row: rowNum,
            column: empIdMapping.sourceColumn,
            message: `Duplicate employee ID ${idStr}: also on row ${firstRow}`,
            severity: "error",
          });
        } else {
          employeeIdRows.set(idStr, rowNum);
        }
      }
    }

    if (grossMapping) {
      const gross = row[grossMapping.sourceColumn];
      const grossNum = parseNumeric(gross);
      if (grossNum === null) {
        errors.push({
          row: rowNum,
          column: grossMapping.sourceColumn,
          message: "Invalid or missing gross salary value",
          severity: "error",
        });
      } else {
        totalGross += grossNum;
        if (grossNum < 0) {
          warnings.push({
            row: rowNum,
            column: grossMapping.sourceColumn,
            message: "Negative gross salary value",
            severity: "warning",
          });
        }
      }
    }

    if (netMapping) {
      const net = row[netMapping.sourceColumn];
      const netNum = parseNumeric(net);
      if (netNum === null) {
        errors.push({
          row: rowNum,
          column: netMapping.sourceColumn,
          message: "Invalid or missing net salary value",
          severity: "error",
        });
      } else {
        totalNet += netNum;
        if (netNum < 0) {
          warnings.push({
            row: rowNum,
            column: netMapping.sourceColumn,
            message: "Negative net salary value",
            severity: "warning",
          });
        }
      }
    }

    employeeCount++;
  }

  const currencyCandidates = new Set<string>();
  for (const row of rows) {
    for (const mapping of mappings) {
      if (mapping.mappedComponent === "currency" || mapping.sourceColumn.toLowerCase().includes("currency")) {
        const val = row[mapping.sourceColumn];
        if (val && typeof val === "string" && val.length === 3) {
          currencyCandidates.add(val.toUpperCase());
        }
      }
    }
  }

  const detectedCurrency =
    currencyCandidates.size === 1 ? (currencyCandidates.values().next().value ?? null) : null;

  /**
   * Step 4: the reconciliation gate.
   *
   * The two sums that define a correct register were computed nowhere, so
   * `samples/payroll_july_2026.csv` — 520.00 out across three rows — imported
   * cleanly, built a dashboard and had an AI narrative written about it.
   *
   * A breach is an **error**, which is what makes this a gate rather than a
   * report: `payrollPeriods.ingest` refuses on `valid: false`, so a failing
   * register never becomes a period at all, rather than becoming one that is
   * flagged afterwards. The tolerance is the currency's own minor unit, from
   * the register's detected currency where it has one.
   *
   * An unplaced column is a **warning**: "your register does not add up" and
   * "Clarivo does not know what this column is" are different problems, and
   * `samples/2025` carries such a column deliberately.
   */
  const decimals = minorUnits(detectedCurrency ?? options.currencyCode);

  /**
   * Columns that hold text, found from the values rather than from the header.
   *
   * `classify.ts` knows the headings it has met (`Pay Frequency`, `FLSA
   * Status`, a cost centre code); this catches the ones it has not, because the
   * cells settle it and no vocabulary has to. A column with at least one
   * non-blank cell and not one readable number is not money, and it is excluded
   * from both identities below — summing `Number("Bi-weekly") || 0` across a
   * register is 0.00 per head on the earnings side.
   */
  const componentMappings = mappings.filter(isComponentMapping);
  /** One reading per mapped component key, summed across every file column. */
  const readings = readComponentColumns(rows, componentMappings, decimals);
  const textColumns = [...readings]
    .filter(([, reading]) => reading.isText)
    .map(([componentKey]) => componentKey);
  const textColumnSet = new Set(textColumns);

  for (const componentKey of textColumns) {
    const samples = readings.get(componentKey)?.samples ?? [];
    warnings.push({
      column: componentKey,
      message:
        `${componentKey} holds text (${samples.map((v) => `"${v}"`).join(", ")}), not amounts, ` +
        `so it is not counted as money. Record it as a reporting dimension, or ignore it.`,
      severity: "warning",
    });
  }

  /**
   * Both identities or no reconciliation: the two sums are statements *about*
   * gross and net, so there is nothing to state without them.
   *
   * This skip is safe **only because the identity gate below makes an unmapped
   * total column an error**, so a register that has a gross column and did not
   * map it never reaches here. Before that gate it was the hole in the floor:
   * the one check that would catch an unmapped gross was switched off by the
   * unmapped gross, the panel said "Not checked", and a register imported with
   * gross 0 on every row. Do not relax the gate and leave this as it is.
   */
  const registerRows =
    grossMapping && netMapping
      ? reconcileRows(rows, mappings, grossMapping, netMapping, textColumnSet)
      : null;
  const reconciliation = registerRows
    ? reconcileRegister({
        rows: registerRows,
        decimals,
        rowNumbers: employeeIdRows,
        // Step 11b: an answered column sits on the side the admin said, here
        // as on the dashboard. Without this the gate would keep reading a
        // just-answered column as unplaced.
        answeredCategories: options.answeredCategories,
      })
    : null;

  /**
   * **Paid after the termination date** (review PR 5.2), before the period
   * lands rather than after.
   *
   * The rule is `termination-pay.ts`'s, so this says exactly what the
   * comparison and the Employee File say about the same row. The amount goes
   * through the same `formatMoney` the screens use, so the admin reads
   * "USD 2,358.98" here and on every other surface.
   *
   * It rides on `registerRows`, which needs a gross and a net column — the
   * same pair the reconciliation needs, and the upload has nothing to check
   * without them.
   */
  const paidAfterTermination: PaidAfterTerminationRow[] = [];
  const terminationMapping = mappings.find((m) => m.snapshotField === "termination_date");
  if (options.period && terminationMapping && registerRows) {
    const dates = readDateColumn(
      rows.map((row) => row[terminationMapping.sourceColumn]),
    ).values;
    const money = (amount: number) => formatMoney(amount, options.currencyCode ?? "USD");

    for (const [index, register] of registerRows.entries()) {
      const finding = detectPaidAfterTermination(
        {
          grossSalary: register.gross,
          terminationDate: dates[index] ?? null,
          components: register.components,
        },
        options.period,
        { formatMoney: money },
      );
      if (finding === null) continue;

      paidAfterTermination.push({
        ...finding,
        employeeId: register.employeeId,
        row: index + 2,
      });
      warnings.push({
        row: index + 2,
        message: `${register.employeeId}: ${finding.description}`,
        severity: "warning",
      });
    }
  }

  /**
   * **Overtime on a row marked Exempt** (review PR 5.5), before the period
   * lands rather than after.
   *
   * The rule is `us/exempt-overtime.ts`'s, so this says exactly what the
   * comparison and the Employee File say about the same row. It gates itself
   * on an FLSA column being mapped, so there is nothing to skip for a
   * register that carries none.
   */
  const exemptOvertime: ExemptOvertimeRow[] = [];
  // Every dimension, not a guess at which one is the FLSA column:
  // `flsaStatusOf` matches on the name the admin accepted, which may be
  // `Exempt Status` or `FLSA Classification` rather than the proposed one.
  const dimensionMappings = mappings.filter(
    (m) => m.dimensionName !== null && m.dimensionName !== undefined && m.dimensionName.trim().length > 0,
  );
  if (registerRows && dimensionMappings.length > 0) {
    const money = (amount: number) => formatMoney(amount, options.currencyCode ?? "USD");
    // The admin's answer first, the built-in vocabulary second — the
    // `saved ?? classifyComponent` order every other engine uses.
    const categoryOf = (key: string): Category =>
      options.answeredCategories?.[key] ?? classifyComponent(key);

    for (const [index, register] of registerRows.entries()) {
      const source = rows[index];
      if (source === undefined) continue;

      const dimensions: Record<string, string> = {};
      for (const m of dimensionMappings) {
        const value = source[m.sourceColumn];
        if (value === null || value === undefined) continue;
        dimensions[m.dimensionName!.trim()] = String(value).trim();
      }

      const finding = detectExemptOvertime(
        { dimensions, components: register.components },
        { categoryOf, formatMoney: money },
      );
      if (finding === null) continue;

      exemptOvertime.push({ ...finding, employeeId: register.employeeId, row: index + 2 });
      warnings.push({
        row: index + 2,
        message: `${register.employeeId}: ${finding.description}`,
        severity: "warning",
      });
    }
  }

  /**
   * Review 3.2, point 4: while a money column is unplaced, the arithmetic is
   * **not checkable**, so it is not reported as wrong.
   *
   * This is what the first US register ran into. Nine standard Gusto headings
   * were in no vocabulary, so each was carried toward gross as an unplaced
   * earning — and `Employee Medicare`, a deduction, on the earnings side puts
   * every row out on both identities at once. The admin was handed 84 row
   * errors naming their own employees and amounts, about a file that is
   * arithmetically perfect to the cent. The fault was Clarivo's reading of nine
   * headings, and the message now says so once instead of 84 times.
   *
   * Any unplaced column counts, whichever kind of question it raises: an
   * unanswered `Maladie` is as unplaced as an unrecognised `Wellness Stipend`,
   * and the rows it touches get no verdict either way.
   */
  const unplaced = reconciliation?.unplacedColumns ?? [];
  const totalsCheckable = unplaced.length === 0;

  if (reconciliation) {
    if (totalsCheckable) {
      for (const breach of reconciliation.breaches) {
        errors.push({
          row: breach.row,
          message: describeBreach(breach, decimals),
          severity: "error",
        });
      }
    } else {
      warnings.push({
        message:
          `We can't check the totals until ${unplaced.length === 1 ? "this column is" : `these ${unplaced.length} columns are`} placed: ` +
          `${unplaced.map((c) => `${c.componentKey} (${c.total.toFixed(decimals)})`).join(", ")}. ` +
          `Give each one a category and the earnings and net checks will run.`,
        severity: "warning",
      });
    }

    for (const column of reconciliation.mixedSignColumns) {
      // An error, not a warning: the rows it touches get no verdict on the net
      // identity, so passing the register would be passing something unchecked.
      errors.push({
        column: column.componentKey,
        message:
          `${column.componentKey} is written as a positive amount for ${column.positive.join(", ")} ` +
          `and a negative one for ${column.negative.join(", ")}. Use one sign throughout, ` +
          `so it is clear which rows it reduces.`,
        severity: "error",
      });
    }

    for (const column of reconciliation.unplacedColumns) {
      warnings.push({
        column: column.componentKey,
        message:
          `${column.componentKey} (${column.total.toFixed(decimals)}) is not a component Clarivo recognises. ` +
          `Choose a category for it in the mapping step.`,
        severity: "warning",
      });
    }
  }

  /**
   * **The register's own two totals have to be mapped.**
   *
   * Every gross and net check above sits inside `if (grossMapping)` /
   * `if (netMapping)`, and `reconcileRows` is skipped outright when either
   * is absent — so the one gate that would catch an unmapped gross is
   * switched off by the very thing it would catch. `processUpload` then
   * stores `grossMapping ? … : 0`, and the register lands with gross 0 and
   * net 0 on every row.
   *
   * That is not a quiet failure. An Australian construction register of
   * 1,084 people imported this way: the comparison called all 1,030 matched
   * people unchanged, and the Dashboard card labelled `gross plus employer
   * costs` showed the employer super alone — a believable seven-figure
   * number that omitted every dollar of pay.
   *
   * An **error** when the file carries a column the classifier can name,
   * on the precedent the duplicate-ID check sets above: the register is what
   * has to be corrected, so the gate is at the door. A warning would have
   * been scrolled past exactly as the missing mapping was.
   *
   * A **warning** when it carries no such column, because a register of
   * components with no total line is a real shape and refusing it would
   * block an admin who has nothing to map.
   */
  for (const side of ["gross", "net"] as const) {
    const mapped = side === "gross" ? grossMapping : netMapping;
    if (mapped) continue;

    const candidate = mappings.find((m) => totalColumnSide(m.sourceColumn) === side);
    const role = side === "gross" ? "gross pay" : "net pay";

    if (candidate) {
      errors.push({
        column: candidate.sourceColumn,
        message:
          `${candidate.sourceColumn} looks like this register's ${role} total, but no column ` +
          `is mapped as ${role}. Map it in the mapping step: without it every row imports ` +
          `with ${side} 0, and the comparison reports no change for anybody.`,
        severity: "error",
      });
    } else {
      warnings.push({
        message:
          `No column is mapped as ${role}, so every row will import with ${side} 0. ` +
          `Map the register's ${role} column if it has one.`,
        severity: "warning",
      });
    }
  }
  // The control total: what the admin ticks the register against. Clarivo's own
  // totals can only ever agree with themselves, so a line left blank means the
  // register was never checked against anything outside Clarivo — reported as
  // "not supplied" rather than treated as agreement.
  const stated = options.controlTotals ?? {};
  const controlTotals = checkControlTotals(stated, { gross: totalGross, net: totalNet }, decimals);
  const controlTotalsMissing = (["gross", "net"] as const).filter(
    (line) => stated[line] === null || stated[line] === undefined,
  );

  for (const check of controlTotals) {
    errors.push({
      message:
        `The ${check.line} control total you entered is ${check.stated.toFixed(decimals)}, ` +
        `but the rows add up to ${check.computed.toFixed(decimals)} — ` +
        `${check.difference > 0 ? "+" : ""}${check.difference.toFixed(decimals)}.`,
      severity: "error",
    });
  }

  /**
   * Step 11b: the question goes here, not on the annual dashboard.
   *
   * It was raised by `computeSummary` and surfaced after the fact, which is the
   * wrong order — the ambiguity was already in the data, every annual view
   * carried the gap in its balancing lines until somebody answered, and the
   * person who knew the answer had moved on. An **error**, so the column is
   * decided before the register is committed rather than after.
   *
   * Only the money columns are asked about: a date or a dimension is not a
   * component and never reaches the classifier.
   */
  const answered = options.answeredCategories ?? {};
  const moneyKeys = componentKeysOf(mappings).filter((key) => !textColumnSet.has(key));
  const ambiguousQuestions = openQuestionsFor(moneyKeys, answered);

  for (const question of ambiguousQuestions) {
    errors.push({
      column: question.componentKey,
      message:
        `${question.componentKey} ${question.question} ` +
        `Choose ${question.candidates.map((c) => CATEGORY_LABELS[c]).join(" or ")} ` +
        `for this column before importing.`,
      severity: "error",
    });
  }

  /**
   * Review 3.2, point 1: a column the classifier calls `uncategorised` and
   * whose total is not zero is a question too.
   *
   * It had none. The wizard asked only about the declared ambiguity list, so an
   * unrecognised heading was added to gross in silence — "a different country
   * or an unusual export will always produce unknown columns", and there was no
   * path through the screen for one. Counted from the rows rather than taken
   * from `reconciliation`, so the question is put even on a register with no
   * gross or net column mapped, where there is no reconciliation at all.
   *
   * A warning rather than an error, so the server still accepts the register;
   * the wizard is what stops at step 3 and asks.
   */
  const unplacedQuestions = unplacedQuestionsFor(
    [...readings]
      .filter(([componentKey]) => !textColumnSet.has(componentKey))
      .map(([componentKey, reading]) => ({ componentKey, ...reading })),
    answered,
  );

  for (const question of unplacedQuestions) {
    warnings.push({
      column: question.componentKey,
      message:
        `${question.componentKey} ${question.question} ` +
        `Sample values: ${(question.samples ?? []).join(", ")}.`,
      severity: "warning",
    });
  }

  const openQuestions = [...ambiguousQuestions, ...unplacedQuestions];

  /**
   * The Payday Super check, when the caller said which company and which
   * period. Gated inside `runPaydaySuperCheck` on two signals, so this call is
   * a no-op for every company that is not Australian, and for an Australian
   * register that carries no employer-super column.
   *
   * Everything it says is a **warning**, never an error. The distinction is the
   * same one `unplacedColumns` draws and it matters more here: "your register
   * does not add up" stops an upload, and "this register shows employer super
   * below 12% of qualifying earnings" is a figure about the employer's own
   * payroll that they are entitled to upload and look at.
   */
  const paydaySuperOptions = options.paydaySuper;
  const paydaySuper =
    registerRows && paydaySuperOptions
      ? runPaydaySuperCheck({
          company: paydaySuperOptions.company,
          period: paydaySuperOptions.period,
          rows: registerRows,
          answeredCategories: options.answeredCategories,
        })
      : null;

  if (paydaySuper) {
    for (const warning of paydaySuper.warnings) {
      warnings.push({ message: warning.message, severity: "warning" });
    }
    if (paydaySuper.status === "ran" && paydaySuper.totals.below > 0) {
      warnings.push({
        message: `${paydaySuper.message} ${paydaySuper.basis}`,
        severity: "warning",
      });
      for (const employee of paydaySuper.employees) {
        if (employee.outcome !== "below") continue;
        warnings.push({
          message: `${employee.employeeId}: ${employee.message}`,
          severity: "warning",
        });
      }
    }
  }

  /**
   * The US statutory checks, when the caller said which company and which
   * period. Gated inside `runUsStatutoryCheck` on two signals — the company,
   * then a US statutory column on the register — so this call is a no-op for
   * every company that is not American, and for an American register that
   * carries only totals.
   *
   * Everything it says is a **warning**, for the same reason the Payday Super
   * findings are. The critical ones are critical about the *figure*, not about
   * the employer: "Social Security withheld this year in the uploaded periods
   * is above the 2026 maximum" is money the employer can reclaim, and the
   * sooner they see it the better — but the file is still theirs to upload.
   */
  const usStatutoryOptions = options.usStatutory;
  const usStatutory =
    registerRows && usStatutoryOptions
      ? runUsStatutoryCheck({
          company: usStatutoryOptions.company,
          period: usStatutoryOptions.period,
          rows: registerRows,
          answeredCategories: options.answeredCategories,
          priorYearToDate: usStatutoryOptions.priorYearToDate,
          uploadedPeriods: usStatutoryOptions.uploadedPeriods,
          // The same formatter every screen uses, so the admin reads
          // "USD 11,439.00" here and on the dashboard (review PR 7.2).
          formatMoney: (amount) => formatMoney(amount, options.currencyCode ?? "USD"),
        })
      : null;

  if (usStatutory) {
    for (const warning of usStatutory.warnings) {
      warnings.push({ message: warning.message, severity: "warning" });
    }
    if (usStatutory.status === "ran" && usStatutory.findings.length > 0) {
      warnings.push({
        message: `${usStatutory.message} ${usStatutory.basis}`,
        severity: "warning",
      });
      for (const finding of usStatutory.findings) {
        warnings.push({
          message: `${finding.employeeId}: ${finding.message}`,
          severity: "warning",
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    totalRows: rows.length,
    errors,
    warnings,
    totalGross,
    totalNet,
    employeeCount,
    detectedCurrency,
    reconciliation,
    controlTotals,
    controlTotalsMissing,
    openQuestions,
    textColumns,
    paydaySuper,
    paidAfterTermination,
    exemptOvertime,
    usStatutory,
  };
}

/**
 * The mappings that write a pay component, as both filters below need them.
 *
 * Exported for `payrollPeriods.checkData`, which has to know a register's
 * component keys **before** calling this function, to decide whether spending
 * a query on the US year-to-date figures can buy anything (review PR 5.3). A
 * second copy of this predicate there would be a second answer to "is this
 * column money?", able to disagree with the one the gate uses.
 */
export function isComponentMapping(m: Mapping): boolean {
  return (
    !m.isEmployeeId &&
    !m.isEmployeeName &&
    !m.isDepartment &&
    !m.isGrossSalary &&
    !m.isNetSalary &&
    !isSnapshotField(m.snapshotField) &&
    !isPeriodField(m.periodField) &&
    !(m.dimensionName && m.dimensionName.trim().length > 0) &&
    m.mappedComponent !== "" &&
    m.mappedComponent !== "ignore"
  );
}

/**
 * One reading per mapped **component key**, in first-seen order.
 *
 * Keyed on the component rather than the file column because the component is
 * what carries a category: two file columns can be mapped to one component, and
 * a question about one of them would be a question about both. Their cells are
 * read together, so the total is the component's.
 */
function readComponentColumns(
  rows: readonly Record<string, unknown>[],
  componentMappings: readonly Mapping[],
  decimals: number,
): Map<string, ColumnValueReading> {
  const cellsByKey = new Map<string, unknown[]>();

  for (const mapping of componentMappings) {
    const cells = cellsByKey.get(mapping.mappedComponent) ?? [];
    for (const row of rows) cells.push(row[mapping.sourceColumn]);
    cellsByKey.set(mapping.mappedComponent, cells);
  }

  const readings = new Map<string, ColumnValueReading>();
  for (const [componentKey, cells] of cellsByKey) {
    readings.set(componentKey, readColumnValues(cells, decimals));
  }
  return readings;
}

/**
 * The component keys a mapping set actually writes.
 *
 * Step 9's record roles are excluded for the same reason they are excluded from
 * `components`: a hire date is not a pay component and has no category to
 * choose. So is an ignored column — the admin has said it is not pay.
 */
export function componentKeysOf(mappings: readonly Mapping[]): string[] {
  return mappings.filter(isComponentMapping).map((m) => m.mappedComponent);
}

/**
 * The rows in the shape `reconcileRegister` takes.
 *
 * Only money columns: the identity flags are not components, and step 9's
 * record roles are dates, an FTE or a dimension. A hire date reaching the
 * earnings side would be a nine-digit number in it.
 */
function reconcileRows(
  rows: Record<string, unknown>[],
  mappings: Mapping[],
  grossMapping: Mapping,
  netMapping: Mapping,
  /** Columns whose cells are text; money they are not, so neither identity. */
  textColumns: ReadonlySet<string> = new Set(),
): ReconcileRow[] {
  const empIdMapping = mappings.find((m) => m.isEmployeeId);
  const componentMappings = mappings.filter(
    (m) => isComponentMapping(m) && !textColumns.has(m.mappedComponent),
  );

  return rows.map((row, i) => {
    const components: Record<string, number | null> = {};
    for (const m of componentMappings) {
      components[m.mappedComponent] = parseNumeric(row[m.sourceColumn]);
    }

    const rawId = empIdMapping ? row[empIdMapping.sourceColumn] : undefined;
    const employeeId =
      rawId === null || rawId === undefined || String(rawId).trim() === ""
        ? `row ${i + 2}`
        : String(rawId).trim();

    return {
      employeeId,
      gross: parseNumeric(row[grossMapping.sourceColumn]) ?? 0,
      net: parseNumeric(row[netMapping.sourceColumn]) ?? 0,
      components,
    };
  });
}

function parseNumeric(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  const str = String(value).replace(/[,$\s]/g, "");
  const num = Number(str);
  return isNaN(num) ? null : num;
}
