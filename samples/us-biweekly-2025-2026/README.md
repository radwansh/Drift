# Pellerin & Oakes Distribution: bi-weekly payroll, 2025 to November 2026

A fictional Illinois wholesale distributor with about 43 employees, paid every two weeks. Every name, ID and amount is invented. The files use Gusto/ADP-style column names, the way a US payroll export usually looks.

- **48 registers**: all 26 pay periods of 2025, and 22 of 2026 up to the period ending 14 November 2026.
- **Pay periods** end on a Saturday, every 14 days from 11 January 2025. The file name gives the period start and end.
- **One period is missing on purpose**: 9 to 22 August 2026 (see U6).
- **Every row reconciles.** Earnings add up to Gross Pay, and Gross Pay minus every deduction column equals Net Pay, to the cent. None of the planted problems shows up in the totals.
- `generate.py` rebuilds the files: `python3 generate.py <output-folder>`.

## Columns

| Group | Columns |
|---|---|
| Identity | Employee ID, Employee Name, Department, Job Title, FLSA Status (Exempt / Non-exempt), Work State, Hire Date, Termination Date |
| Hours (quantities, not money) | Regular Hours, Overtime Hours |
| Earnings | Regular Earnings, Overtime Earnings, Holiday Pay, PTO Pay, Bonus, Commission, Retro Pay, **Gross Pay** |
| Employee taxes | Federal Income Tax, Employee Social Security, Employee Medicare, State Income Tax |
| Employee deductions | 401(k) Pre-Tax, Medical Pre-Tax, Dental Pre-Tax, Child Support, **Net Pay** |
| Employer costs | Employer Social Security, Employer Medicare, Employer FUTA, Employer SUTA, 401(k) Employer Match, Employer Health Insurance |

## Rates used

- Social Security: 6.2% employee and 6.2% employer, on wages up to the wage base of **$176,100 in 2025** and **$184,500 in 2026**.
- Medicare: 1.45% each side on all wages, plus 0.9% Additional Medicare on the employee's wages above $200,000 in the year (no employer match).
- 401(k) deferral limit: $23,500 (2025) and $24,500 (2026). The employer matches up to 4% of gross.
- FUTA 0.6% on the first $7,000. Illinois SUTA modelled at 3.0% (a fictional experience rate) on the first $13,500 (a modelling choice, not under test). Illinois income tax 4.95%.
- Federal income tax is an approximation and is not under test.
- Social Security and Medicare wages are gross minus the Section 125 medical and dental deductions. 401(k) deferrals remain FICA wages.

Sources: SSA 2026 COLA fact sheet and press release (24 Oct 2025); IRS Notice 2025-67 (2026 retirement plan limits).

## The six planted problems

| # | Problem | Who and when | Amount | What a payroll manager expects to see |
|---|---|---|---|---|
| U1 | Social Security keeps being withheld and matched after the CEO passes the 2026 wage base | PO-0101, CEO. He passes $184,500 of Social Security wages in the period that is **not uploaded** (9–22 Aug 2026); the first uploaded period over the base ends 5 Sep 2026 | **$4,649.04 over-withheld from the employee, and the same again paid by the employer**, to 14 Nov 2026. The uploaded registers show $3,979.60 of it (15,418.60 − 11,439.00) | A critical flag on every uploaded period from 5 Sep 2026, saying the year-to-date figure is "at least" because a period is missing |
| U2 | Paid after the termination date | PO-0218, warehouse associate, terminated 12 Jun 2026; paid in the periods ending 27 Jun and 11 Jul 2026 | **$4,862.15 gross overpaid** ($2,358.98 + $2,503.17) | A critical flag: "paid for worked time (80 and 72 regular hours) in periods that start after the termination date". The period ending 13 Jun is the legitimate final pay (it includes a $805.38 PTO payout) |
| U3 | 401(k) employer match missing while the employee defers | PO-0104, five periods, 19 Apr to 27 Jun 2026 | $118.27 deferred each period, match 0.00 | A warning: "401(k) deferral with no employer match" on each period |
| U4 | Overtime paid to an exempt employee | PO-0106, operations manager (FLSA Status: Exempt), periods ending 3 Oct, 17 Oct and 31 Oct 2026 | $1,104.48 a period, **$3,313.44** in all | A warning, not a breach (29 CFR 541.604(a) allows it): "overtime paid to an employee marked Exempt; check the FLSA status or the pay item" |
| U5 | Retro pay after the April merit increase (legitimate) | Period ending 18 Apr 2026 | $4,261.20 across the company | Shown as a one-off in that period; not projected forward; not an error |
| U6 | A pay period not uploaded | 9 to 22 Aug 2026 | n/a | A gap shown in the period list, the comparison that spans it labelled as spanning a gap, and the annual view marking the slot "estimated" or "missing" |

### Other things in the data that are real, not mistakes

- **Commission** is paid monthly to the sales team, so on a bi-weekly cadence it appears in roughly every other period. That is normal variable pay.
- **Bonus**: an annual bonus in the period ending 8 Mar 2025 and 7 Mar 2026 for everyone.
- **Hourly staff** (Non-exempt) have Regular Hours and Regular Earnings that move with hours worked, so their base pay changes every period without any rate change. Regular Earnings ÷ Regular Hours is steady for everyone.
- **Rounding:** PO-0101's 2025 Social Security comes to 10,918.21, one cent over the 10,918.20 maximum, purely from per-period rounding. It is not a mistake.
- **Final pay:** PTO payouts on termination are in the PTO Pay column (PO-0218 805.38 in the period ending 13 Jun 2026; PO-0313 1,516.80 in the period ending 3 Oct 2026).
- **Joiners and leavers**: a few each year, with Hire Date and Termination Date filled in.

## What Clarivo did with these files on 30 Nov 2026 (main at f62254e)

- The first file uploaded with no category answers was **refused with 84 row errors and no questions**: Regular Earnings, Employee Medicare, 401(k) Pre-Tax, Medical Pre-Tax, Dental Pre-Tax, Employer Medicare, Employer FUTA, Employer SUTA and 401(k) Employer Match were not recognised and were counted toward gross.
- With the categories supplied, all 48 files went in. 47 consecutive comparisons raised **581 "Base pay" warnings** (most of them "Base pay fell 100.0%" because the saved answer for Regular Earnings is not used by the comparison) and **345 net-change warnings**, mostly commission timing.
- None of U1 to U4 was flagged. U6 showed only in the annual view ("1 period not uploaded", slot BW17 estimated).
