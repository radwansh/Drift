# Tidewell / Australian payroll: why the variances read zero, and the fix plan

Written 24 December 2026 against `main` at `c8adb89`, from the Tidewell
FY2024-25 / FY2025-26 pack and three screenshots of
`www.clarivo-app.com` (Dashboard, Detailed View, Annual salaries) taken while
comparing **August 2024 against July 2024**.

---

## 1. One sentence

Two columns in the register — `Gross Earnings` and `Net Pay` — are recognised
by the classifier as *total columns*, discarded as `ignore`, and never routed to
`employee_snapshots.gross_salary` / `.net_salary`; so every snapshot stores
**gross 0 and net 0**, and every figure in the product that is built on gross or
net is either zero, a nonsense balance, or — in one case — a confident
seven-figure number that is not what its label says.

Nothing warns, because the one check that would have caught it is switched off
by the same missing mapping.

---

## 2. Evidence: the screen figures reproduced from the raw CSVs

Summing the register columns directly for **Jul + Aug + Sep 2024** reproduces
every figure on the Annual salaries screen to the cent.

| On screen (Annual salaries) | Raw CSV source | Match |
|---|---|---|
| Income tax `7,948,725.00` | `PAYG Withholding` | exact |
| Employee social security `0.00` | nothing — correct for Australia | exact |
| Employer social security `3,242,324.41` | `Superannuation Guarantee Contribution` | exact |
| Other employer costs `0.00` | nothing — correct | exact |
| Statutory total `11,191,049.41` | the two above | exact |
| Employee deductions `8,090,099.00` | PAYG + Salary Sacrifice + Union Fee + Child Support | exact |
| Earnings balance `−31,888,929.43` | `0 − Σ(21 earnings components)` | exact |
| Unreconciled balance `−8,090,099.00` | `0 − 0 − deductions` | exact |
| Gross `0.00`, Net `0.00` | `Gross Earnings` and `Net Pay` never read | — |

The 21 individual earnings components sum to exactly `Gross Earnings`
(31,888,929.43), so the register is internally perfect. `Gross Earnings` is
**not** double-counted — it is dropped.

And on the Dashboard:

| Card | Shows | What it actually is |
|---|---|---|
| "Pay run cost · Gross plus employer costs" | `AUD 1,124,666.80` | August **employer super alone** (1,124,666.80) |
| "From AUD 1,045,305.79 in Jul 2024" | | July **employer super alone** (1,045,305.79) |
| "+7.6%" | | the movement in super, presented as the movement in pay run cost |

**This is the most dangerous symptom in the set.** It is not a zero that a
payroll manager would distrust. August gross is really `11,312,550.04`; the card
shows a plausible number that omits all pay, and labels it "gross plus employer
costs".

Everything else on the Dashboard follows mechanically: `classifyMatchedPairs`
decides status from `netSalary`
(`packages/payroll-core/src/classifier.ts:52`), net is 0 on both sides, so all
1,030 matched people are `unchanged`, "Employees affected" is 0, and largest
increase / decrease are `None`. The matching itself is correct —
1,030 matched + 54 joined + 5 departed = 1,089, and the register row counts
(July 1,035 / August 1,084) agree.

---

## 3. Root causes

### R1 — `Gross Earnings` / `Net Pay` are recognised, then thrown away

Three separate mechanisms could classify these columns, and all three miss:

1. **The wizard's auto-detection is an exact-match table of six literal
   strings** — `upload-modal.tsx:632`:
   `"Employee ID"`, `"Employee Name"`, `"Full Name"`, `"Department"`,
   `"Gross Salary"`, `"Net Salary"`. `Gross Earnings` and `Net Pay` are not in
   it. (`Employee ID`, `Full Name` and `Department` *are*, which is why the
   people, names and departments all came through correctly.)
2. **`suggestColumnRole` has no role for gross or net at all.**
   `SNAPSHOT_FIELDS` is `["hire_date", "termination_date", "fte"]`
   (`packages/types/src/upload.ts:14`). Gross and net are expressible only as
   the two booleans `isGrossSalary` / `isNetSalary`, which nothing but the
   exact-match table sets.
3. **`classifyComponent` *does* recognise them** — and that is the irony.
   Probed against the repo's own code, every one of `Gross Earnings`,
   `Net Pay`, `Gross Pay`, `Total Gross`, `Gross Salary`, `Net Salary` returns
   `category: "ignore", rule: "total-column"`
   (`packages/payroll-core/src/annual/classify.ts:1075`, `isTotalColumn` at
   `:775`). The system knows precisely what these columns are. It uses that
   knowledge only to refuse them as components — correctly, which is why
   earnings were not doubled — and then nothing picks them up as the totals
   they were identified as.

There is also a **second, unused vocabulary**: `ROLE_KEYS` in
`packages/ai/src/column-mapper.ts:116` accepts `gross`, `gross_pay`,
`grosspay`, `net_pay`, `netpay`. It would have caught `Net Pay`. It is not the
path the wizard uses. This is the "two vocabularies for one job" pattern
CLAUDE.md warns about repeatedly.

The pack's own README instructs the admin to **manually** map `Gross Earnings`
and `Net Pay` — so the pack author already knew auto-detection would not find
them. That manual step is undiscoverable and, when skipped, silent.

### R2 — Nothing requires, or warns about, an unmapped gross/net

- `processor.ts:274-275` — `const gross = grossMapping ? Number(...) || 0 : 0;`
  No mapping, no error: the value is simply 0.
- `validate.ts:289` and `:310` — every gross and net validation sits *inside*
  `if (grossMapping)` / `if (netMapping)`. No mapping, no checks.
- `validate.ts:401-403` — **the reconciliation gate is skipped entirely when
  either mapping is absent**:
  ```ts
  const registerRows =
    grossMapping && netMapping ? reconcileRows(...) : [];
  ```
  Identity 1 (`Σ earnings = gross`) would have failed by the entire 31.9M.
  The one check that catches this is gated on the thing that is missing.
- Control totals are optional. Left blank they report "not supplied", so the
  last backstop is opt-in.

Net effect: the register imports with, in the pack's own words, "no errors and
no category questions".

### R3 — Every upload path hardcodes `currencyCode: "USD"`

`upload-modal.tsx:835` (check), `:1056` (batch check), `:1134` (batch import),
`:1193` (single import) all send the literal `"USD"`. The company-aware
`batchCurrency` (`:1441`) is used for **display only**.

Server-side, `payroll-periods.ts:558` stores
`validation.detectedCurrency ?? input.currencyCode`, and `detectedCurrency` is
derived from a currency *column* in the file (`validate.ts:350`). The Tidewell
registers have no such column, so it is `null` and the hardcoded `"USD"` wins.

So the company is AUD and every stored period is USD. The two screens then
read different sources:

- **Comparison** uses the company's currency — `comparisons.ts:240`,
  `company?.currencyCode ?? "USD"` → **AUD**.
- **Annual** prefers the company's currency only if the year's periods actually
  carry it, else falls back to the most frequent stored one —
  `annual.ts:812-816` → **USD**.

Hence AUD on the Dashboard and USD on Annual salaries, for the same data.

This is a *known* finding. `comparisons.ts:229-238` already records it in
prose: "The two periods also carry a `currencyCode` each, and nothing checks
that they agree with each other or with this one… recorded as a finding rather
than guessed at here." It has now happened in production.

### R4 — No last line of defence

A register where every row's gross and net is 0 while components total 31.9M is
not a payroll. Nothing anywhere asserts that.

---

## 4. What is **not** broken

Worth stating plainly, because it narrows the work and because the Australian
support is largely good:

- **The Australian vocabulary is correct.** Probed against the real 42-column
  header row: `PAYG Withholding` → `income_tax`; `Superannuation Guarantee
  Contribution` → `social_security_employer`; the seven allowances →
  `allowance`; `Overtime (1.5x)` / `(2.0x)` → `overtime`; both bonuses →
  `bonus_commission`; the four termination lines → `other_earning`; `Base
  Hours` / `Overtime Hours` → quantities; `Start Date` / `Termination Date` /
  `FTE` → snapshot fields; `Site`, `Job Title`, `Contract Type`, `Pay Type` →
  dimensions. All correct.
- **Income tax and social security figures are right.** No fix needed.
- **Employee social security `0.00` is correct** for Australia.
- **Earnings balance and Unreconciled balance are arithmetically correct.** The
  annual engine is computing faithfully from wrong inputs. They are not
  separate bugs.
- **Matching, joiners and leavers are correct.**
- **The chart colour logic is correct** (see B5).

---

## 5. Fix plan — Part A: the register reaches the product intact

### A1. Teach the classifier which side a total column is on
`packages/payroll-core/src/annual/classify.ts`

`isTotalColumn` (`:775`) already identifies these columns. Add an exported
`totalColumnSide(key): "gross" | "net" | null` beside it, and carry the side on
`ClassificationReason` so one vocabulary answers both "is this a component?"
and "is this the gross line?".

Tests: `Gross Earnings`, `Gross Pay`, `Total Gross`, `Gross Salary` → `gross`;
`Net Pay`, `Net Salary`, `Nett Pay`, `Take Home Pay` → `net`; `Base Pay` →
`null`. **Negative cases matter most**: `Gross Earnings YTD`,
`Gross (Last Period)`, `Net Movement` must not be claimed as this period's
totals — check them against `TOTAL_EXCLUSIONS`.

*Acceptance:* unit tests in `annual/classify.test.ts`, no change to any existing
`classifyComponent` result.

### A2. Make the wizard use it
`apps/web/src/components/payroll-periods/upload-modal.tsx:632`

Replace the six-string `identifierHeaders` table with the shared helper: keep
the exact matches as a fast path, then fall through to `totalColumnSide` for
gross/net, and to a shared identifier vocabulary for ID / name / department.

Fold `ROLE_KEYS` (`packages/ai/src/column-mapper.ts:116`) into that same
vocabulary so there is one list, not two. Deleting the second vocabulary is the
point of the step — leaving both is how this recurs.

*Acceptance:* a test that feeds the real 42-header Tidewell row through the
wizard's own suggestion function and asserts `isGrossSalary` on
`Gross Earnings` and `isNetSalary` on `Net Pay`.

### A3. Refuse an import whose total columns are unmapped
`apps/web/src/server/upload/validate.ts`

Add a check that runs *outside* the `if (grossMapping)` guards: when no column
carries `isGrossSalary`, or none carries `isNetSalary`, and the file contains a
column the classifier calls a `total-column`, raise an **error** naming that
column — "`Gross Earnings` looks like this register's gross total but is not
mapped as one."

An error, not a warning, on the precedent already set for duplicate employee
IDs at `validate.ts:276`: *"The register is what has to be corrected, so the
gate is at the door."* A warning would have been dismissed exactly as this was.

Where the file has **no** total-column candidate at all, a warning is right —
some registers genuinely have only components — but it must be visible in step
4, not silent.

*Acceptance:* `payrollPeriods.ingest` refuses the Tidewell July file with gross
and net unmapped, naming both columns; accepts it once they are mapped.

### A4. Stop skipping reconciliation
`apps/web/src/server/upload/validate.ts:401-403`

With A3 in place this is largely moot, but the asymmetry should go: the wizard
must not let an admin past step 4 while reconciliation reports "not checked"
*because* a total column is unmapped. "Not checked" is the correct third answer
(the code is right to distinguish it from a tick) — it just must not be
passable in this specific case.

### A5. Stop hardcoding USD
`apps/web/src/components/payroll-periods/upload-modal.tsx:835, 1056, 1134, 1193`

Send the company's currency (the `batchCurrency` value already computed at
`:1441`) on all four calls.

Add a server-side guard in `payrollPeriods.ingest`: refuse, naming both values,
when the incoming `currencyCode` differs from the company's and no
`detectedCurrency` justifies it. A client that can silently mislabel the
tenant's money is the bug; fixing only the client leaves the hole.

### A6. Make the comparison refuse a currency mismatch
`apps/web/src/server/routers/comparisons.ts:229-240`

Implement the finding already recorded in that comment. If the two periods
disagree with each other or with the company, refuse with a message naming
which period carries which currency — the same shape as the existing
reversed-pair refusal. A variance across two currencies is meaningless, not
merely mislabelled.

### A7. A last line of defence
`packages/payroll-core/src/aggregator.ts`

Raise a company-level warning when every compared row has gross 0 **and** net 0
while component totals are non-zero. This is the assertion that makes this
class of bug impossible to present as a confident number again.

Separately, the "Pay run cost" card must not describe itself as "gross plus
employer costs" when gross is 0 — it should say the gross is missing.

---

## 6. Fix plan — Part B: the Annual Dashboard

**B1 — Gross, Net, Earnings balance, Unreconciled balance, Employee
deductions, and both rates need no annual-side fix.** They are correct
computations over `gross = 0`. A1–A3 fix all of them at once. Re-verify rather
than re-engineer.

**B2 — Income tax and social security need no fix.** Verified correct to the
cent against the raw register.

**B3 — Guard the balancing lines against a missing gross.**
When gross is 0 and mapped earnings are non-zero, the bridge panel should say
"Gross is not mapped for these periods" instead of printing
`−31,888,929.43`. The number is honest; it is also unreadable as a statement
about a payroll. Same for `Unreconciled balance`.

**B4 — The em-dash rates are correct behaviour** (income tax over a zero
gross). Their caption should name the reason, consistent with B3.

**B5 — The "Actual and forecast by period" chart.**

The colour logic is **not** broken. `fillFor` (`annual-periods-chart.tsx:67`)
gives `actual` a solid `CHART.current`, which resolves to
`var(--cv-chart-current)` → `var(--cv-ink)` — solid dark in both themes.

The leading explanation for "paid months are transparent" is the same root
cause:

- the chart's default metric is **net** (`:178`, `useState<Metric>("net")`),
  and net is 0 for every period, so every actual bar is **zero pixels tall**;
- a `missing` slot, by contrast, draws `MissingOutline` through Recharts'
  per-bar `background`, which spans the **full plot height** regardless of
  value (`:91`, and the comment at `:83` explaining exactly this hazard);
- so the only visible marks on the chart are the months with no data, and the
  paid months are invisible — precisely the inversion described.

This is worth confirming before changing anything: switch the chart's metric
control to **Gross** and see whether the paid months reappear. If they do, B5
is fixed by A1–A3 and only the two hardening items below remain. If they do
*not*, the cause is elsewhere and this section needs reopening.

Two genuine improvements regardless:

- **An `actual` period whose value is legitimately 0 is indistinguishable from
  no data.** The codebase already reasoned through this for `missing` and
  solved it with a full-height background mark; the same reasoning applies to a
  zero-valued actual. Draw a baseline tick or a minimum-height stub.
- **`forecast` is `fill: "none"`** — genuinely transparent, by design. That is
  defensible on its own, but combined with zero-height actuals it reads as "the
  chart is empty". Consider defaulting the metric to **gross**.

---

## 7. The existing production company

The Tidewell periods already in production are **unrecoverable in place**:
`gross_salary` and `net_salary` are 0 on every row, and the source values were
never stored. They must be **deleted and re-uploaded** after A1–A3 ship.

Re-uploading *before* the fix does not help:

- gross/net would need mapping by hand on all 24 files, and
- the currency would still store as USD on every path (R3), so the Annual view
  would still read USD.

No migration can repair the rows, because the numbers are not in the database
to repair from.

---

## 8. Acceptance

Re-upload the 24 Tidewell registers with the fixes in place and check:

| Check | Expected |
|---|---|
| Aug 2024 vs Jul 2024, pay run cost | gross 9,950,808.04 → 11,312,550.04 |
| Same comparison, employees affected | far more than 0; the 1.25m of August performance bonuses must appear as a driver |
| Currency, both screens | AUD on Dashboard **and** Annual salaries |
| FY2024-25 gross | AUD 140,293,587.99 |
| FY2024-25 employer super | AUD 13,791,650.69 |
| FY2024-25 total employment cost | AUD 154,085,238.68 |
| Annual bridge | Gross non-zero, Earnings balance ≈ 0, Unreconciled balance ≈ 0 |
| Periods chart | paid months drawn solid on both Gross and Net |
| Warning volume | about 180 across the 23 comparisons |

The pack's `ANSWER_KEY.md` lists five planted mistakes (M1–M5) for a final
check. Two of them were addressed in PR #57 (the company-note masking of an
outlier, and the seven false duplicate-payment criticals on new starters);
**M1 additionally depends on net being present**, since it surfaces as a
net-change flag, so it could not have fired at all against the current data.

Keep `ANSWER_KEY.md` away from anyone being shown a demo.
### Verified, 24 December 2026

Jul and Aug 2024 were ingested through `payrollPeriods.ingest` against a real
Postgres (PGlite), with the mappings the wizard's own `suggestIdentityRole`
produces for the real 42-header row — no hand-mapping anywhere:

| Check | Result |
|---|---|
| Stored gross | 9,950,808.04 → 11,312,550.04 |
| Stored currency / status | AUD, `ready`, both periods |
| Comparison currency | AUD |
| `summary.grossNetUnmapped` | `false` |
| Employees affected | **1,089** — 384 increased, 553 decreased, 93 unchanged (was 0, all "unchanged") |
| Top driver | **Performance Bonus +1,245,719** — the August bonus run, as the table above requires |
| Annual bridge | gross 21,263,358.08, net 15,786,611.08, employer costs 2,169,972.59 |
| Earnings balance / Unreconciled balance | **0 and 0** (was −31,888,929.43) |
| Annual currency | AUD |

The test is not committed: it reads the registers from outside the repo, so it
cannot run in CI or on another machine. What *is* committed covers the same
chain on fixtures — `provision-and-ingest.test.ts` asserts that `ingest`
refuses an unmapped total column, writes no period when it refuses, and stores
10,502.30 / 7,909.30 rather than 0 / 0 once mapped.

Still outstanding, and needing the real database: the full 24-register
re-upload, the FY2024-25 totals, the ~180 warnings across 23 comparisons, and
the chart drawn solid on both metrics.

