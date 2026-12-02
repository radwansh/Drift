# Answer key: the seven planted mistakes

Every row in every file adds up, so none of these mistakes shows in the totals. Each one is the kind a payroll team misses until an audit, an employee complaint or an ATO letter.

The Clarivo messages quoted below are what the app actually produced when these files were put through its upload check, comparisons and Employee File.

| # | Mistake | Who and when | What it costs | Where Clarivo catches it |
|---|---|---|---|---|
| 1 | New starter never switched on for super | Rhys Calder (QH-1045), steel fixer, Aug–Dec 2026 | $4,846.87 of super not paid | Upload check, every month Aug–Dec |
| 2 | Old 11.5% super rate left in a pay template | Anjali Rao (QH-1008), estimator, all year | $725.50 of super short over the year | Upload check, every month |
| 3 | New allowance pay item not set to attract super | All site wages staff, Jan–Jun 2027 (33 people) | $5,740.09 of super short | Upload check (Jan–Jun), plus a clue in the Dec→Jan comparison |
| 4 | Hourly rate keyed as 64.50 instead of 46.50 | Ethan Marsh (QH-1020), carpenter, Nov–Dec 2026 | $6,712.08 overpaid (gross) | Oct→Nov comparison |
| 5 | A month's salary paid twice | Declan Shaw (QH-1004), site manager, Feb 2027 | $13,173.33 overpaid (gross) | Jan→Feb comparison |
| 6 | Fixed deductions taken while the employee was absent without pay | Tyler Whitcombe (QH-1030), labourer, Apr 2027 | Net pay of −$361.33 | Upload refused |
| 7 | A former employee's ID reissued to a new hire | QH-1018: Darren Pike (left Sep 2026), then Mia Fonoti (from Feb 2027) | Two people's pay history merged under one ID | Employee File |

The three super mistakes total **$11,312.46 of unpaid super**. Under Payday Super, unpaid super attracts the super guarantee charge, which costs more than the shortfall itself.

## 1. Super never switched on for a new starter

Rhys Calder joined on 3 August 2026. His employee record was never set up for super, so every month from August to December shows 0.00 in the super column. It was fixed in January (but see mistake 3).

**Clarivo:** the upload check for each month from August to December says:

> QH-1045: Employer super of 0.00 is below 12% of this employee's qualifying earnings of 7992.83, which is 959.14 — 959.14 less.

## 2. A legacy 11.5% rate

Anjali Rao's pay template still carries 11.5%, the super guarantee rate before 1 July 2025. She is short about 0.5% of her qualifying earnings every month, slightly more in March because of her bonus. It's easy to miss: her super looks normal and never changes.

**Clarivo:** every month's upload check says, for example:

> QH-1008: Employer super of 1322.50 is below 12% of this employee's qualifying earnings of 11500.00, which is 1380.00 — 57.50 less.

## 3. New allowance pay item without super

With the 1 January enterprise agreement increase, payroll created a new pay item, `Industry Allowance (EBA 2027)`, and retired the old `Industry Allowance`. Nobody ticked "subject to super" on the new item. Every site wages employee is $33.10 a month short from January. People who started or left part-way through a month are short less.

**Clarivo:**
- **December vs January comparison:** every affected person gets the same pair of notes. This is the clue that a pay item was swapped:
  > "Industry Allowance (EBA 2027)" appears for the first time, at 275.82.
  >
  > "Industry Allowance" is no longer present; it was 265.2.
- **January upload check:** 8 employees below 12% (7 of them this mistake, plus Anjali). For 21 more, Clarivo says the answer depends on a column. They took shutdown leave in January, and 12% of their leave loading is larger than the missing $33.10. Clarivo won't call a shortfall that depends on whether leave loading counts towards super.
- **February to June upload checks:** 27–31 employees are below 12% each month. All but one are this mistake; the other is Anjali (mistake 2). Each of these lines ends with "33.10 less". April has fewer because of the March redundancies.

## 4. Pay rate keyed wrong

Ethan Marsh's hourly rate was entered as 64.50 instead of 46.50 (two digits swapped) for November and December. It was corrected in January along with the enterprise agreement increase.

**Clarivo, October vs November comparison:**
> Net rose 33.2%, mostly from "Ordinary Hours" (+3003.9).
>
> Base pay rose 38.7% …

The December vs January comparison shows the reversal: "Base pay fell 25.0%".

## 5. Salary paid twice

An off-cycle run for February was merged into the month, so Declan Shaw's ordinary pay is doubled.

**Clarivo, January vs February comparison:**
> Base pay rose 100.0%, from 13173.33 to 26346.66.
>
> Net rose 74.8%, mostly from "Ordinary Hours" (+17429.33).

## 6. Negative net pay

Tyler Whitcombe worked 1–2 April, then went off on an unpaid workers' compensation claim; the insurer pays him outside payroll. Payroll still took his fixed deductions: salary sacrifice $400, child support $520 and union fee $48.10, against $606.77 of earnings.

**Clarivo stops the April file at upload:**
> 1 problem(s) stopped the import. First: QH-1030 (row 29): net is -361.33.

`corrected/payroll_2027_04_april_corrected.csv` is payroll's fix. It suspends the salary sacrifice and child support for April, leaving net pay of $558.67. Only Tyler's row differs.

After the corrected file is in, the March vs April and April vs May comparisons flag his absence and his return. Those flags are real events, not mistakes.

## 7. Recycled employee ID

Labourer Darren Pike (QH-1018) resigned on 18 September 2026. In February 2027, apprentice Mia Fonoti was set up under the same ID. In the month-to-month comparisons this looks like an ordinary new starter. The harm is to year-to-date figures and STP reporting, which now merge two people.

**Clarivo:** open the Employee File for QH-1018. It shows:
- a **"This id may have been reused"** warning;
- latest name Mia Fonoti, prior name Darren Pike.

## Flags that are *not* mistakes

The comparisons also flag real events. These are worth explaining in a demo, because they show Clarivo explains each variance rather than just raising alarms:

| Comparison | Flag | Why |
|---|---|---|
| Aug vs Sep | Darren Pike, base pay fell 36.4% | His final month: he left on 18 September |
| Oct vs Nov | Ella Whitford +15.8%, Nathan Bose +46.7% | Their first full month after starting part-way through October |
| Dec vs Jan | Ethan Marsh, base pay fell 25.0% | The correction of mistake 4 |
| Feb vs Mar | Net rose for 8 people, "mostly from Project Completion Bonus" | The Riverside bonus |
| Feb vs Mar | Jarrah Williams, Sione Tupou, Samuel Ng | Redundancy final pays: notice pay and unused leave |
| Feb vs Mar | Declan Shaw, base pay fell 50.0% | Back to normal after mistake 5 |
| Mar vs Apr | Net fell for 7 salaried staff | The bonus doesn't repeat |
| Mar vs Apr, Apr vs May | Tyler Whitcombe | His workers' compensation absence and return |
| May vs Jun | Kieran Doyle, base pay fell 59.1% | His final month: he left on 11 June |

The Annual Salaries page for FY2026/27 shows all 12 months as actuals, with no warnings.
