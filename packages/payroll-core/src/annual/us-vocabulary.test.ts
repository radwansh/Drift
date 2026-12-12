import { describe, it, expect } from "vitest";
import { classifyComponent, classifyComponentWithReason } from "./classify";
import {
  EARNING_CATEGORIES,
  EMPLOYEE_DEDUCTION_CATEGORIES,
  EMPLOYER_COST_CATEGORIES,
  isQuantityCategory,
  type Category,
} from "./types";
import { suggestColumnRole } from "../ingest";

/**
 * `docs/US_PAYROLL_SPEC.md` section 4.1, as a table.
 *
 * Section 7 is the list of verified misreadings, each reproduced against the
 * code at `f62254e` by a header probe over
 * `samples/us-biweekly-2025-2026/payroll_2024-12-29_to_2025-01-11.csv`: nine
 * standard Gusto/ADP columns in no vocabulary at all, and four read outright
 * wrongly. Headers are added here as a real register brings them, the same way
 * the French, Arabic and Australian tables were built.
 *
 * **The category is what is asserted, not the rule**, except where the spec
 * names a rule a later PR keys off. A heading the global vocabulary already
 * placed correctly keeps its own rule — `Holiday Pay` is `salary-bare` and the
 * US block deliberately does not re-claim it, because the rule name is read by
 * `au/qualifying-earnings.ts`, `employee/presence.ts` and the Employee File's
 * component matrix, and moving one for cosmetic symmetry is how those break.
 */
describe("the US vocabulary — spec 4.1's table", () => {
  const cases: [string, Category][] = [
    // --- earnings ---
    ["Regular Earnings", "base_salary"],
    ["Regular Pay", "base_salary"],
    ["Regular Wages", "base_salary"],
    ["Shift Differential", "base_salary"],
    ["Salary", "base_salary"],
    // Leave taken is pay for ordinary hours, so it is the run rate.
    ["Holiday Pay", "base_salary"],
    ["PTO Pay", "base_salary"],
    ["Vacation Pay", "base_salary"],
    ["Sick Pay", "base_salary"],
    ["Overtime Earnings", "overtime"],
    ["Overtime Pay", "overtime"],
    ["Double Time", "overtime"],
    ["Bonus", "bonus_commission"],
    ["Commission", "bonus_commission"],
    ["Retro Pay", "other_earning"],
    ["Severance", "other_earning"],
    ["Tips", "other_earning"],
    // --- employee taxes ---
    ["Federal Income Tax", "income_tax"],
    ["FIT", "income_tax"],
    ["Federal Withholding", "income_tax"],
    ["State Income Tax", "income_tax"],
    ["SIT", "income_tax"],
    ["Local Tax", "income_tax"],
    ["City Tax", "income_tax"],
    // --- the employee's statutory contributions ---
    ["Employee Social Security", "social_security_employee"],
    ["OASDI", "social_security_employee"],
    ["FICA SS", "social_security_employee"],
    ["Employee Medicare", "social_security_employee"],
    ["Additional Medicare", "social_security_employee"],
    ["Employee Additional Medicare", "social_security_employee"],
    // The state employee programmes. `Paid Family Leave` was read as an
    // absence *deduction* on the bare word `leave`, which puts a statutory
    // contribution in the absences report and its percentage of gross.
    ["SDI", "social_security_employee"],
    ["State Disability Insurance", "social_security_employee"],
    ["PFML", "social_security_employee"],
    ["Paid Family Leave", "social_security_employee"],
    // --- employee deductions: retirement ---
    // Their own category since review PR 8.2. They were `other_deduction`,
    // which is the catch-all, so nothing could tell a pension contribution
    // from a garnishment.
    ["401(k) Pre-Tax", "retirement_employee"],
    ["Roth 401(k)", "retirement_employee"],
    ["403(b)", "retirement_employee"],
    ["457(b)", "retirement_employee"],
    // --- employee deductions: benefits ---
    ["Medical Pre-Tax", "benefits_employee"],
    ["Dental Pre-Tax", "benefits_employee"],
    ["Vision Pre-Tax", "benefits_employee"],
    ["HSA", "benefits_employee"],
    ["FSA", "benefits_employee"],
    ["Dependent Care FSA", "benefits_employee"],
    // --- employee deductions: everything else ---
    ["Child Support", "other_deduction"],
    ["Garnishment", "other_deduction"],
    ["Loan Repayment", "other_deduction"],
    // --- the employer's social security ---
    ["Employer Social Security", "social_security_employer"],
    ["Employer Medicare", "social_security_employer"],
    // --- the employer's payroll taxes (PR 8.2) ---
    // Not social security: an unemployment tax funds no individual's
    // entitlement, and counting it there overstated every reconciliation
    // against a social-security filing.
    ["Employer FUTA", "payroll_tax_employer"],
    ["Employer SUTA", "payroll_tax_employer"],
    ["State Unemployment", "payroll_tax_employer"],
    // --- employer retirement and benefits (PR 8.2) ---
    // The 413,490.17 that the US year reported inside "Taxes and social
    // security" was these two lines.
    ["401(k) Employer Match", "retirement_employer"],
    ["Employer Health Insurance", "benefits_employer"],
    // --- other employer costs ---
    ["Workers' Comp", "other_employer_cost"],
    // --- quantities ---
    // Review PR 11.2 split the one quantity bucket. The spec's point was that
    // these are counts and not the pay they measure, which still holds — they
    // are now counts of a stated kind.
    ["Regular Hours", "hours_worked"],
    ["Overtime Hours", "overtime_hours"],
    // Paid leave is counted time nobody worked, so it stays in the catch-all.
    ["PTO Hours", "other_quantity"],
    // --- not money ---
    ["Gross Pay", "ignore"],
    ["Net Pay", "ignore"],
    ["FLSA Status", "ignore"],
    ["Work State", "ignore"],
    ["Pay Frequency", "ignore"],
    ["Pay Type", "ignore"],
    ["Annual Salary", "ignore"],
    ["Pay Rate", "ignore"],
    ["Hourly Rate", "ignore"],
    ["Hire Date", "ignore"],
    ["Termination Date", "ignore"],
  ];

  it.each(cases)("%s -> %s", (key, expected) => {
    const reason = classifyComponentWithReason(key);
    expect(
      reason.category,
      `"${key}" landed in ${reason.category} by rule "${reason.rule}", matching ${JSON.stringify(reason.matched)}`,
    ).toBe(expected);
  });

  /**
   * Every column of the first US register, so a heading cannot be added to the
   * fixtures and left unplaced. This is the condition the whole PR turns on:
   * `reconcile.ts` carries an `uncategorised` column on the **earnings** side,
   * so one unplaced deduction breaks both identities on every row.
   */
  it("leaves nothing in the first register uncategorised", () => {
    const headers =
      "Employee ID,Employee Name,Department,Job Title,FLSA Status,Work State,Regular Hours,Overtime Hours,Regular Earnings,Overtime Earnings,Holiday Pay,PTO Pay,Bonus,Commission,Retro Pay,Gross Pay,Federal Income Tax,Employee Social Security,Employee Medicare,State Income Tax,401(k) Pre-Tax,Medical Pre-Tax,Dental Pre-Tax,Child Support,Net Pay,Employer Social Security,Employer Medicare,Employer FUTA,Employer SUTA,401(k) Employer Match,Employer Health Insurance,Hire Date,Termination Date".split(
        ",",
      );

    // The five identity columns and the two the modal maps by hand are not
    // components, exactly as `componentKeysOf` filters them.
    const identity = new Set([
      "Employee ID",
      "Employee Name",
      "Department",
      "Gross Pay",
      "Net Pay",
    ]);

    const unplaced = headers.filter((header) => {
      if (identity.has(header)) return false;
      if (suggestColumnRole(header, { australian: false })) return false;
      return classifyComponent(header) === "uncategorised";
    });

    expect(unplaced).toEqual([]);
  });
});

/**
 * Spec section 7.2: the four columns read outright wrongly, and the collision
 * with the Australian vocabulary. Each is asserted as the thing that was wrong
 * — a side of the bridge, or the fact that a text column is not money.
 */
describe("spec 7.2 — the misreadings", () => {
  it("puts the employee's Additional Medicare on the employee's side", () => {
    // Was `other_employer_cost` through the bare `additional` rule at 12b: the
    // employee's 0.9% surtax booked as a cost to the employer, which removes it
    // from the deduction side, overstates net and inflates the on-cost rate.
    for (const key of ["Employee Additional Medicare", "Additional Medicare"]) {
      expect(EMPLOYEE_DEDUCTION_CATEGORIES, key).toContain(classifyComponent(key));
      expect(EMPLOYER_COST_CATEGORIES, key).not.toContain(classifyComponent(key));
      expect(classifyComponentWithReason(key).rule).toBe("us-medicare");
    }
  });

  it("never reads a text column as money", () => {
    // `Pay Frequency` holds "Bi-weekly" and `Pay Type` holds "Salary", and both
    // were `base_salary` through the bare-salary rule — so the upload's
    // `Number(val) || 0` stored 0.00 of base pay against every employee.
    for (const key of ["Pay Frequency", "Pay Type", "FLSA Status", "Work State"]) {
      expect(classifyComponent(key), key).toBe("ignore");
      expect(classifyComponent(key), key).not.toBe("base_salary");
    }
  });

  it("never reads a rate as this period's pay", () => {
    for (const key of ["Annual Salary", "Pay Rate", "Hourly Rate"]) {
      expect(classifyComponent(key), key).toBe("ignore");
      expect(EARNING_CATEGORIES, key).not.toContain(classifyComponent(key));
      expect(classifyComponentWithReason(key).rule, key).toBe("rate-column");
    }
  });

  it("reads the Australian Medicare levy as income tax", () => {
    // Withheld inside the PAYG amount (AU spec 6.4). It was `levy-unmarked` →
    // `other_employer_cost`, which moves a deduction taken from the employee
    // outside gross altogether.
    for (const key of ["Medicare Levy", "Medicare Levy Surcharge"]) {
      expect(classifyComponent(key), key).toBe("income_tax");
      expect(classifyComponentWithReason(key).rule, key).toBe("au-medicare-levy");
    }
  });

  it("keeps a US Medicare column American, levy or no levy", () => {
    // The phrase rule must claim the levy and nothing more: a bare `Medicare`
    // with a side word on it is the 1.45% contribution.
    expect(classifyComponentWithReason("Employee Medicare").rule).toBe("us-medicare");
    expect(classifyComponentWithReason("Employer Medicare").rule).toBe("us-medicare");
  });

  it("records the US register's categorical columns rather than summing them", () => {
    expect(suggestColumnRole("FLSA Status", { australian: false })).toEqual({
      kind: "dimension",
      name: "FLSA Status",
    });
    expect(suggestColumnRole("Work State", { australian: false })).toEqual({
      kind: "dimension",
      name: "Work State",
    });
    expect(suggestColumnRole("Pay Frequency", { australian: false })).toEqual({
      kind: "dimension",
      name: "Pay Frequency",
    });
    expect(suggestColumnRole("Pay Type", { australian: false })).toEqual({
      kind: "dimension",
      name: "Pay Type",
    });
  });
});

/**
 * The rule names a later PR keys off, pinned on their own.
 *
 * Spec 2 and 3: the Social Security wage base, the Additional Medicare
 * $200,000 threshold and the 401(k) deferral limit are all annual tests, and
 * each needs to find its column by name. Keying off the **category** could not
 * tell Social Security from Medicare — they share one — which is why these six
 * exist, exactly as `au/qualifying-earnings.ts` keys off
 * `au-salary-sacrifice-super` rather than off `other_deduction`.
 */
describe("the six rule names later PRs key off", () => {
  const named: [string, string][] = [
    ["Employee Social Security", "us-social-security"],
    ["Employer Social Security", "us-social-security"],
    ["OASDI", "us-social-security"],
    ["FICA SS", "us-social-security"],
    ["Employee Medicare", "us-medicare"],
    ["Employer Medicare", "us-medicare"],
    ["Employer FUTA", "us-futa"],
    ["Federal Unemployment", "us-futa"],
    ["Employer SUTA", "us-suta"],
    ["State Unemployment", "us-suta"],
    ["401(k) Pre-Tax", "us-401k-deferral"],
    ["Roth 401(k)", "us-401k-deferral"],
    ["403(b)", "us-401k-deferral"],
    ["401(k) Employer Match", "us-401k-match"],
  ];

  it.each(named)("%s is placed by %s", (key, rule) => {
    expect(classifyComponentWithReason(key).rule).toBe(rule);
  });

  it("keeps the employer match off the statutory line", () => {
    // An employer cost, but not a statutory contribution: on
    // `social_security_employer` it would overstate every reconciliation
    // against a payroll-tax filing by the whole match. Review PR 8.2 gave it
    // `retirement_employer`, which is still off the statutory line and now
    // says what it is — the point being that it is no longer inside the
    // "Taxes and social security" figure either.
    expect(classifyComponent("401(k) Employer Match")).toBe("retirement_employer");
    expect(classifyComponent("401(k) Pre-Tax")).toBe("retirement_employee");
  });
});

/**
 * The collisions the US vocabulary could have created, pinned so a later
 * addition cannot quietly undo them. Each row is a header that shares a word
 * with a US rule and must keep its own answer.
 */
describe("what the US block must not claim", () => {
  it("leaves an Australian loading a loading", () => {
    // `Shift Loading` and `Shift Differential` are the same premium under two
    // names, and both are base pay — but the loading rule is what reports it,
    // and `Holiday Leave Loading` must stay `other_earning` rather than being
    // claimed as leave pay.
    expect(classifyComponentWithReason("Shift Loading").rule).toBe("loading");
    expect(classifyComponentWithReason("Holiday Leave Loading").rule).toBe("leave-loading");
    expect(classifyComponent("Holiday Leave Loading")).toBe("other_earning");
  });

  it("leaves a termination payout a termination payout", () => {
    expect(classifyComponentWithReason("Unused Holiday Pay").rule).toBe("termination-pay");
    expect(classifyComponent("Unused Holiday Pay")).toBe("other_earning");
  });

  it("leaves Employment Hero's pre- and post-tax deduction columns alone", () => {
    // The benefit rule needs a named plan or a benefit word beside the basis,
    // so a bare `Pre Tax Deductions` stays on `taxable-base-deduction`.
    expect(classifyComponentWithReason("Pre Tax Deductions").rule).toBe(
      "taxable-base-deduction",
    );
    expect(classifyComponentWithReason("Post Tax Deductions").rule).toBe(
      "taxable-base-deduction",
    );
  });

  it("leaves employer health insurance where it was", () => {
    // It carries no plan name and no basis word, so the US benefit rule must
    // not take it from `employer-insurance`.
    expect(classifyComponentWithReason("Employer Health Insurance").rule).toBe(
      "employer-insurance",
    );
    expect(classifyComponentWithReason("Health Insurance Employer").rule).toBe(
      "employer-insurance",
    );
    expect(classifyComponent("Health Insurance")).toBe("other_deduction");
  });

  it("leaves a quantity a quantity", () => {
    // The leave and regular-earnings rules sit after the quantity rule, so a
    // column that measures hours is not the pay it measures. Review PR 11.2
    // made the bucket specific; what this test guards is that none of these
    // becomes money.
    const quantities: Record<string, string> = {
      "Regular Hours": "hours_worked",
      "PTO Hours": "other_quantity",
      "Overtime Hours": "overtime_hours",
    };
    for (const [key, expected] of Object.entries(quantities)) {
      const category = classifyComponent(key);
      expect(category, key).toBe(expected);
      expect(isQuantityCategory(category), key).toBe(true);
    }
  });

  it("leaves a bare salary column on its own rule", () => {
    // `salary-bare` is pinned by `classify.test.ts` and by `au/fixtures.test.ts`
    // (`Holiday Pay`), and the US block must not move it.
    expect(classifyComponentWithReason("Salary").rule).toBe("salary-bare");
    expect(classifyComponentWithReason("Holiday Pay").rule).toBe("salary-bare");
  });

  it("asks about a reimbursement rather than placing it", () => {
    // Spec 4.3: whether it sits inside gross depends on the export, so it has
    // no rule at all and review 3.2's question is what decides it.
    expect(classifyComponent("Reimbursement")).toBe("uncategorised");
    expect(classifyComponent("Expense Reimbursement")).toBe("uncategorised");
  });
});
