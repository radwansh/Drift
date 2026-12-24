# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Drift — multi-tenant SaaS for payroll. Three features share one data model:

- **Comparison** — upload a payroll file per period; the app matches employees across two periods, diffs salary components, flags anomalies, and renders a dashboard with an AI-written narrative.
- **Annual salaries** — calendar- or fiscal-year totals for one company, with a forecast for the rest of the year, department and statutory breakdowns, a budget, and written insights.
- **Employee File** — a read-only per-person payroll record assembled across periods, keyed on `employee_snapshots.employee_external_id`: every slot in the range with its kind, the gross-to-net bridge, the reconciliation tie-outs, the component history and the KPIs. It forecasts nothing and writes nothing, and there is **no AI narrative on it** — see `docs/EMPLOYEE_FILE_PLAN.md`.

pnpm workspaces + Turborepo. Node >= 22, pnpm pinned to 11.8.0 via `packageManager`.

## Commands

Run from the repo root unless noted.

```bash
pnpm install --frozen-lockfile    # lockfile is committed; keep it authoritative
pnpm dev                          # turbo dev -> next dev on apps/web (port 3000)
pnpm build                        # effectively just `next build`; see "No build step" below
pnpm typecheck                    # tsc --noEmit in all 5 packages; currently 0 errors
pnpm lint                         # eslint; currently 0 errors, 17 warnings (all in apps/web)
pnpm test                         # all three test projects
pnpm format                       # prettier --write across the repo
```

Turbo stops the whole run at the first failing task. To see every package's result, add `--continue`. It has to go to turbo, not through the `pnpm run` script — `pnpm typecheck -- --continue` forwards the flag to `tsc`, which fails with `TS5023`:

```bash
pnpm exec turbo typecheck --continue
```

### Tests

Vitest, in three places. The root `vitest.workspace.ts` covers `packages/*`; `apps/web` has its own `vitest.config.ts` and is **not** in that workspace, so `pnpm test` (turbo) is the only command that runs everything.

```bash
pnpm --filter @saas/payroll-core test                                       # one package
pnpm --filter @saas/payroll-core exec vitest run src/annual/forecast.test.ts # single file
pnpm --filter @saas/payroll-core exec vitest run -t "earnings balance"       # by name
pnpm --filter @saas/web exec vitest run test/annual-router.test.ts           # web (needs PGlite)
```

Web tests run against a real Postgres (PGlite, in-process) — see "Testing against a database" below.

### Database

Drizzle + Neon serverless Postgres. Scripts live in `@saas/db`, exposed at the root:

```bash
pnpm db:generate                  # drizzle-kit generate -> packages/db/src/migrations
pnpm db:migrate
pnpm db:seed                      # LOCAL ONLY — see "How a deployed database gets its schema"
pnpm db:backfill-period-totals    # rebuild per-period aggregates for existing history
```

`db:seed` writes three fictional companies. Check what `DATABASE_URL` resolves to before running it: Vercel's Preview and Development environments share one, so pointing at it from a laptop puts demo data in what every preview serves.

## Environment

`.env.example` documents every variable, but **two different files are read depending on the entry point**:

- `apps/web/.env.local` — Next.js (it does not auto-load `.env` from the monorepo root)
- `<repo root>/.env` — `packages/db/src/client.ts` and `drizzle.config.ts`, both hardcoded to `../../.env`

So DB/migration/seed scripts and the web app read different files. `DATABASE_URL` must be set in both for everything to work.

Only `DATABASE_URL` is needed to do real work. Clerk, Anthropic, Stripe, R2, Zoho, Resend and Upstash keys gate their own features, and each degrades rather than failing — see "Optional services degrade" below.

### How a deployed database gets its schema

**Nothing migrates at deploy time.** Vercel runs `next build` and nothing else — there is no build step, start-up hook or middleware that applies a migration. So a deploy can ship code that expects a schema its database does not have, and nothing notices on its own.

- **Production** is migrated deliberately, through `.github/workflows/migrate-production.yml`: `workflow_dispatch` only, gated twice — you type the word `migrate`, and the job names the **existing** `Production` environment so its required reviewer has to approve. The name must match repository settings exactly; naming an environment that does not exist makes GitHub create it on first run with no reviewers, which silently removes the gate. The run applies the migrations and then applies them again, and the second pass failing is a real failure — that is the only check that catches a migration which cannot survive a re-run. **`workflow_dispatch` only means a merge does not migrate**, and nothing reminds anyone: in December 2026 migrations `0016`–`0019` sat unapplied behind the approval gate while the deployed code already selected `payroll_periods.run_kind` and `comparison_runs.pair_span`, so `/api/schema-status` answered 503 and the periods list and Dashboard showed the drift message until the run was approved. Dispatch it as part of merging a migration, not afterwards.
- **Preview** gets its own Neon branch per pull request — created, migrated, and deleted when the pull request closes — through `.github/workflows/migrate-preview.yml`. `NEON_API_KEY` and `NEON_PROJECT_ID` **have been set as repository secrets since 8 November 2026**, and the workflow runs on every pull request. Its guard step — which fails and names the missing secret and the command that sets it — is still there and still the right shape: the first version of that workflow had no guard, never once succeeded, and spent months looking broken rather than unconfigured. **A guard that passes is not a run that succeeds.** With the secrets in place the failure that actually turns up is Neon's own `ERROR: branches limit exceeded`, which is a quota rather than a configuration fault and clears as open pull requests close and their branches are deleted.

Before that branch-per-pull-request worked, a preview pointed at whatever `DATABASE_URL` its Vercel environment held, and migrating it was a manual act someone had to remember. Forgetting is what produced `column "control_total_gross" does not exist` on the periods list and the dashboard: the code was at migration 0011 and the database at 0008. That column arrives in `0009_snapshot_dimensions_and_minor_units` and is declared in `packages/db/src/schema/payrollPeriods.ts`, so drizzle names it in **every** generated SELECT against `payroll_periods` — one missing column broke every query on the table, not just the control-total feature.

**Nothing may run `pnpm db:seed` against a deployed database.** Vercel's Preview and Development environments share **one** `DATABASE_URL`, so that script run from a laptop writes into what preview serves — which is why Acme Corp, GlobalTech Ltd and EuroSoft GmbH sat in the shared preview/development database for five months. A preview or production database holds only what a user uploaded, and nothing else, ever. The preview workflow's seeding step is gone, and the rule is enforced in two places rather than only written down:

- **`packages/db/src/seed/index.ts` refuses to run against a non-local host**, printing the host it resolved either way, and `ALLOW_SEED=1` is the only override. This is the one that matters: the five-month incident was a laptop, and "check what `DATABASE_URL` resolves to first" is a rule that depends on remembering.
- **`ci.yml` fails a build when a non-comment line in `.github/workflows/*.yml` contains the literal `db:seed`.** That is narrower than it sounds — it does not scan composite actions under `.github/actions/**`, and it does not catch the script invoked by another name (`tsx src/seed/index.ts`). It closes the copied-step route, not every route.

**When drift happens anyway**, `apps/web/src/server/schema-drift.ts`, wired into `server/trpc.ts`, replaces the driver's sentence with "9 of 12 migrations are applied; … are not". It has to be, because `payroll-periods/page.tsx:285` and `dashboard/page.tsx:130` both render `{error.message}` verbatim — into a `Notice tone="danger"` since the Ink & Signal rebuild, an `AlertDescription` before it — and `app/error.tsx:25` does the same for anything that escapes a page. A raw Postgres string is a user-facing string. `GET /api/schema-status` reports the same applied-versus-expected without waiting for anyone to hit an error — 200 in step, 503 behind — and is the thing to check after a deploy and after a migration. It is listed in `middleware.ts`'s `PUBLIC_ROUTE_PATTERNS`, and must stay there: the matcher catches every path without a dot in it, so an unlisted route answers a 307 to `/sign-in`. It shipped unlisted, which made it useless for the one case it exists for — a database too far behind to serve the sign-in page either. `test/public-routes.test.ts` pins it. Both work out *which* migrations are pending from the **row count** in `drizzle.__drizzle_migrations`, because that table stores a hash and a timestamp and **not** the tag, so there is nothing to join on by name; drizzle applies strictly in journal order and writes one row each, so N rows means the first N entries of `migrations/meta/_journal.json` are applied and the rest are not.

## Architecture

### The comparison pipeline

`@saas/payroll-core` is pure, dependency-free domain logic — no DB, no network, no framework. `runComparison()` in `comparator.ts` composes the stages in order:

```
matcher      group both periods by employee externalId, pair them, collect duplicate ids
classifier   assign status: unchanged | increased | decreased | new | departed
differ       per-component deltas (absolute + percentage)
delta-calculator   null-safe arithmetic on gross/net
life-events  leaving | first_full_period | id_reused, from hire/termination dates
anomaly-detector   per-employee flags (info | warning | critical)
aggregator   roll everything into AggregatedSummary for the dashboard
```

Dashboard changes usually mean changing `AggregatedSummary` in `payroll-core/src/types.ts` and the corresponding `compute*` function, not the React components.

**Every stage that asks "what kind of component is this?" takes the company's own answer.** `ComparisonOptions.categoryOf` and `AnomalyOptions.categoryOf` default to `classifyComponent`, and `routers/comparisons.ts` passes a resolver built from `component_categories` — the same `saved ?? classifyComponent` order `annual/summary.ts`, `employee/file.ts`, `reconcile.ts` and the workbook all use. Before that the detector called `classifyComponent` directly, so an answer a payroll admin gave in the upload wizard reached the gate and the annual engine but **not** the comparison: base pay was whatever the built-in vocabulary happened to recognise. A heading it did not know was simply not base pay, so in any period an employee was paid only through that heading their base "fell 100%". The vocabulary learning more headings narrows this but cannot close it — a company's own pay item is the case that always remains.

The same resolver reaches the **periods list's reconciliation badge** (`routers/payroll-periods.ts`), which read the built-in classifier alone and so judged a register by rules its own company had already overridden. That query rides inside the page's `db.batch` and the list now costs **3** round trips rather than 4, asserted exactly in `test/reconciliation-gate.test.ts`.

**The company's own anomaly tolerances reach the comparison too.** `comparisons.run` passed only `{ currency }`, so it judged a pair by the built-in thresholds while the Employee File passed `scope.tolerances` — the two could disagree about the same people in the same period. It now passes `parseTolerances(settings.tolerances)`, the same parser `server/employee-file/scope.ts` exports, so a company gets one answer rather than one per screen.

**A run records how its two periods sit in the calendar.** `comparison_runs.pair_span` (migration `0019`) holds whether the pair is adjacent, how many slots it skips and which, worked out with `assignSlot` and never by comparing end dates. `spanNoteOf` in `lib/pair-span-note.ts` turns it into the line the Dashboard and Detailed View append to their lede — "spans 9–22 Aug 2026 (not uploaded)" for the one US pair that crosses the fortnight nobody uploaded. **A `null` span is a row written before 0019 and renders as nothing**, never as "adjacent": that would be a guess about a pair nobody measured. A **reversed** pair is refused outright, with a message naming which period is the earlier one, because every figure in a backwards comparison is sign-flipped and each one reads as a real movement.

**The distribution and the statuses agree now.** `computeDistribution` put anyone within ±0.01% of last period's net into "unchanged" while `employeesAffected.unchanged` used the status classifier, so the chart could say 1 where the card said 0, and the next band was labelled "1–10%" though it started at 0.01%. Both read the classifier's own rule now, and a band is labelled by what it holds ("up to 10%", "more than 10%"). `color` on a bucket is **optional and no longer written** — it put red on decreases and green on increases, the opposite of Ink & Signal, and the chart always ignored it in favour of `bucketColor` — but it stays on the type, because narrowing it would make every stored summary fail to parse.

### Employer costs: what is compelled, and what the employer chose

Five categories arrived in migration `0013`: `retirement_employee`, `benefits_employee`, `retirement_employer`, `benefits_employer` and `payroll_tax_employer`. Before them, every employer cost that was not social security went to `other_employer_cost` and every employee deduction that was not tax went to `other_deduction`, so a 401(k) match was indistinguishable from workers' compensation and a health premium from a garnishment.

**What that cost.** The "Taxes and social security" KPI added `statutory.employerOnCostTotal`, which is *every* employer cost, so the US year counted 334,480.00 of health insurance and 79,010.17 of 401(k) match as tax. The card read 1,327,381.42 while the Statutory panel on the same page read 893,580.69 — two figures off one summary, disagreeing by the whole benefits bill. Separately, `employerOnCostRate` was employer *social security* over gross while `employerOnCostTotal` was every employer cost, so the rate said 7.4% against costs that were 22.13%.

Four figures are now defined once, in `summary.ts`, and the card and the panel both read them: `employerOnCostTotal` (every employer category) with `employerOnCostRate` over the same numerator, `statutoryEmployerTotal` (`social_security_employer` + `payroll_tax_employer`), `taxesAndSocialSecurity` (income tax + employee social security + statutory employer) and `benefitsAndRetirementEmployer`.

**The compulsory Australian Super Guarantee stays in `social_security_employer`.** Moving it would change what the Payday Super check measures and what every existing Australian row means. Only super *above* the guarantee is `retirement_employer`.

**A hard-coded pair of employer categories is the bug to look for.** Three places named `social_security_employer` and `other_employer_cost` outright, and each silently dropped the new categories the moment they existed: `sumEmployerCosts` and the per-period row in `summary.ts` (the actual total employment cost fell by the whole match and premium — on the register, not in a forecast), and `reconcile.ts`, where an employer cost not recognised as one is counted as pay. `forecast.ts` has its own `RECURRING`/`STATUTORY` split and needed all five adding, or they forecast as nothing. Use `EMPLOYER_COST_CATEGORIES`.

**Variable pay moving is the payroll working, not an anomaly.** A sales team paid commission monthly on a fortnightly payroll swings every other period by design, and the US year raised **345** `net_change_beyond_tolerance` warnings on that alone. Two rules quiet it without deleting anything:

- **Per employee**, in `checkNetChange`: when at least 80% of the movement in **gross** is `bonus_commission`, the flag becomes `info` and says so. Gross, not net, because commission is taxed and the share against net reads above 1. `AnomalyOptions.variablePayHistory` — that employee's earlier `bonus_commission` totals, supplied by `routers/comparisons.ts` from the six periods before the pair — escalates it back to a warning when this period is more than twice the largest before it, so a best-ever month is still looked at. Omitted, the result is quieter rather than noisier, which is the safe direction for an option a pure test will not pass.
- **Per company**, in `runComparison` after the results exist: when the same component moves the same way for more than half the people compared, `computeCompanyNotes` raises **one** `companyNotes` entry and the per-person warnings for it become info notes naming the event. This has to run outside the detector, which sees one employee at a time. It is also what finally quiets an annual bonus: the bonus is larger than any commission in the six periods before it, so the spike guard had escalated it back to a warning for *everyone*.

Together: 345 warnings to **6**, with 339 kept as info notes. The AU year is untouched — nothing in it is variable pay, so the doubled salary and the return from unpaid leave are still warnings.

**A company-wide note must not hide an individual outlier, and two tests stand between the note and the downgrade.** The rule found the driver component in the flag's text and downgraded the flag whenever that component appeared in any note, which on an ordinary construction payroll is a standing amnesty: overtime and base pay move for most of the workforce every month. Both tests read the person's own `componentDeltas`, never the description text.

- **Same direction.** A note carries a `direction`, and a movement against it is not the company's movement. In one December comparison overtime fell for 815 of 1,176 people while one person's overtime *rose* tenfold — 8.5 hours keyed as 85.0 — and that flag was downgraded along with the fall it was hiding behind.
- **Not an outlier.** `companyNotes[].medianAbsMove` is the median absolute movement of that component across the people it moved for, collected in `computeCompanyNotes`'s existing pass. More than `OUTLIER_MULTIPLE` (3) times it stays a warning. The median rather than the mean, because a mean that includes the outlier is raised by it — an error lifting its own ceiling. Guarded on a positive median, so a note with no yardstick downgrades as before.

`exposure` is untouched either way: what the money is does not change because the company moved too, only whether anybody is asked to look.

**A part period is not a sample, and that is what `possible_duplicate_payment` kept getting wrong.** `checkDuplicatePayment` takes the median of a person's earlier base pay and raises a **critical** when this month is an exact multiple (2x or 3x) of it, within a cent per multiple. A median of *months* cannot take a fraction of a month as a sample. `isPartPeriod` in `part-period.ts` is the one test — a period holding the person's hire or termination date — extracted from `workingDayShare`, which answered the same question but only alongside the day-counting arithmetic.

The exclusion is applied in **three** places, because the sample is assembled in three: `routers/comparisons.ts` and `employee/flags.ts` keep part periods out of `AnomalyOptions.basePayHistory`, and `checkDuplicatePayment` keeps them out of the **previous side**, which joins the sample inside the detector rather than in the caller. Miss any one and the bug survives. The Employee File passes `previousPeriod` and deliberately **not** `currentPeriod`: the detector's own part-period rule needs both and so stays dormant, which is wanted — the file raises `part_period_overpaid` itself over the whole series, and a second pairwise copy would report one short month twice.

The old guard — two samples at least — looked like it covered this and did not. It only ever caught a part period sitting in the **pair**. Once a starter has one full period behind them the part period moves into the history, the sample reaches two, and the median is the mean of a part month and a full one, which the next full month is almost exactly twice: 2 working days in August plus 21 in September equal October's 23. Seven new starters and rehires across two Australian construction years were flagged this way, none of them a duplicate payment. Note that this rule is about one *payment* being made twice, and is a different thing from the duplicate *rows* described under "Duplicate employee rows: three answers, on purpose" below.

**`componentBreakdown` is money; `quantityBreakdown` is not.** The aggregator summed every component into one list, so hours columns were drawn on a currency axis — "Ordinary Hours" led the Australian chart. Quantities (`other_quantity`, `absence_days`) now have their own list, formatted with `formatRatio` and never `formatMoney`; `ignore` appears in neither. Each entry carries its `category` so a chart can group earnings, deductions and employer costs. `employeeCount` counts a movement of at least the currency's smallest unit — it counted anybody whose delta was non-null, a change of zero included, so every component reported the whole compared population.

**A life event is a second axis, and the five statuses did not grow.** `status` stays `unchanged | increased | decreased | new | departed`: it is a stored column on `comparison_results`, it buckets the distribution, and widening it would change the meaning of rows already in the database. `lifeEvent` on `ComparisonOutput` is orthogonal — somebody is both "decreased" **and** "leaving", and the reader needs both. The three values come from `life-events.ts`:

- **`leaving`** — a termination date inside the current period, or a component whose classifier rule is `termination-pay`. `departed` means "absent from the current register", so it can only ever notice the period *after* the final pay; May→June 2027 of the AU year reported 0 departures with a termination dated the 11th on the row.
- **`first_full_period`** — a hire date in the *previous* period. Somebody who started on 12 October is up 46.7% in November, and that is the payroll working.
- **`id_reused`** — both rows present, and the name **and** the hire date both differ. Two facts: a rename alone is a marriage, a changed hire date alone is a correction.

A life event rewrites only the **pay-movement** flags (`net_change_beyond_tolerance`, `base_rate_change`) into `info` notes that explain the movement. **Critical flags survive untouched** — a negative net is a negative net, and `paid_after_termination` is more interesting on a leaver, not less — and so do mapping warnings like `employer_contribution_missing`, which leaving does not explain. The downgrade is per flag, never per employee; blanket-downgrading an employee is how a real problem hides behind a life event.

**The comparison cannot see a reuse across a gap.** It holds two registers, so an id whose previous holder left four months earlier has no row on the previous side and reads as an ordinary new starter — which is what `samples/au-construction-fy2027/ANSWER_KEY.md` says of QH-1018 itself. The Employee File is where that is caught, as a critical flag. Do not try to infer it pairwise.

### The annual engine

`packages/payroll-core/src/annual/` is the other half of the domain logic, also pure. `computeSummary()` in `summary.ts` is the single entry point; everything else feeds it.

```
slots.ts      assignSlot/groupBySlot/splitCoverage — THE calendar model (see below)
periods.ts    generates a cadence's slot calendar for a year; de-duplicates re-uploads
classify.ts   component key -> Category, with the rule that matched
forecast.ts   projects remaining slots, and estimates missing past ones
headcount.ts  an adapter over employee/employment.ts — NOT a second definition
yoy.ts        like-for-like year-on-year, aligned by slot index
warnings.ts   structured warnings ({code, severity, title, detail, items, action})
scenario.ts   what-if layer on top of a computed forecast
fiscal.ts     fiscal-year boundaries; every year rule goes through here
```

**One slot model, used everywhere.** `assignSlot()` maps a payroll period onto a calendar slot (month, half-month, or nearest weekly/bi-weekly grid point). Coverage, labels, de-duplication, year-on-year and the prior-year forecast all go through it. Before it existed, five places matched periods to slots by exact end-date equality, so a 26th-to-25th payroll matched nothing and the same year simultaneously reported months missing, forecast one month twice, and labelled bars with raw ISO dates. **If you add anything that needs to know which period belongs where, call `assignSlot` — do not compare end dates.**

**A slot has two names, and the dated one is the label.** `ExpectedSlot.label` is the slot's dates — "9–22 Aug 2026" through `formatDateRange` — and `ExpectedSlot.code` is the counted form (`BW17`, `W5`, `Jan`, `B1 Jan`) for a chart axis that cannot fit 26 dated labels. Both are on `AnnualPeriodRow` and on `HeadcountFlowPeriod`; charts put `code` on the axis and `label` in the tooltip and in `ChartFrame`'s hidden data table. Before this, a bi-weekly slot was `BW17` everywhere, so the one fortnight of the US year nobody uploaded was reported as "BW17, estimated" on screen and in the workbook and a reader could not tell which two weeks that was. **`shortPeriodLabel` is gone** — it shortened a label by *parsing the prose* ("Jan 2026" split on a space), which only worked while every label was generated to a shape it knew; its doc comment in `annual-utils.ts` is the gravestone. Read `row.code`.

**One calendar-month view, on two bases.** `AnnualSummary.monthly` (`annual/monthly.ts`) is `{ accrual, cash }`, derived from `periods` so it costs no query and the panel's toggle is a client-side switch. Accrual splits each period across the months it touches by **weekdays** — not calendar days, because a fortnight's halves do not hold equal working days and the month boundary lands on a weekend as often as not — and cash puts each period whole in the month of its pay date, falling back to the period end (`payDatesKnown` reports which). Nothing in the product had a calendar-month figure at all: by period end the US year reads 388,535.10 for May 2026 against April's 260,786.19, a 49% "rise" that is three pay days against two, where the accrual figure is 268,357.43. Each accrual month also splits into `grossPaid` and `grossAccrued` — the month-end accrual, 116,383.61 at 30 September 2026 — and reports `uncoveredWeekdays`, because by a year's own rows December stops at the last period end. A month's `kind` is the **weakest** evidence behind it (missing > estimated > forecast > actual), never the commonest.

**The *tax* year is a company setting; the dashboard's year is not.** `companies.settings.statutoryYearBasis` is `period_end` (every company today) or `pay_date`, owned by `annual.setStatutoryYearBasis` (an `editorProcedure`, which clears `summaryMemo`) and refused by name in `settings.updateCompany`. The type and its label live in `annual/fiscal.ts` with every other year rule; `server/statutory-year.ts` applies it as `COALESCE(pay_date, period_end)` — so a company that switches before mapping a pay-date column sees no change rather than an empty year, and nothing ever *infers* a pay date. US wage bases and W-2s go by the pay date: the 2026 Social Security maximum applies to wages *paid* in 2026, so reading the period end overstates the earlier year (somebody looks to have crossed a maximum they had not) and understates the later one (somebody who did is not flagged). It reaches `readUsYearToDate` — where it moves **both** the period's own tax year and the window of earlier periods, or a pay-date year's wages would be summed against a period-end year's limit — plus the exceptions report's tax-year grouping and the upload wizard's data check.

**It deliberately does not move the annual dashboard's own year, and this is the part not to "fix".** That year is a **slot calendar**, and `assignSlot` places a register on the slot its own end date falls in — so selecting a year's periods by pay date without a calendar shifted to match **loses** the boundary register rather than moving it. Probed against the real pipeline, not reasoned about: a December 2026 monthly register paid on 8 January 2027 made 2026 read 1 uploaded where 2 was right, and 2027 read 0. Moving it needs a calendar generated by pay run, which changes what `AnnualPeriodRow.label` and `.end` mean for every cadence; that is its own piece of work. The monthly view's **cash basis** is the part of the question the dashboard does answer. **The Payday Super check keeps its own period-end window** (`server/payday-super.ts`) — it is Australian-only and Australian reporting goes by the period end.

**`EXTRA_PAY_PERIOD` is raised for a 53-week or 27-fortnight year**, naming the extra run by its dates. 52 × 7 is 364, so the calendar gains a run every five or six years; `computeYoY` was already like-for-like (it aligns by slot index) but `forecastVsLastYearPct` is a full year over a full year and counted the extra run as growth — +7.89% against a like-for-like +4.12%, with nothing saying why.

**One definition of "employed" and "paid", and it is not in this folder.** `packages/payroll-core/src/employee/employment.ts` owns it, and the annual engine, the comparison and both Employee File procedures call it rather than each deciding again. Before it, the Employee File *list* read `hire_date` and `termination_date` while the annual engine decided who joined and left from whether an id appeared in the next upload, so the two disagreed about the same company by construction — the AU KPI card said 50 for June 2027 against the list's 49, and turnover read 8.3% over 4 leavers against a register holding 5 and 10.5%.

- **Employed at period end** — a row in the period, `hire_date` on or before the period end (or unknown), and no `termination_date` on or before it. This is `AnnualPeriodRow.headcount` and what the KPI card leads with.
- **Paid in the period** — gross is not zero. `AnnualPeriodRow.paid`, printed underneath as "N paid". The two differ by exactly the people a final pay covers.
- **Average headcount** is the mean of the period-end employed figures, and it is the denominator for turnover, cost per head and the department table. The forecast **holds** the last period-end employed figure, not the last paid count.
- **Leaver in P** — the termination date falls in P, once per employment spell. With no date mapped, the fallback is the last paid period of an id absent from the next **two** uploaded periods, so one forgotten month is not a departure; inside the final two periods, and whenever no row in range carries a termination date at all, the answer is **"not yet known" and never 0**. An id absent for up to three periods that returns with the same `hire_date` is "not paid (possibly unpaid leave)", not a leaver — that reading counted an unpaid workers' compensation month as one leaver *plus* one joiner.
- **Joiner in P** — the hire date falls in P, **the first period of a year included**; fallback, the first appearance (or the prior-year roster). It reported `null` for the first period unconditionally, so a year whose intake is all in month one showed no joiners.
- **Turnover** annualises over the periods **elapsed**, counting the ones nobody uploaded; a complete year reports one figure, because "8.3% · 8.3% annualised" is not two facts.

`AnnualPeriodInput.headcount` is still the register's **row count** and still what the reconciliation tie-outs read. Do not conflate the two.

**Two balancing lines keep the bridge honest.** `other_earnings_balance` is gross minus the mapped earnings; `balance` is gross minus net minus the mapped deductions. Both are forecast like any other line. They exist because real uploads have unmapped columns, and without them the forecast silently omitted whatever was not categorised.

**`kind` on a period row is four-valued**: `actual`, `estimated` (a past slot with no upload, projected), `forecast` (the future), `missing` (a past gap left unestimated). The UI draws each differently; a missing month must never silently vanish from a chart.

The Employee File's `kind` is also four-valued and is a **different** four: `actual`, `duplicate`, `not_paid`, `missing` (`packages/payroll-core/src/employee/types.ts`). There is no `estimated`, because estimating one person's missing month is inventing a payment to an individual; and no `forecast`, because the file forecasts nothing. The two types are deliberately not shared — they look alike, and a substitution between them is exactly how an invented figure would reach one employee's record.

### Request flow

```
upload  -> apps/web/src/app/api/upload/route.ts
        -> server/upload/{parser,validate,processor}.ts
        -> employee_snapshots rows + period_component_totals aggregates
compare -> tRPC comparisons.run -> runComparison() -> comparison_runs + comparison_results
annual  -> tRPC annual.getSummary -> computeSummary() -> rendered by components/annual/*
employee file
        -> tRPC employeeFile.list / employeeFile.get
        -> packages/payroll-core/src/employee/* -> components/employee-file/*
```

tRPC is the only app API surface (`/api/trpc/[trpc]`); routers live in `apps/web/src/server/routers/`. The `api/webhooks/*`, `api/cron/*` and `api/test-*` routes are the exceptions. `api/cron/*` authorises on `CRON_SECRET` — Vercel sends it as `Authorization: Bearer <secret>` — answering 401 to a wrong or missing bearer and **503 when no secret is configured**, the way the Polar webhook refuses every delivery without its signing secret. Both are in `PUBLIC_ROUTE_PATTERNS` because the middleware matcher catches every dotless path and Vercel's scheduler follows no redirect; public to the matcher is not public to a caller.

**The upload wizard takes several files at once, and `planBatch` does the thinking.** `components/payroll-periods/upload-batch.ts` is pure and tested on its own: it orders the files, works out each one's period, and reports the gaps and the header mismatches before anything is written. **A file's own name wins over the sequence** — a name carrying dates is evidence, where "the period after the last one uploaded" is an inference — so named files are planned first and pushed into the running history, which is what stops an unnamed file being handed a period a named one has already claimed. A file with no derivable period gets `basis: "unknown"` and empty dates rather than a guess. Headers are compared through `headerKey`, which trims and lowercases but joins on NUL, so a column *order* change still counts as a different file. Checks and imports run sequentially and **carry on past a failure**, so one bad file does not strand the rest, and a single file still takes the original one-file path untouched. `findPeriodGaps` moved out of `components/payroll-periods/gap-rows.ts` to `lib/period-gaps.ts` so the periods list and the batch planner call one implementation.
**A register's own total columns are identities, not components, and both halves of that have to be wired.** `classifyComponent` has always recognised a total column and returned `ignore` — correctly, so `Gross Earnings` is never added to the earnings it is the sum of. Nothing then carried it to `employee_snapshots.gross_salary`. The wizard detected gross and net from a table of six literal strings (`"Employee ID"`, `"Employee Name"`, `"Full Name"`, `"Department"`, `"Gross Salary"`, `"Net Salary"`), `suggestColumnRole` has no role for either (`SNAPSHOT_FIELDS` is hire date, termination date and FTE), and `@saas/ai`'s `ROLE_KEYS` was a *second*, wider vocabulary that would have caught `Net Pay` and is not the path the wizard takes.

So an Australian construction register of 1,084 people imported with **gross 0 and net 0 on every row**, no errors and no category questions. The status classifier reads `netSalary`, so all 1,030 matched people were "unchanged", "employees affected" was 0, and both largest-movement cards read "None". The annual bridge reported an earnings balance of −31,888,929.43, which is the year's whole earnings total with a minus sign. Worst of all, the Dashboard's pay-run-cost card — labelled "gross plus employer costs" — showed **AUD 1,124,666.80, the employer superannuation alone**, against a real gross of 11,312,550.04: not a zero a reader distrusts, but a plausible figure that is not what its label says.

- **`totalColumnSide` in `annual/classify.ts`** answers which identity a total column states. Narrower than `isTotalColumn` three ways: a total of something else (`Total Deductions`) is not an identity; a total of another span (`Gross Earnings YTD`, `Cumulative Gross`) is refused, because storing a YTD gross as the period gross overstates everything and is worse than the zero it fixes; and a header naming both sides (`Gross to Net`) is refused rather than guessed. Its last line enforces the invariant that **it only ever claims a column `classifyComponent` already refuses as a component**, so widening the patterns cannot take an earning out of the bridge.
- **`suggestIdentityRole` in `ingest.ts`** is the one vocabulary for all five identity columns, used by the wizard and by `@saas/ai`. `ROLE_KEYS` is gone; do not add a second list. A closed set of exact identifier names wins first, then the record roles (or `Termination Date` could reach a money rule), then `totalColumnSide`.
- **An unmapped total column is an upload error**, in `validate.ts`, when the file carries a column the classifier can name — a warning only when it carries none, since a register of components with no total line is a real shape. It has to be an error because **`reconcileRows` is skipped when either identity is missing**: the one gate that would catch an unmapped gross was switched off by the unmapped gross. Do not relax the gate and leave that skip as it is.
- **`AggregatedSummary.grossNetUnmapped`** is the last line of defence: gross and net zero on both sides while components hold money. Optional on the type, so stored summaries written before it still parse; absent means "not measured", never "checked and fine". The Dashboard card and the annual bridge both read it and name the cause rather than printing the figure under a label it does not deserve.
- **`Nett Pay` was `base_salary`.** The British and Australian spelling missed every total pattern, reached the base rule on the word "pay", and booked the register's net total as an earning — doubling the payroll. `/\bnett\b/` is in `TOTAL_PATTERNS` now.

**One currency per tenant was a claim, not a check.** All four calls the upload modal makes — both data checks and both imports — sent a hardcoded `"USD"`. The server stores `detectedCurrency ?? input.currencyCode` and `detectedCurrency` comes from a currency *column* in the file, which most registers do not have, so an AUD company's periods were all written as USD. The comparison reads the company (`comparisons.ts`) and said AUD; the annual view prefers the company's currency only when the year's periods carry it and otherwise falls back to the most frequent stored one, so it said USD. One register, two currencies, two screens. The modal sends `companyCurrency` now, and `comparisons.run` **refuses two periods in different currencies** — a variance across two currencies is not a number — while taking the periods' currency when they agree and only the company's label disagrees, which is the legacy shape the hardcode left behind. Refusing that second case would lock a tenant out of their own payroll to fix a caption.

**A zero-valued `actual` period is drawn, not left blank.** `annual-periods-chart.tsx` gives a `missing` slot a full-height hatched background precisely because a zero-height bar is invisible — and an `actual` slot worth zero was just as invisible. With gross and net unmapped every actual period was zero on the chart's default metric, so the only marks left were the hatched months nobody had uploaded: the chart read as though the uploaded months were the missing ones. A two-pixel baseline stub in the bar's own colour now marks it.

**A period cannot be deleted once it has been compared.** Everything else cascades from `payroll_periods` — `employee_snapshots`, `period_component_totals`, `payday_super_*`, `anomaly_reviews` — but `comparison_runs.current_period_id` and `.previous_period_id` carry no `onDelete` rule, so `payrollPeriods.delete` and `.deleteAll` (the "Clear All" button) fail with `update or delete on table "payroll_periods" violates foreign key constraint "comparison_runs_previous_period_id_payroll_periods_id_fk"` — rendered verbatim on the periods list, which prints `{error.message}`. **Nothing in the product deletes a comparison run**: there is no delete procedure on `routers/comparisons.ts` and no `DELETE FROM comparison_runs` anywhere in the repo, so clearing a company's payroll needs SQL on that table first (`comparison_results` and `export_history` cascade from it, so the runs are the only row to name). Whether that becomes a cascade or a procedure is a migration-shaped decision, not a tidy-up; `docs/TIDEWELL_AU_FIX_PLAN.md` section 9 is the runbook that works around it.


#### The marketing pages bypass Clerk entirely

**Public was not enough, and that is the finding.** `clerkMiddleware` calls `authenticateRequest` *before* it invokes the handler that checks `isPublicRoute`, and when the result is a Handshake it returns the redirect itself — so the check never ran on the request that mattered. Production was on a Clerk **development** instance (`pk_test_`), whose handshake lives on `*.clerk.accounts.dev`, and that hop answers `X-Robots-Tag: noindex, nofollow` before bouncing back with a ~1,800-character token in the URL. Googlebot keeps no cookies and was still being redirected after 20 hops; a browser escapes after 3 and retries clean, which is why every manual check said the site was fine. Search Console reported "Excluded by 'noindex' tag" and then "Redirect error", and clarivo-app.com left the index.

So `MARKETING_ROUTE_PATTERNS` in `lib/public-routes.ts` is a second, narrower list — `/`, `/us`, `/au`, `/blog`, `/blog/(.*)` and the four legal pages — spread into `PUBLIC_ROUTE_PATTERNS` so the two cannot disagree. `middleware.ts` is no longer `clerkMiddleware` itself: it is a plain function that does the `/login` and `/signup` 308s, then returns `NextResponse.next()` for anything matching that list **without calling Clerk at all**, and delegates everything else. Nothing under those routes needs Clerk on the server — the marketing layout renders statically and the header's gate is the client-side `<SignedIn>`/`<SignedOut>` pair. Do not collapse it back into a single `clerkMiddleware` export. Any future market page (`/nz`) needs an entry in this list, in `sitemap.ts` and in `next.config.ts`'s `PUBLIC_PATHS`.

**A production build refuses a `pk_test_` key.** `assertCrawlableClerkInstance()` in `next.config.ts` throws when `VERCEL_ENV === "production"` and the publishable key is a development one. Preview and Development keep `pk_test_` and are untouched. A failed build cannot take the site down — Vercel leaves the previous production deployment serving — so the worst case is a deploy that does not ship, with a message naming the keys to set.

**`PUBLIC_PATHS` in `next.config.ts` is a third list and it had already drifted.** It carries the `X-Robots-Tag: index, follow` header and is written in Next's `source` syntax rather than Clerk's matcher syntax, so it cannot simply be the same array; `/au` was missing from it and was the one sitemap page with no header. `test/marketing-crawlable.test.ts` is what closes that: it walks every URL in `sitemap()` against `MARKETING_ROUTE_PATTERNS` *and* `nextConfig.headers()`, calls the exported middleware as Googlebot with a `pk_test_` key in the environment and asserts no 3xx and no `Location`, and pins the build guard both ways. A new post or market page is covered without an edit to the test.

**Run `check:crawl` after any deploy that touches routing, middleware, Clerk or the sitemap.** `pnpm --filter @saas/web check:crawl https://www.clarivo-app.com` fetches `robots.txt` and `sitemap.xml`, then every `<loc>` as Googlebot smartphone with `redirect: "manual"` and no cookies, and fails on a non-200, any `Location`, a `noindex`, a canonical that is not the page's own URL, a missing `index, follow`, or a sitemap path that `robots.txt` disallows. It also checks the apex and `http://` host variants reach `https://www.…` in at most two hops, and prints which Clerk instance the page carries. `--preview` allows Vercel's own `noindex` and skips the host-variant check; it sends `x-vercel-protection-bypass` from `VERCEL_AUTOMATION_BYPASS_SECRET` when that is set, which a preview URL needs because Deployment Protection covers everything except custom domains. `e2e/marketing-crawlable.spec.ts` is the browser half — Google renders JavaScript and Clerk's script still loads on these pages, so a client-side navigation to a handshake would be invisible to every server-side check here. It needs `pnpm exec playwright install chromium` and is not in CI.

### Multi-tenancy and roles

Every tenant-scoped table carries `companyId`. There is **no row-level security and no automatic tenant filter** — scoping is manual in every procedure. Use the procedure that matches the write, from `apps/web/src/server/trpc.ts`:

| Procedure | Who | Use for |
|---|---|---|
| `publicProcedure` | anyone | unauthenticated endpoints |
| `protectedProcedure` | signed in | when you only need `ctx.userId` and `ctx.db` |
| `memberProcedure` | signed in | **the default.** Resolves the user once and puts `ctx.companyId` and `ctx.currentUser` on the context |
| `editorProcedure` | admin, manager | any company-wide write — component categories, the budget, the fiscal start, `payrollPeriods.ingest`/`.delete`, `annual.setAiEnabled`, `annual.generateInsights`, `settings.updateCompany`, `integrations.configure`/`.disconnect` — **and every procedure that spends a Claude call**: `ai.generateNarrative`, `ai.refineAnomalies`, `ai.askQuestion`, `ai.generateAuditSummary` |
| `payDetailProcedure` | admin, manager | reading an individual's pay detail (`employees.*`, `annual.drillDownEmployees`, `employeeFile.*`), and `comparisons.exportWorkbook` — the file leaves the product, which is a different act from reading the table on screen |
| `adminProcedure` | admin | reserved; nothing uses it after the Employee File change |

`payDetailProcedure` is deliberately not `editorProcedure`, even though the two role lists are identical today: `EDITOR_ROLES` means "may change company-wide settings", and sharing the constant would make a later change to who sets the budget silently change who reads every salary.

The Detailed View's export is the one place that split is drawn: `comparisons.exportWorkbook` builds the xlsx or CSV server-side on a `payDetailProcedure` and `comparisons.run` returns `canExport` so the button is hidden from a viewer, while the table itself stays on the procedures below. It writes the single `export_history` row — `completed`, `fileKey` null, because nothing is stored. `exports.*` are readers of those rows and nothing else; the `requestExport` stub that queued a `pending` row no worker existed to process is gone, with `server/export/excel-generator.ts`, `pdf-generator.ts` and `hooks/use-export.ts`.

**`comparisons.getById` is the widest employee-level surface in the product, and it is a `memberProcedure`.** It returns every `comparison_results` row — employee name, gross, net, per-component deltas — to any signed-in member, viewers included, and the Dashboard and Detailed View are built on it. So the role table above describes `employees.*` and the annual drill-down, not the product's actual exposure of individual pay. 

**That exposure is a decision now, not an oversight.** Review PR 13 asked the owner the only question that could settle it — may a viewer see named individual pay? — and on 5 December 2026 the answer was **yes**. So `comparisons.getById` stays a `memberProcedure`, the Dashboard's largest-increase and largest-decrease cards keep naming the person, and a narrative may name them too. Do not narrow it, and do not re-open it as a tidy-up: narrowing it would remove the Dashboard and the Detailed View from viewers, which is the product change that answer declined.

**One piece of PR 13 outlived that answer, because it is not about roles, and it is built.** A department with one person in it reported that person's pay to everybody who could see a total: AU Management is an average headcount of 1 and AUD 254,576.04 — the General Manager's pay — and US Executive is 1 and USD 303,185.84, the CEO's. The owner's answer was about the comparison, an explicitly per-employee screen. A department table is a different claim: it says "this department costs X" in a table whose premise is that it contains no individuals, and it travels into board packs with nothing on it warning the reader.

So for roles **without** pay-detail access, departments below a minimum group size merge into "Other (small teams)". The decision lives in `payroll-core/src/annual/small-groups.ts` and the two merges in `small-group-merge.ts`, deliberately apart: three callers hold three row shapes, and three of them deciding separately whether a group is too small is how five places came to match periods to slots by hand.

- **At the minimum exactly a department is big enough** — a minimum of 3 says three people are enough, not that four are.
- **The merged group must itself reach the minimum.** Merging only the small ones is not enough: Executive is the US year's only department under 3, so that alone would publish a one-person group under a label claiming it is several. The next smallest joins, and the next, until the group reaches the minimum — Executive and Operations, USD 666,064.44. Australia needs no such step (1 + 2 = 3), so Finance & Admin at exactly 3 keeps its own row.
- **Never a group of one**, which is the same department relabelled. **A group that still cannot reach the minimum is published and flagged**, not dropped — a dropped row stops the table summing to the company total.
- **Cost per head is removed** (zeroed; the table's cell already renders 0 as an em dash), because 254,576.04 over 1 head is the salary whatever the row is called. `avgFte` goes with it, and turnover is recomputed over the group rather than averaged.

**`drillDown` was the back door and it takes a department name**, so its lookup runs against the same suppressed list the caller's own table was built from: a merged member answers `NOT_FOUND` — not `FORBIDDEN`, which would confirm the department exists and is small — while "Other (small teams)" stays drillable. `drillDownEmployees` needed nothing; it is already a `payDetailProcedure`. The comparison's table is suppressed **on read at all four return sites** (`run`, `getById`, `latest`, `getSummary`) and never at write, so the stored summary stays what the admin who ran it computed; `comparisons.exportWorkbook` needed nothing, being pay-detail gated already.

**`minGroupSize` is on `WRITABLE_SETTINGS_KEYS` and its value is validated**, which the other writable keys' are not: a privacy floor that silently fails open is worse than one that errors. A whole number from 1 to 100, where **1 means no suppression** — that is how a company says "we do not want this" without a second boolean that could disagree with the number beside it — and `null` is refused, because unlike a pay cadence there is no safe inference for a privacy floor. Both read paths normalise, so a direct SQL edit yields the nearest sensible minimum rather than a crash or a silent fall back to showing everything.

**Adding a setting that `SummaryContext` carries means clearing the memo.** `loadSummaryContext` keys on the procedure's *inputs* while the context holds `fiscalStartMonth`, `statutoryYearBasis` and `minGroupSize` off the settings column, so a company changing one would see the old answer for up to thirty seconds with nothing on screen to say why. `clearSummaryMemo()` is exported for that, `settings.updateCompany` calls it unconditionally, and the test that sets the minimum to 1 goes through the real router rather than raw SQL — a raw `UPDATE` would have passed while the product was broken.

**The table says what each procedure means, not that every endpoint uses the right one.** One gap remains, found by reading the routers rather than by anything failing. It is scoped to the caller's own `companyId`, so it is not a cross-tenant leak — it is a role gap, which is a smaller and different thing:

- **`api/upload/route.ts` has no role check** — it tests `authResult.userId`, then writes an `upload_sessions` row for the caller's company and returns the file's header row; `payrollPeriods.getUploadUrl` is a `memberProcedure` doing the same, which leaves the route the only unguarded way in. A viewer still cannot land a period, because `payrollPeriods.ingest` is correctly `editorProcedure`, so the cost is an orphan session row and a column list rather than payroll data.

**The `ai.*` router used to be listed above as the second role gap, and that was wrong: it was a real cross-tenant leak.** The claim that both remaining gaps were "scoped to the caller's own `companyId`" was never checked against the file. All four procedures were `protectedProcedure`, so there was no `ctx.companyId` to scope with; each found its run with `eq(comparisonRuns.id, input.comparisonRunId)` and nothing else, `getAnomalyRefinement` read `comparison_results` by run id alone, and both company lookups then read `eq(companies.id, run.companyId)` — the **other** company's row. A member of company B holding company A's run id received A's narrative, named with A's company name in A's currency, and A's anomaly list with its employee names and pay movements. Run ids are random UUIDs, which is why nothing noticed; ids travel in URLs, logs and screenshots, which is why that is not a defence.

It is fixed, and the shape of the fix is worth knowing before changing it:

- **Scope first, `NOT_FOUND` second.** `findRun` matches `and(id, companyId)` and runs before anything reads, spends or writes. `NOT_FOUND` rather than `FORBIDDEN`, so the refusal does not confirm the id exists. The company and both periods are read with **`ctx.companyId`**, never `run.companyId`: with the scope check in place the two are equal, and that is the point — the caller's own id cannot be wrong, while the row's cannot be checked by inspection.
- **Reading is a `memberProcedure`; spending a Claude call is an `editorProcedure`** with `aiEnabled` and `limitComparisonAiGeneration`, exactly as `annual.generateInsights` is. So `getNarrative` returns the stored text and never generates, and `getAnomalyRefinement` returns the engine's own findings and calls nothing — a viewer sees both, as they already do through `comparisons.getById`. `generateNarrative` and `refineAnomalies` are the editor-gated mutations that spend. `askQuestion` and `getAuditSummary` have no cache to read, so they are generate-only and editor-gated throughout; `getAuditSummary` is renamed **`generateAuditSummary`**, because the old name said "read" while the body spent a call on every invocation.
- **Every generating procedure is a mutation.** As queries they were refetched on mount and on window focus, spending a call each time — the finding behind `server/rate-limit.ts`. Its limiter has its own `clarivo:comparison-ai` prefix rather than sharing the annual bucket, and fails open like the others.
- **`comparison_runs.ai_narrative` is now read before it is written**, and `ai_narrative_source`/`ai_narrative_model` (migration `0012`) record what produced it. The column was written once and never read, so every call paid for a fresh narrative. `source` is `ai` or `rules` and **NULL means unattributed** — a row written before 0012 has text and no record of what wrote it, and reporting it as either would be a guess. Rule-based text never carries a model name; two CHECK constraints hold that at the column.
- **`generateNarrativeWithSource` in `@saas/ai`** returns `{ narrative, source, model, error }`, the shape `generateAnnualInsights` already uses. `generateNarrative` is still there, returning the narrative alone, for callers that only render it. Anything that *stores* the text wants the former: stored text outlives the knowledge of what wrote it.
- **The generated text no longer says "My company".** `ensureUser` names a new company `"<name>'s company"` or `"My company"`, and the narrative read "For My company, comparing …". `narrativeCompanyName` sends a neutral "this company" instead, reusing onboarding's `isPlaceholderCompanyName` so the two cannot disagree about which names are placeholders.
- **The Dashboard renders that stored narrative, and no longer writes its own.** `buildNarrative` in `app/(main)/dashboard/page.tsx` is gone: it printed a negative variance without its minus sign, called the net variance "the total of the increases", and said "N new employees were added this period" even when N was 0. The page reads `ai.getNarrative` and offers `ai.generateNarrative` only to a role that may spend, and `<AiSummaryBanner source=…>` labels the text by whatever wrote it — so rule-based prose is never presented as AI.

`test/ai-router-scope.test.ts` pins all of it with two companies, and asserts that **no Claude call is attempted** for another company's run — the mock's generators call `callClaude`, so that assertion means "nothing was spent" rather than "nothing reached Anthropic". A leak that bills the victim for the call that leaked their data is worse than one that does not, and a scope check placed after the generation would still have answered `NOT_FOUND`.

`settings.updateCompany` **used to be the third**, and that entry is gone because the hole is closed: the company form is wired, the write is `editorProcedure`, and `test/settings-router.test.ts` pins a viewer's refusal. Do not "fix" it again.

**`payrollPeriods.getById` was the same leak in a quieter place, and is closed the same way.** It matched on `eq(payrollPeriods.id, input.id)` and nothing else, on a `protectedProcedure` with no `ctx.companyId` to scope with — so any signed-in member holding another company's period id received that row: its gross, its net, its control totals and the name of the file it came from. Period ids are random UUIDs and that is not a defence, for the reason the `ai.*` entry gives. Separately, `list` and `getUploadUrl` resolved the caller with their own `users` lookup and threw a bare `TRPCError({ code: "NOT_FOUND" })` when it missed — and `payroll-periods/page.tsx:285` renders `{error.message}` verbatim, so a signed-in user whose row had not been provisioned read the string **"NOT_FOUND"** on the page. All three are `memberProcedure` now: the middleware resolves the account, provisions through `ensureUser` when there is no row, and costs **no extra round trip**, because it replaces the lookup each procedure was already doing — the periods list is still exactly 3. `test/payroll-periods-scope.test.ts` pins the cross-tenant refusal with two companies.

### Account resolution survives a Clerk instance change

`ensureUser` matched a row on `clerk_user_id` alone, and an instance change issues **a different id for the same person** — which is what moving production from `pk_test_` to `pk_live_` did to every existing user at once. The lookup missed, the function went on to build a company, and the user insert then collided on the UNIQUE `email` column and was dropped. So the person could not reach their payroll **and** an empty company was left behind on every attempt; four of them are in the production database.

The email lookup therefore runs **before any company is inserted**, and claims the row for one of two reasons:

- **No Clerk id** (`NULL`, or `""` on a database still behind migration 0008) — an invitation from `auth.inviteUser`. The invitation is itself the grant, so nothing further is required.
- **A different Clerk id** — claimed **only when Clerk has verified the address**, because there the address is the whole of the evidence. `ClerkProfile.emailVerified` is tied to the address in `email` rather than to the account in general, so a second, unverified address on the same account cannot claim anything.

Unverified, nothing is claimed and nothing is created: the caller gets an error naming the remedy. That is the deliberate part — an empty new company reads as a successful sign-up, and somebody quietly moved into one concludes their payroll history is gone, where somebody locked out at least knows they are locked out. The error never carries the address, because three call sites log it with `console.error`. `test/provision-and-ingest.test.ts` pins the claim, the refusal, and that the refusal leaves no company behind.

Prefer `memberProcedure` over `protectedProcedure` in new code: it supplies `companyId` and saves a query. Forgetting to scope by `companyId` is a cross-tenant data leak, not just a bug.

### Plans are a second axis, and `companies.settings` is not one capability

**A role is who the person is; a plan is what the company bought.** They are separate gates and the constants stay separate: `PAY_DETAIL_ROLES`/`EDITOR_ROLES` in `lib/roles.ts`, `INTEGRATION_PLANS` in `lib/plans.ts`. `NAV_ITEMS` carries `roles` and `plans` as two optional fields and `visibleNavItems(role, plan)` filters on both; **neither argument is optional and neither has a "do not filter" value** — `null` means "unknown" and closes the gate. The axis first shipped with `plan` optional so four one-argument assertions in a test needed no edit, which made a capability gate default to open with nothing enforcing it. Don't reintroduce that.

The plan comes from `companies.settings.plan` through `planOfSettings()`, read once per request by `currentAccount()` — which is still **one query**, a join on `users.clerk_user_id` picking up `companies.settings`, with `ensureUser` running only when the join finds nothing. `routers/integrations.ts` reads the same `hasIntegrations()` predicate, so the hidden sidebar entry, the page's panel and the router's refusal cannot disagree.

**One thing in the app writes `plan`: the Polar webhook.** `api/webhooks/polar/route.ts` sets it on a paid order, and that is the whole point of the billing work rather than a side effect — every company read `"free"` because nothing had ever set the key, so Integrations was hidden from everyone including the account owner. It stays hidden until a payment lands, which is still every company today: the screen advertises five connectors that do not exist (there is no sync procedure and no sync code anywhere in the repo; `integrations.syncStatus` is a stub returning `not_synced` unconditionally and wants a `periodId` the page does not have). Enterprise without a payment is still a direct write: `UPDATE companies SET settings = settings || '{"plan":"enterprise"}'::jsonb WHERE id = '…'`.

**A signed-in admin still cannot write it.** `settings.updateCompany` refuses `plan` by name, and the two paths are deliberately different: the webhook may set it because Polar has confirmed a payment; a form may not, because asking for a capability is not paying for it. The webhook is reachable without a session (`/api/webhooks(.*)` is in `PUBLIC_ROUTE_PATTERNS`) and is gated instead on a Standard Webhooks signature — so **without `POLAR_WEBHOOK_SECRET` it refuses every delivery** rather than trusting it. That is the one place "optional services degrade" does not mean "carry on".

**`companies.settings` is one jsonb column shared by five features, so "write the settings" is not one capability.** It holds `plan`, the Polar billing keys (`polarCustomerId`, `polarSubscriptionId`/`…Status`, `polarCurrentPeriodEnd`, `polarProductId` — named once in `server/polar.ts` as `POLAR_SETTINGS_KEYS`), `integrations`, `fiscalStartMonth`, `statutoryYearBasis`, `aiEnabled`, `tolerances`, `country`, `industry`, `payFrequency`, `minGroupSize`, the five trial keys (`onboardingCompletedAt`, `trialStartedAt`, `trialEndsAt`, `trialEndedEmailId`, `trialEndedEmailSentAt` — named once in `lib/entitlement.ts` as `TRIAL_SETTINGS_KEYS`) and `onboardingStep`.

**The trial keys and `onboardingStep` are refused by `settings.updateCompany` by name**, and only three things write them: completing onboarding, `server/trial-email.ts`, and the Polar webhook. `trialEndsAt` is the one that matters — `trialEndOf()` caps a trial at `trialStartedAt + TRIAL_DAYS` precisely so a stored date cannot stretch it, and letting a form write that date would hand an admin the other half of the lock. `country` and `industry` *are* writable: onboarding collects both and neither gates anything. `onboardingStep` exists because "resume at the first incomplete step" is not derivable from the data — step 2 is optional, `currency_code` is `NOT NULL DEFAULT 'USD'`, and step 5 is skippable — so progress is stored rather than inferred. The billing keys were `stripeSubscriptionId`/`…Status`/`subscriptionPeriodEnd` and were renamed with no data migration, because no company held any of them — the column was `{}` in every row. The old names are still refused **by name** so the rename is discoverable from the error. `settings.updateCompany` merges a patch into it with `jsonb ||` **inside the UPDATE** — atomic under the row lock — and deletes keys through a separate `unsetSettings` array, not RFC 7396's null-means-delete, which would leave no way to store a JSON `null`.

**Every writer of that column writes it in one statement.** The expressions live in `apps/web/src/server/company-settings.ts` — the non-object guard (`jsonb || jsonb` *appends* when either side is not an object, so a column holding a scalar would become an array and every `settings.plan` read would go quietly undefined), the merge, and the `- 'key'::text` delete whose cast is required because `jsonb - integer` removes an array element instead. `settings.updateCompany`, `annual.setFiscalStartMonth`, `annual.setAiEnabled`, `integrations.configure`, `integrations.disconnect` and the Polar webhook (through `applyPolarSettingsPatch` in `server/polar-events.ts`) all use them; do not add a seventh writer that reads the column, edits the object in JS and writes it back. Such a writer does not lose a concurrent write to its *own* key — the second writer wins, as anyone would expect — it loses a concurrent write to a **different** key, billing state included, which is why nothing ever noticed. `integrations.configure`/`.disconnect` are the awkward pair: their edit is per array *element*, so they rebuild the array with `jsonb_agg` over `jsonb_array_elements` of the locked row rather than merging one key, which also means two admins connecting two different providers at once both land. `test/company-settings-atomic.test.ts` interleaves a second caller's write into the middle of each of the four, through `pglite-neon.ts`'s `beforeStatement` hook. It writes only the keys on `WRITABLE_SETTINGS_KEYS` — today `tolerances`, `country`, `industry`, `payFrequency` and `minGroupSize` — and refuses the rest **by name**, pointing at whatever owns them. That allow-list is load-bearing: the merge replaced a whole-object write, and a merge accepting arbitrary keys would let any admin set `plan: "enterprise"` through the settings form and unlock Integrations for their own company. The replace could only ever destroy that key; the merge could grant it.

### Raw SQL: alias and parse, never cast

`db.execute()` returns untyped rows, and **Postgres returns the column name as written** — a `snake_case` column read as `row.camelCase` is `undefined`, with nothing to catch it. That shipped once and made the annual page throw `Invalid time value` for every company with data. The rule in `routers/annual.ts`:

1. Alias every column in the SQL: `period_type AS "periodType"`.
2. Parse the result with a zod schema via `parseRows(...)`.
3. Never `as unknown as SomeRow[]`.

**Never interpolate a value inside a SQL comment.** drizzle's `sql` template turns every `${}` into a bind parameter, and Postgres strips comments before planning — so the parameter is sent but never referenced and the whole query fails with `42P18 could not determine data type of parameter`. Keep interpolation in the statement.

### Two round trips per page view

`getSummary` costs **two batched round trips**: one to resolve cadence/currency/company, one `ctx.db.batch([...])` for everything else. `db.batch` on neon-http sends the whole array as a single HTTP request. It was ~13 sequential requests before.

The summary is memoised per inputs for 30s per instance, keyed including `companyId`. `apps/web/test/annual-router.test.ts` asserts the round-trip budget, so a new sequential `await` in that path will fail the test rather than quietly costing a request.

`employeeFile.list` and `employeeFile.get` cost **3 each** on the same pattern: the middleware's user lookup, one scope batch (`server/employee-file/scope.ts`), and one data batch — with the access-log insert riding inside the data batch, so logging the read costs nothing on the normal path. It is **not** immune to being skipped, though: both procedures have an early return for a scope with no periods to read (`IN ()` is a Postgres syntax error), and the list's used to return before the batch was built and log nothing at all. Each empty path now spends its third request on the insert alone, which keeps it at the budget rather than over it. `apps/web/test/employee-file-router.test.ts` asserts `toBe(3)` for all four paths, counting the middleware lookup, which is the convention `annual-router.test.ts` uses even though the prose above counts only the batches — exact rather than `<=`, since 0 passed a `<=` assertion too and a shim that stopped counting would have left the tests green. Neither Employee File procedure is memoised, deliberately: the list and the file are different pages with different inputs, so a memo would add a cache-invalidation surface and save nothing.

### Per-period aggregates, with a fallback

`period_component_totals` holds per-period, per-department component totals (with sign-split row counts). It is written at upload by `rebuildPeriodComponentTotals()`, before the period is marked `ready`, so a period is never visible without its aggregates.

The annual queries read that table and **fall back to aggregating `employee_snapshots` live** for any period with no rows in it. Keep the fallback: it is what makes a deploy safe before `pnpm db:backfill-period-totals` has caught up, and keeps periods written by older builds correct. Both halves must stay numerically identical — there is a test that takes a summary on each path and compares them.

**That dual path is specific to the annual feature. Do not copy it into the Employee File.** `period_component_totals` is per-period, per-**department**: it has no employee dimension and no gross or net columns, so it cannot answer a per-person question at all. The Employee File reads `employee_snapshots` exclusively — one path, nothing to write, and nothing to keep numerically identical.

### Duplicate employee rows: three answers, on purpose

One employee with two rows in one period is handled **three different ways** in this repo, and the inconsistency is recorded rather than fixed:

| Where | What it does |
|---|---|
| `comparator.ts:35` | **refuses** — throws `DuplicateEmployeeIdsError` |
| `routers/annual.ts:147` and `packages/db/src/aggregates/periodComponentTotals.ts:29` | keeps **one** row, via `DISTINCT ON (...) ORDER BY created_at DESC` |
| Employee File (`packages/payroll-core/src/employee/`) | **sums every row** and flags the slot `duplicate`, excluding it from every average and delta |

The fact that makes the middle answer indefensible: `processUpload` inserts every row of a period in **one statement** and `created_at` defaults to transaction time, so all the rows of a period share a timestamp and the `created_at DESC` tie-break picks an arbitrary row — possibly a different one between runs. There is no `DISTINCT ON` anywhere in the Employee File for that reason.

`payroll_periods.total_gross` is the sum of **every** row (`processor.ts:195` and `:225`), so summing duplicates is what ties to the register. **The Employee File is authoritative for the register tie-out**, and where duplicates exist it and the annual dashboard now disagree by design, by the value of the dropped rows. The file states that gap, its cause and which figure reconciles; do not "fix" one side without reading `docs/EMPLOYEE_FILE_PLAN.md` decision 5 first.

One more thing worth knowing before chasing this: **duplicate rows can no longer be uploaded.** `validateRows` treats a repeated employee id as an error and `payrollPeriods.ingest` refuses before writing, so duplicates in `employee_snapshots` are data from before that gate existed. `apps/web/test/employee-file-fixtures.test.ts` pins both halves.

### Testing against a database

`apps/web/test/pglite-neon.ts` wraps PGlite (real Postgres, in-process) in the shape `drizzle-orm/neon-http` expects, applies every migration, and counts round trips. Three details are load-bearing:

- **`numeric`, `date` and `timestamp` come back as strings**, as neon-http returns them. A driver returning JS numbers and Dates would hide exactly the class of bug described above.
- **`arrayMode` is honoured.** drizzle's `db.select()` and `db.query.*` map results positionally; always returning objects silently produces garbage for them while `db.execute()` looks fine.
- **Queries are lazy.** `db.batch` builds its queries then hands them to `client.transaction`, which is one HTTP request; counting at build time would over-report.

The auth middleware prefers `ctx.db` over `requireDb()`, which is what lets a test inject a database without `DATABASE_URL` set.

### Migrations are idempotent, by rule

drizzle keys `__drizzle_migrations` on a **hash of the file contents**, so editing an old migration makes it run again — on production. Every file in `packages/db/src/migrations` is therefore written to survive a re-run (`IF NOT EXISTS`, or constraints wrapped in `DO $$ ... EXCEPTION WHEN duplicate_object THEN NULL; WHEN duplicate_table THEN NULL; END $$;`). Catch `duplicate_table` as well: adding a `UNIQUE` constraint whose backing index exists raises `42P07`, not `42P06`.

`apps/web/test/harness.test.ts` applies the whole folder three times and fails if any pass errors. See `packages/db/src/migrations/README.md` for the reasoning and for the `CREATE INDEX CONCURRENTLY` note.

### Optional services degrade, never break

`db` is `DbClient | null`: `packages/db/src/client.ts` returns `null` when `DATABASE_URL` is unset so the landing page renders without a database. Consequences:

- In tRPC, use a `*Procedure` and `ctx.db` — the middleware has already resolved it.
- In `publicProcedure` or any server-side module, call `requireDb()` yourself.
- Never use the raw `db` export in new code.

The same shape applies elsewhere, and new features should follow it:

- **AI** (`@saas/ai`) falls back to deterministic rule-based output whenever Claude is unavailable. `callClaude` returns `{ text, error, model }` — it reports failures rather than swallowing them, so a caller can tell "unavailable" from "returned nothing" and never caches a failure as an answer. `generateAnnualInsights` returns `{ bullets, source }` where `source` is `"ai" | "rules"`; the UI must not label rule-based text with a model name.
- **Rate limiting** (`apps/web/src/server/rate-limit.ts`) uses Upstash when configured and **fails open** otherwise, including on a Redis outage. A missing limiter must not deny a feature.
- **Billing** (`apps/web/src/server/polar.ts`) needs `POLAR_ACCESS_TOKEN` for the customer portal and one `POLAR_CHECKOUT_LINK_<PLAN>` per plan that can be bought. With none set, the billing page renders the plan ladder with no checkout buttons and no "Manage billing" control — which is how every environment stands today. **The webhook is the exception to failing open**: without `POLAR_WEBHOOK_SECRET` it answers 503 and processes nothing, because a webhook that cannot verify a signature must not trust one. The old `STRIPE_*` block in `.env.example` documented an integration that never existed — no SDK, no webhook, no key read anywhere — and is gone.
- The model id comes from `ANTHROPIC_MODEL` (default `claude-sonnet-5`). The old `CLAUDE_MODEL` variable was never read and is gone.

### Money

Postgres `numeric` -> Drizzle returns **strings**. Conversion happens at the boundary: `Number(s.grossSalary)` going into `payroll-core`, `String(gross)` coming back. `payroll-core` works in `number` throughout.

On screen, use the formatters in `apps/web/src/components/annual/annual-utils.ts` — `formatMoney`, `formatCompact`, `formatAxisMoney`, `formatDays`, `formatPct`, `formatRatio`. They all use `currencyDisplay: "code"`, so it is always `USD 1,234.56` and never `$1,234.56`; mixing the two in one card is the bug they exist to prevent. `formatCompact` has a billions step (an LBP company otherwise shows a clipped `600000.0M`), and `formatDays` rounds to one decimal (absence days are summed from floats and print as `44.540000000000006` raw).

**Not every number on a payroll screen is money.** `formatRatio` is for the ones that are not — an FTE above all. The Employee File's change log ran `formatMoney` over every numeric value, so a part-time conversion printed as `USD 1.00 → USD 0.50 (USD -0.50, -50.0%)`. For the same reason an FTE movement in `employee/changelog.ts` is compared against a fixed `0.001` epsilon and not `smallestUnit(decimals)`: on JPY, KRW, VND and XAF that unit is **1**, so a 1.0 → 0.5 change never cleared it and was never logged at all. A tooltip is a figure too — pass it through a formatter rather than `toFixed(2)`, which drops the fils on KWD and invents two decimals on JPY.

### Charts and accessibility

Wrap every chart in `components/annual/chart-frame.tsx`: it supplies `role="img"`, a label, and a visually hidden data table carrying the same numbers. Recharts emits an SVG with no semantics of its own.

Set chart colours with explicit `fill`/`stroke` props, **not** a Tailwind `className` — Recharts does not apply classes to legend marks, so they render black and disappear in dark mode.

`components/annual/chart-frame.tsx` and `annual-utils.ts` are **shared presentation primitives, not part of the gated annual dashboard** — the Employee File imports both in place rather than copying or moving them.

### Design system: Ink & Signal

The whole app — marketing and `(main)` — draws from the Clarivo design system. Its React implementation is `apps/web/src/components/cv` (import from `@/components/cv`); the tokens are `src/app/clarivo-tokens.css`, mapped for Tailwind in `tailwind.config.ts` as `cv-` utilities. The skill `.claude/skills/clarivo-design-system` carries the rules; `docs/design/` holds the brief, the screen map and the token map. The target screens are the canvas "Clarivo SaaS Redesign".

- **Colour means change.** Rust (`delta-up`) for increases, cobalt (`delta-down`) for decreases, grey for none, always with an arrow and a sign — use `<Variance>`. Status colours (`success`, `warning`, `danger`) only with an icon and a word. Danger is crimson, kept away from rust: a change is not an error. Nothing else gets a hue, and no button is filled with rust.
- **Two vocabularies, one palette.** `globals.css` maps shadcn's HSL variables (`--primary`, `--muted-foreground`…) onto the tokens, so `components/ui` and classes like `bg-card` repaint on their own. New code uses `cv-` utilities. Opacity modifiers do not work on `cv-` colours (a complete colour has no channels): use the `-soft` tokens or `bg-cv-scrim`. shadcn's `--accent` is a hover ground, not cobalt.
- **Themes.** Light on `:root`; Dark on `.dark` (next-themes), `[data-theme="dark"]` and `[data-cv-theme="dark"]`, which scopes a dark region: the side menu uses it. The marketing layout pins `data-theme="light"`. **Printing obeys the live theme**, which is an open issue rather than a decision: a panel keeps `bg-cv-surface`, that resolves dark under `.dark`, and the `print-color-adjust: exact` in `@media print` (there to stop Chrome erasing chart fills) prints it as drawn — so a board pack produced from dark mode comes out dark. Switch to light before printing until that is fixed.
- **Money** still goes through `formatCurrency` / `formatMoney`; pass `format` to `<Variance>` so a component never formats money itself.
- **Charts** take colours from `lib/chart-palette.ts` (`CHART`, `seriesColor`, `deltaColor`) as explicit `fill`/`stroke`; categories use `chart-1…6` in order and fold a seventh into "Other".
- **`test/design-system.test.ts`** fails on raw Tailwind palette colours, hex colours, `hsl(var(--…))` used as a colour and the legacy `increase-text`/`decrease-text`/`anomaly-*` class names, anywhere under `src/`. `lib/clerk-appearance.ts` is the one exemption: Clerk needs concrete hex values, which mirror the tokens there. Those legacy utilities no longer exist in `globals.css`, so the names are caught rather than silently working; `docs/design/TOKEN_MAP.md` names the replacement for each.
- **Type** is Instrument Sans (words) and Geist Mono (figures, ids, codes), self-hosted through `src/app/fonts.ts`. Sentence case everywhere; product names keep capitals (Dashboard, Detailed View, Employee File).

### `saved_views` is dead schema

Nothing in the app reads or writes `saved_views`. The only references are the table definition, its export from `packages/db/src/schema/index.ts`, and migration `0000`. **Column preferences actually live in `localStorage`** — under `saas-saved-views` for the detailed view (`components/detailed-view/saved-views.tsx`, which keeps `{id, name, columns}`) and `drift_employee_columns` for the Employee File list (`hooks/use-employee-columns.ts`). Persisting a new preference there is the pattern to follow; wiring `saved_views` up is a migration-shaped decision, not a tidy-up.

**`hooks/use-saved-views.ts` is dead too, and it is the trap here.** It is a complete hook over the key `drift_saved_views` with its own `SavedView` shape (`columnConfig`, `createdAt`) — and **nothing imports it**. The live component is the one named above, it writes a different key and a different shape, and this file said `drift_saved_views` for months. Read the component for the key, never the hook. Renaming either side to match the other would make every existing user's saved views unreadable — a silent data loss dressed as a tidy-up — so the two names stay and the doc is what moved.

The detailed view's column picker is also not reusable as a component: its model is `{component, visible, mode}` where `mode` is `current | previous | side_by_side | delta_only`, which is comparison semantics. Reusing it for a list renders four meaningless mode buttons per column, which is why the Employee File has its own.

### No build step for library packages

The four `packages/*` set `"main": "./src/index.ts"` and have **no `build` script** — they are consumed as raw TypeScript, listed in `apps/web/next.config.ts` under `transpilePackages`. So `pnpm build` only runs `next build`, and turbo's `dependsOn: ["^build"]` is a no-op for them. Nothing validates a package in isolation except `typecheck`.

### Two disconnected TypeScript configs

- Root `tsconfig.json` sets `strict` **plus `noUncheckedIndexedAccess`**, and `paths` pointing `@saas/*` at other packages' `src/`. The four `packages/*` extend it.
- `apps/web/tsconfig.json` does **not** extend the root. It is standalone, with no `noUncheckedIndexedAccess`, and duplicates the `@saas/*` paths itself.

Practical effects:

- Code in `packages/*` must satisfy `noUncheckedIndexedAccess`; the same code in `apps/web` need not. Indexing a `Record` or array there yields `T | undefined`.
- TypeScript narrows element access only for literal or `const` keys. `map[obj.prop]` does not narrow; hoist it first (`const k = obj.prop`).
- Prefer a closed key union (`Record<DistributionLabel, number>`) over `Record<string, number>` when the keys are known — `noUncheckedIndexedAccess` does not apply to non-index-signature types. `satisfies` is the other tool for this: annotating a lookup table as `Record<string, T>` adds an index signature and makes every member possibly undefined.
- `rootDir` was removed from the package tsconfigs. Putting it back reintroduces `TS6059` for any package that imports another package's source, which is how `@saas/ai` used to fail.

### Linting

`apps/web/eslint.config.mjs` is flat config; the script is `eslint .` (`next lint` is removed in Next 16). `eslint-config-next` is pinned to `^15` to match the Next major in use — v16 ships `eslint-plugin-react-hooks` v6, whose React-Compiler rules flag long-standing patterns across the whole app and are a separate piece of work.

## The annual review and its plan

`docs/ANNUAL_REVIEW_45c9f13.md` is a deep review of the annual feature with a 48-step fix plan; `docs/Annual_Dashboard_Spec.md` is the spec it checks against. Most of the design decisions above are the result of a numbered step, and commit messages on this branch cite them (`fix(annual): steps 10-21 …`). When changing annual code, check the review for the finding that produced the current shape before replacing it.

Steps 1–47 are done. Outstanding: **step 48** (the release itself — needs GitHub auth, a production database and a 24-hour watch). Acceptance checks stated as probe IDs (`P1`, `R5`, `AI2`) were verified against the described behaviour, because those probe files were never committed. Playwright snapshot checks (steps 32, 35, 47) are unrunnable here — no browsers, no baselines — though the fixtures themselves are covered by `packages/payroll-core/src/annual/qa-fixtures.test.ts`.

`.github/workflows/deploy.yml` is gone — it duplicated Vercel's Git integration and failed on every push. It was deleted in `68800ac`, which is on `main`; the three workflows left are `ci.yml`, `migrate-preview.yml` and `migrate-production.yml`. Do not add a deploy workflow back: Vercel builds from the Git integration, and a second one racing it is what this was.

## The Employee File plan and its spec

`docs/EMPLOYEE_FILE_PLAN.md` is a 34-step implementation plan in seven phases; `docs/EMPLOYEE_FILE_SPEC.md` is the payroll spec it checks against. Read it the same way as the annual review: **most of the shapes in this feature are the result of a numbered finding**, and the plan's section 1 lists eleven places where the spec and the codebase disagreed, each with what was done instead. Commit messages cite them (`feat(employee-file): …`, findings `F1`-`F11`).

The narrowings worth knowing before changing anything here: the list's flag column is the three SQL-expressible flags only (F5 — the identity breaches need the classifier and live on the file page); there is **no AI narrative and no "all clear" badge** (F11, spec section 10); and the export, the dimension columns and filters, and the §7.4 id-change badge are deferred, each with its reason.

**Take the latest name with `array_agg`, never `MAX()`.** `MAX(employee_name)` is the **alphabetical** maximum rather than the latest: on a recycled id it returns whichever holder sorts last, so QH-1018 read "Darren Pike" months after he left. Use `(array_agg(employee_name ORDER BY period_end DESC, created_at DESC))[1]`. `annual.ts`'s drill-down was the one place still doing it and no longer is, so there is nothing left in the repo to copy the mistake from.

### Employment spells: a recycled id is two people

**An employment spell is the run of slots sharing a `hire_date`**; a new one starts when the hire date changes, or after a termination. `employee/employment.ts` owns this too (`employmentSpells`, `currentSpell`, `priorSpells`).

Answer key mistake 7: QH-1018 was Darren Pike, who resigned on 18 September 2026, and is Mia Fonoti, hired on 1 February 2027. The file called that **"Rehired"** and then compared the two people — a change log reading "Base rate · Ordinary Hours 3,856.19 → 2,988.77 (−22.49%)" and "Labourer → Apprentice Carpenter", and a February flag blaming a 39.9% net fall on "Unused Annual Leave on Termination", which was Darren's final pay against Mia's first.

- A new spell under the same **normalised** name is a **rehire**; under a different name it is an **id reuse**, which is a `critical` flag (`id_reused_by_another_person`) rather than a status. The harm is off-screen: year-to-date and STP figures under one id merge two people.
- **Nothing is compared across spells.** `EmployeeFileResult.slots` is still every slot in R, because the table and the charts draw the whole range — but the change log, the flags, the averages, the KPIs, the status and the tenure all read the **current spell only**. `buildEmployeeFile` passes the restricted slot list and a restricted `expected` to each builder; `idMayBeReused` is passed *into* `buildPresence` because the restricted list has one span by construction.
- The header's facts are the current spell's too. Reading them off `file.slots` is what printed Darren's 2021 hire date above Mia's name — the first slot in range with a hire date is his.
- Earlier spells are listed collapsed under the current one, with their own dates, in `priorSpells`.
- **The one flag allowed across the boundary is the id-reuse flag itself**, which exists to say the boundary is there.

The same rule applies to the comparison, as `id_reused` — but only within one consecutive pair. See "A life event is a second axis" above for why a reuse across a gap is not detectable pairwise.

## Other directories

- `samples/` — upload fixtures, with a README: `payroll_june_2026.csv` / `payroll_july_2026.csv` for the comparison (**July does not reconcile and the upload gate refuses it**, by design — see `samples/README.md`), `2025/` for the annual year, `employee-file/` for the Employee File's duplicate-row and re-upload cases, and `au-construction-fy2027/` — a twelve-month Australian fiscal year (Jul 2026–Jun 2027) with an `ANSWER_KEY.md` of seven planted mistakes, which `apps/web/test/review-au-us.test.ts` ingests through the routers and asserts against. **Keep `ANSWER_KEY.md` away from anyone being given a demo.** April is refused at upload by design (mistake 6, a negative net); ingest `corrected/` for it
- `Drift Website/` — standalone static landing page, unrelated to the Next.js app and outside the pnpm workspace
