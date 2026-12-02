# Sample payroll: Quill & Halvorsen Constructions, FY2026-27

Twelve monthly payroll registers for a **fictional** Brisbane building company, for the Australian financial year **1 July 2026 to 30 June 2027**. Every person and figure is invented.

The year has the ups and downs a real construction payroll has, plus seven planted mistakes for Clarivo to find. The mistakes are listed in `ANSWER_KEY.md`. Keep that file away from anyone you're demonstrating to.

## Files

| File | What it is |
|---|---|
| `payroll_2026_07_july.csv` … `payroll_2027_06_june.csv` | The 12 monthly registers, exactly as the payroll system "exported" them |
| `corrected/payroll_2027_04_april_corrected.csv` | April after payroll has fixed the row Clarivo refused (see step 5 below) |
| `ANSWER_KEY.md` | The mistakes: who, when, what they cost, and where Clarivo shows each one |

Every row reconciles: Gross Earnings equals the sum of the earnings columns, and Net Pay equals Gross minus PAYG, salary sacrifice, union fee and child support. Employer super sits outside both, as on a real register.

## How to upload

1. **Company settings:** currency **AUD**, country **Australia**, fiscal year starting in **July**. The Payday Super check only runs for a company that reports in AUD.
2. Upload the files **in order, July to June**. For each file:
   - choose **Monthly**;
   - set the period to the calendar month in the file name;
   - set the currency to AUD.
3. The columns map on their own. Job Title is picked up as a dimension.
4. If you want to show the control-total check, type the totals from the table below.
5. **April will be refused.** That is mistake 6, and it is deliberate. Read Clarivo's message, then upload `corrected/payroll_2027_04_april_corrected.csv` for April instead.
6. Run a comparison for each pair of months (July vs August, August vs September, and so on). Then open the Annual Salaries page for FY2026/27, and the Employee File.

**Why this year:** Clarivo's Payday Super check only covers pay periods from 1 July 2026, the day Payday Super started. So the samples use FY2026-27. That means December 2026 to June 2027 are dated in the future. Clarivo accepts them and treats them as actuals.

## Control totals and what happens each month

| Month | Staff | Gross | Net | Employer super | Overtime hours | What's going on |
|---|---:|---:|---:|---:|---:|---|
| Jul 2026 | 44 | 382,922.21 | 290,088.81 | 44,203.92 | 183.5 | Start of the year. A few people take a week of school-holiday leave. |
| Aug 2026 | 47 | 410,851.94 | 311,446.54 | 46,003.02 | 247.0 | Three site workers join on 3 August for the Riverside apartments push. Ekka holiday on 12 August. |
| Sep 2026 | 47 | 430,927.11 | 324,845.71 | 46,565.30 | 408.5 | Salaried pay review from 1 September: +4% for most, +3% for the GM, +6% for the cadet. Overtime climbs. Labourer Darren Pike resigns on 18 September, with unused leave paid out. |
| Oct 2026 | 48 | 442,631.70 | 333,585.30 | 47,597.23 | 480.5 | King's Birthday holiday. A project engineer joins on 6 October and a scaffolder on 12 October. First wet-weather hours. |
| Nov 2026 | 48 | 456,455.38 | 342,838.98 | 48,326.44 | 571.0 | Overtime peaks before Christmas. |
| Dec 2026 | 48 | 430,505.04 | 325,286.64 | 49,739.59 | 93.5 | Christmas shutdown from 21 December: annual leave plus 17.5% leave loading, Christmas Day and the Boxing Day holiday. Overtime collapses. |
| Jan 2027 | 48 | 428,661.83 | 324,080.43 | 50,146.68 | 32.5 | Shutdown runs to 8 January. New Year's Day and Australia Day. Wages staff get a 4% enterprise agreement increase. Wet season starts. |
| Feb 2027 | 50 | 451,178.47 | 339,254.07 | 51,562.19 | 160.5 | Two first-year apprentices start on 1 February. The heaviest rain of the year. |
| Mar 2027 | 50 | 550,933.68 | 403,690.28 | 58,154.19 | 435.0 | Riverside reaches practical completion: $72,000 of project completion bonuses to 42 people. Three site workers are made redundant on 25 March, paid notice and unused leave. Good Friday and Easter Monday. |
| Apr 2027 (corrected) | 47 | 404,306.53 | 307,021.23 | 46,778.31 | 86.5 | Anzac Day holiday and school-holiday leave. One labourer is off on workers' compensation from 5 April. As exported, net is 306,101.23. |
| May 2027 | 50 | 441,974.32 | 334,808.02 | 50,057.84 | 202.0 | Three people join on 4 May for the new Logan health hub project. Labour Day. |
| Jun 2027 | 50 | 448,416.50 | 339,168.20 | 49,671.40 | 265.0 | The WHS officer resigns on 11 June. Overtime builds again. |

## How the company is set up

- **Departments:**
  - Management;
  - Project Delivery (project and site managers, supervisors, estimator, engineers);
  - Site Operations (carpenters, formworkers, concreters, steel fixers, scaffolders, labourers, apprentices);
  - Plant & Equipment;
  - Safety & Quality;
  - Finance & Admin.
- **Pay basis:** everyone is paid monthly on 164.67 ordinary hours (38 × 52 ÷ 12), so one month compares fairly with the next. Real Australian construction sites usually pay wages staff weekly. Tell me if you want weekly files instead.
- **Earnings:**
  - ordinary hours, public holidays, inclement weather and leave;
  - 17.5% leave loading for wages staff;
  - overtime at 1.5x and 2.0x, with an overtime meal allowance;
  - industry, tool and leading-hand allowances;
  - the March bonus;
  - final-pay items.
- **Super:** 12% of qualifying earnings. That includes ordinary time, leave, leave loading, allowances and the bonus. It excludes overtime, the meal allowance and termination payments.
- **PAYG is an approximation.** It annualises the month at the 2026-27 resident rates (including the new 15% bracket), adds the 2% Medicare levy and takes off the low income tax offset. Unused leave and notice pay are taxed at 32%. These are not the ATO's Schedule 1 coefficients, and Clarivo doesn't check PAYG.
- **Redundancy pay** for the three March redundancies comes from the industry redundancy fund, outside payroll. So the registers show only notice pay and unused leave.
- **Public holidays** are Queensland's, including the Brisbane Ekka.
