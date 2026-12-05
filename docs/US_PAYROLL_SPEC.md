# United States payroll in Clarivo

For an engineer who knows this codebase and nothing about US payroll. It says
what American payroll columns mean, where they belong in
`packages/payroll-core/src/annual/classify.ts`'s existing `Category` type, and
which of them Clarivo was reading wrongly — with the rule's source for every
figure, so nothing here has to be taken on trust or looked up again.

Fixtures: `samples/us-biweekly-2025-2026/`, with its own README and answer key.
48 bi-weekly registers for a fictional Illinois distributor, in Gusto/ADP column
names, with six planted problems and one period deliberately not uploaded.

Written in the shape of `docs/AU_PAYROLL_SPEC.md`, and for the same reason: the
Australian vocabulary arrived as a spec plus sample files plus classifier rules,
and the rules are only reviewable against a document that says what the words
mean.

**This document specifies rules.** Section 7 lists the defects it found, each
reproducible against `apps/web/test/review-au-us.test.ts`.

---

## 0. How the sources were read, and what that costs

Rates and thresholds below were checked against **SSA and IRS pages reached
through a search tool in this session**, which returned the figure and the page
it came from. Those are marked **(IRS)** or **(SSA)** with the page named. They
were not opened by hand, so a figure quoted here is as good as that tool's
reading of the page and no better.

`IRS Notice 2025-67` is cited by `samples/us-biweekly-2025-2026/README.md` for
the 2026 retirement limits, and **it has now been read**: the notice PDF was
fetched from `https://www.irs.gov/pub/irs-drop/n-25-67.pdf` and its own text
extracted from the file, so every retirement figure below is quoted from the
primary document rather than from a page that repeats it. Section 3.1 is that
reading, limit by limit. The figures in section 2 are still the search tool's
reading of the SSA and IRS pages named — re-checked on 5 December 2026 against
the same pages, which still give $184,500 and $11,439.00 for 2026.

Statutory rates change every year. Nothing here is stated from memory, and
nothing here is hard-coded into the product — the classifier places columns and
does not compute a US tax. **Radwan signs off payroll rules.**

---

## 1. Deciding that a company is American

**Nothing in this feature decides it, and nothing needs to.**

`classifyComponent` takes no country and no company. The Australian spec's
section 1 settled the general question — the proxy for a jurisdiction is the
currency, which an Australian company that never touched the setting has as
`USD` — and the American case makes the same answer easier rather than harder:

- **The vocabulary is global.** `OASDI`, `FICA`, `FUTA`, `SUTA`, `401(k)`,
  `403(b)`, `PFML` and `SDI` are not words a French, Lebanese, Gulf or
  Australian register carries. A country gate in front of them would buy nothing
  and would add a gate that can be wrong.
- **There is exactly one real collision**, and a country flag could not fix it:
  `Medicare Levy` is Australian. See 4.4.
- **No US statutory check is computed.** The Payday Super check is gated
  (`src/au/`) because it states a conclusion about an employer's compliance.
  Nothing here states a conclusion; it places columns.

So the US block in `classify.ts` is ungated, like the Australian vocabulary
beside it.

---

## 2. The payroll taxes

Five taxes reach a register, and the thing that matters for Clarivo is **which
side of the bridge each sits on** — withheld from the employee, or paid by the
employer on top of gross. Three of the five have both.

| Tax | Employee | Employer | Base |
|---|---|---|---|
| Social Security (OASDI) | 6.2% | 6.2% | Wages up to the annual contribution and benefit base |
| Medicare (HI) | 1.45% | 1.45% | All wages, no cap |
| Additional Medicare | 0.9% | **none** | The employee's wages above $200,000 in the year |
| FUTA | none | 6.0% less the state credit | The first $7,000 of each employee's wages |
| SUTA / SUI | none in most states | the state's experience rate | The state's own wage base |

**Social Security.** 6.2% on the employee and 6.2% on the employer for wages
paid in 2026, on wages up to a base of **$184,500** — $176,100 for 2025 — which
makes the maximum employee withholding **$11,439.00** **(SSA,
"Contribution and Benefit Base"; SSA EFW2C for tax year 2026; repeated by IRS
Publication 15 and IRS Topic no. 751)**. Only Social Security has a wage base
limit; Medicare has none **(IRS, Topic no. 751)**.

That maximum is the figure the fixture's planted problem U1 turns on: the CEO's
register shows $15,418.60 withheld against a $11,439.00 ceiling.

**Medicare.** 1.45% each side on all wages, plus **0.9% Additional Medicare** on
the employee's wages above $200,000, with **no employer match** for the
additional part **(IRS, Topic no. 751)**. All three are
`social_security_employee` or `social_security_employer` by side — Additional
Medicare included, which is the point of 7's third row.

**FUTA and SUTA** are the employer's alone. They are not withheld, they do not
appear in the gross-to-net bridge, and reading either as an employee deduction
would understate net by the whole amount on every row.

---

## 3. Pre-tax benefits and retirement plans

**Everything in this section is an employee deduction**, and the distinction
Clarivo cannot make — pre-tax from post-tax — does not change that. Both reduce
net pay, and `reconcile.ts`'s identity 2 balances either way.

- **401(k), 403(b), 457(b), Roth 401(k), SIMPLE and SEP IRAs, the TSP.** The
  employee's elective deferral. The 2026 limit is **$24,500**, up from $23,500
  in 2025 **(IRS Notice 2025-67, the section 402(g)(1) limitation; read from the
  notice, see 3.1)**. A Roth deferral is post-tax and a traditional one is
  pre-tax; both are `other_deduction`.
- **The employer match** is an employer cost outside gross, and it is
  `other_employer_cost` and **not** `social_security_employer`: it is not a
  statutory contribution, and putting it on the statutory line would overstate
  every reconciliation against a payroll-tax filing by the match.
- **Section 125 / cafeteria-plan deductions** — medical, dental and vision
  premiums taken pre-tax — are `other_deduction`. They reduce the Social
  Security and Medicare wage base, which is why the fixtures compute FICA on
  gross minus the medical and dental lines; 401(k) deferrals do **not**.
- **HSA, FSA, HRA and dependent-care FSA** are `other_deduction` for the same
  reason.
- **Employer-paid health insurance** is `other_employer_cost`. It never passes
  through gross.

### 3.1 The 2026 retirement limits, from Notice 2025-67 itself

Every figure in this table is the notice's own sentence, read from the notice
PDF named in section 0. Each is "increased from … to …" in the notice unless the
table says it is unchanged, and each cites the Code section the notice cites —
which is the citation `packages/payroll-core/src/us/rates.ts` should carry when
it is built, rather than a secondary page.

| Limit | Code section | 2025 | 2026 |
|---|---|---|---|
| Elective deferral — 401(k), 403(b), SARSEP, the TSP | 402(g)(1) | $23,500 | **$24,500** |
| Deferral under a governmental or tax-exempt 457(b) plan — **its own limit**, not added to the one above | 457(e)(15) | $23,500 | **$24,500** |
| Catch-up, age 50 and over | 414(v)(2)(B)(i) | $7,500 | **$8,000** |
| Catch-up, ages 60 to 63 | 414(v)(2)(E)(i) | $11,250 | **$11,250**, unchanged |
| SIMPLE salary-reduction contributions | 408(p)(2)(E)(i)(III) | $16,500 | **$17,000** |
| SIMPLE catch-up, age 50 and over | 414(v)(2)(B)(ii) | $3,500 | **$4,000** |
| SIMPLE catch-up, ages 60 to 63 | 414(v)(2)(E)(ii) | $5,250 | **$5,250**, unchanged |
| Annual additions, defined contribution | 415(c)(1)(A) | $70,000 | **$72,000** |
| Roth catch-up wage threshold | 414(v)(7)(A) | $145,000 | **$150,000** |

**The Roth catch-up threshold is a prior-year figure, and the notice labels it by
the year of the wages rather than the year of the contribution.** Notice 2025-67
raises "the Roth catch-up wage threshold **for 2025**, which under section
414(v)(7)(A) is used to determine whether an individual's catch-up contributions
to an applicable employer plan … **for 2026** must be designated as Roth
contributions", from $145,000 to $150,000. So a 2026 catch-up must be Roth when
the participant's **2025** wages with that employer were above $150,000 — not
when their 2026 wages are, and not against the $155,000 that Notice 2026-66 sets
for 2026 wages and therefore for 2027 catch-ups **(IRS, Notice 2026-66, read
through a search tool)**. Choosing the wrong one of those two numbers is the
mistake this paragraph exists to prevent.

Which wages, the notice does not say; the final regulations do. **FICA wages for
the preceding calendar year from the participant's own common-law employer —
Form W-2 box 3 — and not aggregated across unrelated employers (T.D. 10033,
Internal Revenue Bulletin 2025-40, 29 September 2025) (IRS, read through a
search tool, not opened).** That is a year-end figure from a different document,
so it is one of the things section 8 means: Clarivo cannot decide from a
register whether a particular employee's catch-up had to be Roth, and a message
about the deferral limit may state the rule and must not assert the breach.

---

## 4. The taxonomy, mapped onto `Category`

`Category` is in `packages/payroll-core/src/annual/types.ts` and **no category
is added for the United States**, exactly as none was added for Australia. Every
column below lands in one of the existing fifteen.

### 4.1 The table

| US heading | (a) Where it sits | (b) `Category` | (c) Rule |
|---|---|---|---|
| Regular Earnings, Regular Pay, Regular Wages | earning | `base_salary` | `us-regular-earnings` |
| Shift Differential | earning | `base_salary` | `us-shift-differential` |
| Salary (as a period amount), Wages | earning | `base_salary` | `salary-bare` |
| Holiday Pay, PTO Pay, Vacation Pay, Sick Pay — leave **taken** | earning | `base_salary` | `salary-bare` |
| Overtime Earnings, Overtime Pay | earning | `overtime` | `overtime` |
| Double Time | earning | `overtime` | `us-overtime` |
| Bonus, Commission | earning | `bonus_commission` | `bonus` |
| Retro Pay | earning | `other_earning` | `one-off-earning` |
| Severance | earning | `other_earning` | `termination-pay` |
| Tips | earning | `other_earning` | `us-other-earning` |
| Federal Income Tax, Federal Withholding, State Income Tax, Local Tax, City Tax | employee deduction | `income_tax` | `tax` |
| FIT, FITW, SIT, SITW | employee deduction | `income_tax` | `us-income-tax` |
| Employee Social Security, OASDI, FICA SS | employee deduction | `social_security_employee` | `us-social-security` |
| Employee Medicare, Additional Medicare, Employee Additional Medicare | employee deduction | `social_security_employee` | `us-medicare` |
| SDI, TDI, PFML, Paid Family Leave, Family Leave Insurance | employee deduction | `social_security_employee` | `us-state-programme` |
| 401(k) Pre-Tax, Roth 401(k), 403(b), 457(b), SIMPLE IRA, TSP | employee deduction | `other_deduction` | `us-401k-deferral` |
| Medical / Dental / Vision Pre-Tax, HSA, FSA, HRA, Dependent Care FSA, Section 125 | employee deduction | `other_deduction` | `us-pretax-benefit` |
| Child Support, Garnishment, Loan Repayment | employee deduction | `other_deduction` | `other-deduction` |
| Employer Social Security | **employer cost, outside gross** | `social_security_employer` | `us-social-security` |
| Employer Medicare | employer cost, outside gross | `social_security_employer` | `us-medicare` |
| Employer FUTA, Federal Unemployment | employer cost, outside gross | `social_security_employer` | `us-futa` |
| Employer SUTA, SUI, State Unemployment | employer cost, outside gross | `social_security_employer` | `us-suta` |
| 401(k) Employer Match | employer cost, outside gross | `other_employer_cost` | `us-401k-match` |
| Employer Health Insurance | employer cost, outside gross | `other_employer_cost` | `employer-insurance` |
| Workers' Comp | employer cost, outside gross | `other_employer_cost` | `employer-tax` |
| Regular Hours, Overtime Hours, PTO Hours | quantity | `other_quantity` | `quantity` |
| Gross Pay, Net Pay | total | `ignore` | `total-column` |
| FLSA Status, Work State, Pay Frequency, Pay Type | text / dimension | `ignore` here, a dimension in `ingest.ts` | `text-column` |
| Job Title | dimension | — | `suggestColumnRole` |
| Annual Salary, Pay Rate, Hourly Rate | **a rate, not this period's pay** | `ignore` | `rate-column` |
| Hire Date, Termination Date | date | `ignore` here, a snapshot field in `ingest.ts` | `date-column` |
| **Reimbursement** | **ask** | `uncategorised`, and a question | review 3.2 |

### 4.2 Final PTO payouts arrive in the PTO Pay column

PO-0218's 805.38 and PO-0313's 1,516.80 are leave paid out on termination, and
they are in the **same `PTO Pay` column** as ordinary leave taken. The category
stays `base_salary`.

**No rule guesses a payout from the amount.** The signal is the employee's
leaving, not the figure: a later PR's "Leaving" status explains the jump, and a
threshold here would call a big month of leave a termination and a small
termination a big month of leave.

### 4.3 Reimbursement is asked about, never guessed

Whether an expense reimbursement sits inside gross depends on the export: some
run it through gross and net it out, some pay it outside the register
altogether. A header cannot settle it, and both readings reconcile on one
identity and break the other.

It is therefore **not** given a rule. It stays `uncategorised`, and review 3.2's
question — every mapped component whose category is `uncategorised` and whose
total is not zero — is what puts it to the admin, with the column's total and
three of its values beside the picker. `samples/2025` has carried an
`Expense Reimbursement` column for exactly this case since before the US work.

### 4.4 `Medicare Levy` is Australian, and it is income tax

The one genuine collision between the two vocabularies.

An Australian payslip's **Medicare Levy** is withheld as part of the PAYG
amount: it is the employee's income tax and not a separate contribution, the
same reasoning that puts STSL on the tax line (AU spec 5.2). A US register's
**Medicare** is the 1.45% HI contribution.

Clarivo read `Medicare Levy` as `other_employer_cost` through the `levy`
rule — so a deduction taken from the employee was moved outside gross
altogether, understating the deduction side and overstating the employer
on-cost rate at once.

**It is fixed with a phrase rule, not a country gate**, because
`classifyComponent` takes no country: a guard in `suggestColumnRole` would never
reach the annual engine. `medicare levy` and `medicare levy surcharge` match
`au-medicare-levy` → `income_tax`, placed **before** the US `medicare` rule and
before both `levy` rules. A bare `Medicare` with an employee or employer word on
it falls through to the US rules, as it should.

---

## 5. Columns that are not money

A US register carries more non-money columns than the registers Clarivo was
built on, and the upload writes a mapped component as `Number(val) || 0` — so
every one of them that reaches the money is **0.00 against every employee**, in
the bridge, with one zero-valued component per head for the anomaly detector.

Three kinds, and three answers:

1. **Categorical text** — `FLSA Status` ("Exempt" / "Non-exempt"), `Work State`
   ("IL"), `Pay Frequency` ("Bi-weekly"), `Pay Type` ("Salary"), `Job Title`.
   These are **reporting dimensions**: `suggestColumnRole` returns one for each,
   so the wizard records them rather than summing them. `classify.ts` also keeps
   them out of the money, for the admin who maps one as a component anyway.
   `FLSA Status` is a dimension rather than `ignore` because a later PR reads it
   — overtime paid to an employee marked Exempt is the fixture's U4.
2. **Rates** — `Annual Salary`, `Pay Rate`, `Hourly Rate`. These are money, and
   they are not money *for this period*: adding an annual figure to a
   fortnight's earnings breaks identity 1 by the whole annual amount. `ignore`,
   rule `rate-column`. Phrases only, never a bare `rate`: a `Penalty Rate` is an
   Australian loading and is real pay.
3. **Anything else whose cells are not numbers.** No vocabulary can be ahead of
   every export, so `validateRows` decides this from the **values**: a mapped
   component with at least one non-blank cell and not one readable number is
   reported as a text column, excluded from both identities, and the admin is
   told to record it as a dimension or ignore it. A wholly blank column is not
   text — it is a pay item that was empty this period, which is ordinary.

---

## 6. What the global vocabulary already placed correctly

Worth stating, because the US block deliberately does **not** re-claim these —
re-claiming them would move their rule names, and the rule name is what
`au/qualifying-earnings.ts`, `employee/presence.ts` and the Employee File's
component matrix read:

`Holiday Pay`, `PTO Pay`, `Vacation Pay` and `Sick Pay` reach `base_salary`
through `salary-bare`; `Federal Income Tax`, `State Income Tax`, `Local Tax`,
`City Tax` and `Federal Withholding` reach `income_tax` through `tax`;
`Overtime Earnings` and `Overtime Pay` through `overtime`; `Bonus` and
`Commission` through `bonus`; `Retro Pay` through `one-off-earning`; `Severance`
through `termination-pay`; `Child Support`, `Garnishment` and `Loan Repayment`
through `other-deduction`; `Workers' Comp` through `employer-tax`;
`Employer Health Insurance` through `employer-insurance`; `Gross Pay` and
`Net Pay` through `total-column`; and `Regular Hours`, `Overtime Hours` and
`PTO Hours` through `quantity`.

`packages/payroll-core/src/annual/us-vocabulary.test.ts` pins the **category**
of every heading in the table at 4.1, whichever rule places it.

---

## 7. Defects found in the current code

Measured against `samples/us-biweekly-2025-2026/payroll_2024-12-29_to_2025-01-11.csv`,
uploaded with no category answers, on `main` at `f62254e`.

**The headline: 84 row errors and 0 open questions, on a file that is
arithmetically perfect to the cent.** 42 employees, each breaching both
identities. Clarivo refused the register and told the admin their rows did not
add up.

### 7.1 Nine standard columns were in no vocabulary at all

Each was `uncategorised`, which `reconcile.ts` carries on the **earnings** side
— so an unplaced deduction is counted as pay.

| Column | Was | Now | Rule |
|---|---|---|---|
| Regular Earnings | `uncategorised` | `base_salary` | `us-regular-earnings` |
| Employee Medicare | `uncategorised` | `social_security_employee` | `us-medicare` |
| 401(k) Pre-Tax | `uncategorised` (`taxable-base`) | `other_deduction` | `us-401k-deferral` |
| Medical Pre-Tax | `uncategorised` (`taxable-base`) | `other_deduction` | `us-pretax-benefit` |
| Dental Pre-Tax | `uncategorised` (`taxable-base`) | `other_deduction` | `us-pretax-benefit` |
| Employer Medicare | `uncategorised` | `social_security_employer` | `us-medicare` |
| Employer FUTA | `uncategorised` | `social_security_employer` | `us-futa` |
| Employer SUTA | `uncategorised` | `social_security_employer` | `us-suta` |
| 401(k) Employer Match | `uncategorised` | `other_employer_cost` | `us-401k-match` |

The three `Pre-Tax` columns are the ones worth dwelling on. They reached rule 4,
the taxable-base guard — a rule that exists so `Taxable Salary` is not read as a
tax — and came back `uncategorised` with the rule name `taxable-base`. So a
column the classifier had an opinion about still ended up on the earnings side.

### 7.2 Four columns were read outright wrongly

| Column | Was | Now |
|---|---|---|
| Employee Additional Medicare | `other_employer_cost`, rule `employer-additional` — the bare `additional` rule at 12b | `social_security_employee`, `us-medicare` |
| Pay Frequency | `base_salary`, rule `salary-bare` — **text read as money** | `ignore`, `text-column`; a dimension in `ingest.ts` |
| Pay Type | `base_salary`, rule `salary-bare` — **text read as money** | `ignore`, `text-column`; a dimension in `ingest.ts` |
| Annual Salary, Pay Rate | `base_salary`, rule `salary-bare` | `ignore`, `rate-column` |
| Medicare Levy (Australian) | `other_employer_cost`, rule `levy-unmarked` | `income_tax`, `au-medicare-levy` |

`Employee Additional Medicare` is the sharpest of these: the employee's 0.9%
surtax was booked as a cost to the *employer*, which removes it from the
deduction side, overstates net by the amount and inflates the on-cost rate.

Two more the fixtures do not carry but the review's header probe found:
`Paid Family Leave` was `absence_deduction` (the bare word `leave`), and `FIT`,
`SIT`, `OASDI`, `FICA SS`, `SDI`, `PFML`, `HSA`, `FSA`, `Tips`, `Double Time`,
`Shift Differential` and `State Unemployment` matched nothing.

### 7.3 An unreadable column raised no question

The second number in the headline, and the half that no vocabulary can fix.

The wizard asked a question only for a column on the declared ambiguity list
(`AMBIGUITIES` in `classify.ts`, one entry: `Maladie`). A column the classifier
called `uncategorised` got **no question**, was added to gross, and the admin
met it as per-row arithmetic errors in step 4. There was nothing in the screen
to answer.

Review 3.2 is the fix, and it is independent of this spec's vocabulary: a
different country or an unusual export will always produce unknown columns.
Every mapped component whose category is `uncategorised` and whose total is not
zero is now an open question, with a grouped category picker, the column's total
and three of its values. And **while a column is unplaced, no per-row
arithmetic error is printed at all** — the sums were not run, so there is
nothing to report about the rows. One line names the unplaced columns instead.

---

## 8. What Clarivo cannot check from a US register, and must not claim

The same discipline as AU spec 8.

**Not in a payroll file at all.** Whether an employee is genuinely exempt under
the FLSA duties tests (the file carries a *status*, which is an assertion);
whether a state's SUTA experience rate is the right one; whether a 401(k) plan
passes its nondiscrimination tests; whether a worker should be an employee
rather than a contractor.

**In the file, but not decidable from one period.** Every year-to-date test. The
Social Security wage base, the Additional Medicare $200,000 threshold and the
401(k) deferral limit are all annual, so a single register cannot say whether
one has been passed — and with a period missing from the uploaded set, as the
fixtures have on purpose, the year-to-date figure Clarivo can compute is a
floor rather than a total. A finding of that kind must say **"at least"**.

**Sentences the product must never write.** That an employer has
under-withheld; that a payroll is non-compliant; that a figure is a legal
breach. Clarivo states what the register shows.

---

## 9. Sources

- SSA, "Contribution and Benefit Base" — https://www.ssa.gov/OACT/cola/cbb.html
  **(read through a search tool, not opened)**
- SSA, EFW2C for tax year 2026 — https://www.ssa.gov/employer/efw/26efw2c.pdf
  **(same)**
- IRS, Topic no. 751, "Social Security and Medicare withholding rates" —
  https://www.irs.gov/taxtopics/tc751 **(same)**
- IRS, Publication 15 (2026), *Employer's Tax Guide* —
  https://www.irs.gov/publications/p15 **(same)**
- IRS, "Retirement topics — 401(k) and profit-sharing plan contribution limits"
  and "COLA increases for dollar limitations on benefits and contributions" —
  https://www.irs.gov/retirement-plans/plan-participant-employee/retirement-topics-401k-and-profit-sharing-plan-contribution-limits
  **(same)**
- IRS Notice 2025-67, *2026 Amounts Relating to Retirement Plans and IRAs, as
  Adjusted for Changes in Cost-of-Living* —
  https://www.irs.gov/pub/irs-drop/n-25-67.pdf **(the PDF was fetched and its
  own text read; the source for every figure in 3.1)**
- IRS, final regulations on SECURE 2.0 section 603 catch-up contributions,
  T.D. 10033 — Internal Revenue Bulletin 2025-40, https://www.irs.gov/irb/2025-40_IRB
  **(read through a search tool, not opened)**
- IRS, "Questions and answers for the Additional Medicare Tax" —
  https://www.irs.gov/businesses/small-businesses-self-employed/questions-and-answers-for-the-additional-medicare-tax
  **(same)**
- SSA, "Social Security Announces 2.8 Percent Benefit Increase for 2026" —
  https://www.ssa.gov/news/en/press/releases/2025-10-24.html **(same)**
- `samples/us-biweekly-2025-2026/README.md` — the fixtures' own answer key,
  which carries the same figures and the six planted problems
- `docs/AU_PAYROLL_SPEC.md` — the precedent this document follows
