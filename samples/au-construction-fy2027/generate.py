"""
Twelve monthly payroll registers for a fictional Brisbane construction company,
financial year 2026-27 (1 July 2026 - 30 June 2027), with ordinary month-to-month
variances and seven planted mistakes. Deterministic: a re-run reproduces every file.

Every row reconciles exactly:
  Gross Earnings = sum of the earnings columns
  Net Pay        = Gross Earnings - PAYG - salary sacrifice - union fee - child support
Employer super sits outside both identities, as it does on a real register.
"""
import calendar
import csv
import datetime as dt
import json
import os
import random
import sys
from decimal import Decimal, ROUND_HALF_UP

OUT = sys.argv[1] if len(sys.argv) > 1 else "out"
os.makedirs(OUT, exist_ok=True)
rng = random.Random(20260701)

D = Decimal
CENT = D("0.01")


def money(x) -> Decimal:
    return D(str(x)).quantize(CENT, rounding=ROUND_HALF_UP)


def dollars(x) -> Decimal:
    return D(str(x)).quantize(D("1"), rounding=ROUND_HALF_UP)


STD_MONTH_HOURS = D(38) * 52 / 12  # 164.666...
DAY_HOURS = D("7.6")
LOADING = D("0.175")
SG_RATE = D("0.12")

# ---------------------------------------------------------------- calendar ---
MONTHS = [(2026, m) for m in range(7, 13)] + [(2027, m) for m in range(1, 7)]
# Queensland public holidays that fall on a weekday, FY2026-27 (Brisbane: Ekka included).
PUBLIC_HOLIDAYS = {
    dt.date(2026, 8, 12),   # Royal Queensland Show (Ekka), Brisbane area
    dt.date(2026, 10, 5),   # King's Birthday
    dt.date(2026, 12, 25),  # Christmas Day
    dt.date(2026, 12, 28),  # Boxing Day holiday (26 Dec is a Saturday)
    dt.date(2027, 1, 1),    # New Year's Day
    dt.date(2027, 1, 26),   # Australia Day
    dt.date(2027, 3, 26),   # Good Friday
    dt.date(2027, 3, 29),   # Easter Monday
    dt.date(2027, 4, 26),   # Anzac Day holiday (25 Apr is a Sunday)
    dt.date(2027, 5, 3),    # Labour Day
}


def weekdays(y, m, start=None, end=None):
    last = calendar.monthrange(y, m)[1]
    out = []
    for d in range(1, last + 1):
        day = dt.date(y, m, d)
        if day.weekday() >= 5:
            continue
        if start and day < start:
            continue
        if end and day > end:
            continue
        out.append(day)
    return out


MONTH_NAMES = {m: calendar.month_name[m].lower() for m in range(1, 13)}

# ------------------------------------------------------------- the people ---
# kind: "wages" (hourly, award/EBA) or "salary". rate: hourly for wages, annual for salary.
# trade: drives tool allowance; site: works on site (industry + travel allowance, weather, overtime).
P = []


def person(eid, name, dept, title, kind, rate, start, **kw):
    P.append(dict(id=eid, name=name, dept=dept, title=title, kind=kind, rate=D(str(rate)),
                  start=dt.date.fromisoformat(start), **kw))


# Salaried staff
person("QH-1001", "Marcus Ellery", "Management", "General Manager", "salary", 212000, "2015-03-02", sacrifice=1200, merit=D("0.03"))
person("QH-1002", "Fiona Achterberg", "Project Delivery", "Project Manager", "salary", 178000, "2018-07-16", sacrifice=1000)
person("QH-1003", "Rohan Mistry", "Project Delivery", "Project Manager", "salary", 168000, "2020-02-10")
person("QH-1004", "Declan Shaw", "Project Delivery", "Site Manager", "salary", 152000, "2017-09-04", site_staff=True)
person("QH-1005", "Tomasz Wrona", "Project Delivery", "Site Manager", "salary", 146000, "2019-05-20", sacrifice=500, site_staff=True)
person("QH-1006", "Brett Cullinane", "Project Delivery", "Site Supervisor", "salary", 128000, "2016-11-14", site_staff=True)
person("QH-1007", "Leilani Kahale", "Project Delivery", "Site Supervisor", "salary", 124000, "2021-01-18", site_staff=True)
person("QH-1008", "Anjali Rao", "Project Delivery", "Estimator", "salary", 138000, "2014-08-11")
person("QH-1009", "Sean O'Rourke", "Project Delivery", "Contract Administrator", "salary", 112000, "2022-03-07")
person("QH-1010", "Hannah Delacroix", "Project Delivery", "Project Engineer", "salary", 105000, "2023-01-30")
person("QH-1011", "Joel Tamura", "Project Delivery", "Cadet Engineer", "salary", 68000, "2025-02-03", merit=D("0.06"))
person("QH-1012", "Priscilla Nwosu", "Safety & Quality", "WHS Manager", "salary", 132000, "2019-10-28")
person("QH-1013", "Kieran Doyle", "Safety & Quality", "WHS Officer", "salary", 92000, "2022-08-22",
       end="2027-06-11", unused_al=92)
person("QH-1014", "Megan Fairweather", "Finance & Admin", "Payroll & HR Officer", "salary", 86000, "2020-06-15")
person("QH-1015", "Daniel Okafor", "Finance & Admin", "Accounts Officer", "salary", 76000, "2021-09-13", fte=D("0.8"))
person("QH-1016", "Rosa Benedetti", "Finance & Admin", "Office Administrator", "salary", 64000, "2023-04-17", fte=D("0.6"))
person("QH-1017", "Wayne Hollis", "Plant & Equipment", "Plant & Equipment Coordinator", "salary", 98000, "2018-02-26")
person("QH-1048", "Ella Whitford", "Project Delivery", "Project Engineer", "salary", 102000, "2026-10-06")

# Wages staff (hourly)
person("QH-1018", "Darren Pike", "Site Operations", "Labourer", "wages", "36.80", "2021-04-12", site=True,
       end="2026-09-18", unused_al=D("64.6"))
person("QH-1019", "Luke Barrington", "Site Operations", "Leading Hand Carpenter", "wages", "49.80", "2016-06-06",
       site=True, trade=True, leading_hand=True, sacrifice=300, union=True, ot=D("1.2"))
person("QH-1020", "Ethan Marsh", "Site Operations", "Carpenter", "wages", "46.50", "2020-10-19", site=True, trade=True, union=True)
person("QH-1021", "Ioane Faleolo", "Site Operations", "Carpenter", "wages", "46.50", "2019-03-25", site=True, trade=True, union=True)
person("QH-1022", "Callum Fraser", "Site Operations", "Carpenter", "wages", "46.50", "2022-07-04", site=True, trade=True)
person("QH-1023", "Nikolai Petrov", "Site Operations", "Formworker", "wages", "45.20", "2018-05-14", site=True, trade=True, union=True)
person("QH-1024", "Jarrah Williams", "Site Operations", "Formworker", "wages", "45.20", "2023-02-20", site=True, trade=True,
       end="2027-03-25", unused_al=D("83.6"), redundant=True)
person("QH-1025", "Mateo Alvarez", "Site Operations", "Concreter", "wages", "44.10", "2019-08-05", site=True, union=True)
person("QH-1026", "Sione Tupou", "Site Operations", "Concreter", "wages", "44.10", "2021-11-08", site=True, union=True,
       end="2027-03-25", unused_al=D("101.3"), redundant=True)
person("QH-1027", "Brendan Kelly", "Site Operations", "Steel Fixer", "wages", "45.80", "2017-02-13", site=True, trade=True, union=True)
person("QH-1028", "Ahmed Haddad", "Site Operations", "Steel Fixer", "wages", "45.80", "2022-09-26", site=True, trade=True)
person("QH-1029", "Corey Atkins", "Site Operations", "Scaffolder", "wages", "46.20", "2020-01-20", site=True, union=True)
person("QH-1030", "Tyler Whitcombe", "Site Operations", "Labourer", "wages", "36.80", "2022-05-02", site=True, union=True,
       sacrifice=400, child_support=520)
person("QH-1031", "Samuel Ng", "Site Operations", "Labourer", "wages", "36.80", "2024-03-11", site=True,
       end="2027-03-25", unused_al=D("58.9"), redundant=True)
person("QH-1032", "Patrick Byrne", "Site Operations", "Labourer", "wages", "36.80", "2018-10-08", site=True, union=True)
person("QH-1033", "Kiri Ngata", "Site Operations", "Labourer", "wages", "36.80", "2023-06-19", site=True)
person("QH-1034", "Dylan Cross", "Site Operations", "Apprentice Carpenter (3rd year)", "wages", "30.20", "2024-01-29",
       site=True, apprentice_tools=True, ot=D("0.5"))
person("QH-1035", "Ruby Castellano", "Site Operations", "Apprentice Carpenter (2nd year)", "wages", "25.60", "2025-01-28",
       site=True, apprentice_tools=True, ot=D("0.5"))
person("QH-1041", "Jake Ferreira", "Site Operations", "Labourer", "wages", "36.80", "2024-08-26", site=True)
person("QH-1042", "Hamish Duncan", "Site Operations", "Carpenter", "wages", "46.50", "2017-07-17", site=True, trade=True, union=True)
person("QH-1043", "Vinh Tran", "Site Operations", "Formworker", "wages", "45.20", "2021-02-01", site=True, trade=True)
person("QH-1044", "Leroy Matthews", "Site Operations", "Concreter", "wages", "44.10", "2019-12-02", site=True, union=True)
person("QH-1036", "Garry Pemberton", "Plant & Equipment", "Excavator Operator", "wages", "47.60", "2016-04-18", site=True,
       union=True, child_support=610)
person("QH-1037", "Stuart McAllister", "Plant & Equipment", "Crane Operator", "wages", "52.30", "2015-11-09", site=True, union=True)
person("QH-1038", "Bilal Rahimi", "Plant & Equipment", "Plant Operator", "wages", "46.10", "2020-08-31", site=True)
person("QH-1039", "Owen Treloar", "Plant & Equipment", "Diesel Mechanic", "wages", "48.20", "2019-06-03", trade=True, ot=D("0.8"))
person("QH-1040", "Trent Gallagher", "Plant & Equipment", "Storeman", "wages", "35.90", "2022-11-21", ot=D("0.3"))
# Joiners
person("QH-1045", "Rhys Calder", "Site Operations", "Steel Fixer", "wages", "45.80", "2026-08-03", site=True, trade=True)
person("QH-1046", "Mitchell Grogan", "Site Operations", "Formworker", "wages", "45.20", "2026-08-03", site=True, trade=True)
person("QH-1047", "Andre Fontaine", "Site Operations", "Concreter", "wages", "44.10", "2026-08-03", site=True)
person("QH-1049", "Nathan Bose", "Site Operations", "Scaffolder", "wages", "46.20", "2026-10-12", site=True)
# Mistake 7: the departed Darren Pike's id is reissued to a new apprentice.
person("QH-1018#2", "Mia Fonoti", "Site Operations", "Apprentice Carpenter (1st year)", "wages", "21.40", "2027-02-01",
       site=True, apprentice_tools=True, ot=D("0.3"), export_id="QH-1018")
person("QH-1050", "Cooper Halloran", "Site Operations", "Apprentice Carpenter (1st year)", "wages", "21.40", "2027-02-01",
       site=True, apprentice_tools=True, ot=D("0.3"))
person("QH-1051", "Desmond Achebe", "Plant & Equipment", "Crane Operator", "wages", "52.30", "2027-05-04", site=True)
person("QH-1052", "Liam Sorensen", "Site Operations", "Carpenter", "wages", "46.50", "2027-05-04", site=True, trade=True)
person("QH-1053", "Pita Havili", "Site Operations", "Labourer", "wages", "36.80", "2027-05-04", site=True)

for p in P:
    p.setdefault("fte", D(1))
    p.setdefault("sacrifice", 0)
    p.setdefault("child_support", 0)
    p.setdefault("ot", D(1))
    p.setdefault("export_id", p["id"])
    p["end"] = dt.date.fromisoformat(p["end"]) if p.get("end") else None
    p["ot_factor"] = p["ot"] * D(str(rng.choice([0.7, 0.8, 0.9, 1.0, 1.0, 1.1, 1.2, 1.3])))

# ------------------------------------------------------------ rates by month ---
EBA_DATE = dt.date(2027, 1, 1)     # site wages +4.0% (enterprise agreement anniversary)
MERIT_DATE = dt.date(2026, 9, 1)   # salaried review
EBA = D("1.04")


def hourly_rate(p, y, m):
    first = dt.date(y, m, 1)
    if p["kind"] == "wages":
        r = p["rate"]
        if first >= EBA_DATE:
            r = money(r * EBA)
        # Mistake 4: Ethan Marsh's rate keyed as 64.50 instead of 46.50 in November and December.
        if p["id"] == "QH-1020" and (y, m) in [(2026, 11), (2026, 12)]:
            r = D("64.50")
        return r
    annual = p["rate"]
    if first >= MERIT_DATE and p["start"] < MERIT_DATE:
        annual = (annual * (1 + p.get("merit", D("0.04")))).quantize(D("1"))
    return annual  # annual salary for salaried staff


def monthly_base(p, y, m):
    r = hourly_rate(p, y, m)
    if p["kind"] == "wages":
        return money(r * STD_MONTH_HOURS * p["fte"]), r
    return money(r / 12 * p["fte"]), money(r / 52 / 38)


# Allowances, per week, and the 1 January 2027 EBA rates.
def weekly(amount):
    return money(D(str(amount)) * 52 / 12)


IND_OLD, IND_NEW = weekly("61.20"), weekly("63.65")
TOOL_TRADE = {False: weekly("42.90"), True: weekly("44.62")}
TOOL_APPR = {False: weekly("25.70"), True: weekly("26.73")}
LEADING_HAND = {False: weekly("54.80"), True: weekly("56.99")}
MEAL = {False: D("19.30"), True: D("20.07")}

OT_PROFILE = {7: 8, 8: 10, 9: 16, 10: 20, 11: 22, 12: 6, 1: 2, 2: 6, 3: 18, 4: 4, 5: 8, 6: 10}
WEATHER_HOURS = {10: D("3.8"), 11: D("7.6"), 12: D("3.8"), 1: D("11.4"), 2: D("22.8"), 3: D("15.2")}

# Annual leave days outside the Christmas shutdown, seeded.
EXTRA_AL = {}
for (y, m), count, days in [((2026, 7), 4, 5), ((2026, 9), 3, 5), ((2026, 10), 4, 5), ((2027, 4), 5, 5),
                            ((2027, 6), 3, 4), ((2026, 8), 2, 3), ((2027, 2), 2, 3), ((2027, 5), 2, 2)]:
    pool = [p["id"] for p in P if p["start"] < dt.date(y, m, 1) and not (p["end"] and p["end"] < dt.date(y, m, 1))
            and p["id"] not in ("QH-1030", "QH-1004", "QH-1020")]
    for pid in rng.sample(pool, count):
        EXTRA_AL[(pid, y, m)] = days

PROJECT_BONUS = {"QH-1001": 10000, "QH-1002": 8000, "QH-1003": 6000, "QH-1004": 5000, "QH-1005": 5000,
                 "QH-1006": 3500, "QH-1007": 3500, "QH-1008": 2500, "QH-1009": 2500, "QH-1010": 2000,
                 "QH-1048": 1500, "QH-1011": 1000}


# --------------------------------------------------------------------- tax ---
def annual_tax(t: Decimal) -> Decimal:
    """2026-27 resident rates, Medicare levy 2%, low income tax offset. An approximation of
    PAYG withholding by annualising the month, not the ATO's Schedule 1 coefficients."""
    t = max(D(0), t)
    if t <= 18200:
        tax = D(0)
    elif t <= 45000:
        tax = (t - 18200) * D("0.15")
    elif t <= 135000:
        tax = D(4020) + (t - 45000) * D("0.30")
    elif t <= 190000:
        tax = D(31020) + (t - 135000) * D("0.37")
    else:
        tax = D(51370) + (t - 190000) * D("0.45")
    if t <= 37500:
        lito = D(700)
    elif t <= 45000:
        lito = D(700) - (t - 37500) * D("0.05")
    elif t <= 66667:
        lito = D(325) - (t - 45000) * D("0.015")
    else:
        lito = D(0)
    return max(D(0), tax - max(D(0), lito)) + t * D("0.02")


def payg(taxable_month: Decimal, lump: Decimal = D(0)) -> Decimal:
    if taxable_month <= 0:
        regular = D(0)
    else:
        regular = annual_tax(taxable_month * 12) / 12
    return dollars(regular + lump * D("0.32"))


# ----------------------------------------------------------------- columns ---
EARNINGS_COLS = ["Ordinary Hours", "Public Holiday Pay", "Inclement Weather Pay", "Annual Leave", "Personal Leave",
                 "Annual Leave Loading", "Overtime (1.5x)", "Overtime (2.0x)", "INDUSTRY", "Tool Allowance",
                 "Leading Hand Allowance", "Meal Allowance (Overtime)", "Project Completion Bonus",
                 "Unused Annual Leave on Termination", "Annual Leave Loading on Termination",
                 "Payment in Lieu of Notice"]
DEDUCTION_COLS = ["PAYG Withholding", "Salary Sacrifice (Superannuation)", "Union Fee", "Child Support Deduction"]
UNION_FEE = D("48.10")


def industry_header(y, m):
    # Mistake 3: from January the allowance is paid through a new pay item.
    return "Industry Allowance (EBA 2027)" if dt.date(y, m, 1) >= EBA_DATE else "Industry Allowance"


def build_month(y, m):
    first, last = dt.date(y, m, 1), dt.date(y, m, calendar.monthrange(y, m)[1])
    eba = first >= EBA_DATE
    all_days = weekdays(y, m)
    rows, notes = [], []
    for p in P:
        if p["start"] > last or (p["end"] and p["end"] < first):
            continue
        start = max(p["start"], first)
        end = min(p["end"], last) if p["end"] else last
        employed = weekdays(y, m, start, end)
        share = D(len(employed)) / D(len(all_days))
        base_full, hr = monthly_base(p, y, m)
        base = money(base_full * share)
        hr_eff = hr * p["fte"]
        ph_days = [d for d in employed if d in PUBLIC_HOLIDAYS]
        is_site = p.get("site", False)
        wages = p["kind"] == "wages"
        e = {c: D(0) for c in EARNINGS_COLS}
        ot_hours = D(0)

        # --- leave and holidays, carved out of the month's ordinary pay
        ph_hours = DAY_HOURS * len(ph_days)
        al_days = EXTRA_AL.get((p["id"], y, m), 0)
        if (y, m) == (2026, 12):
            al_days = 7 if (wages or p.get("site_staff")) else 4
        if (y, m) == (2027, 1):
            al_days = 5 if (wages or p.get("site_staff")) else 0
        if p["start"] > first:  # joiners take no leave in their first month
            al_days = 0
        al_days = min(al_days, len(employed) - len(ph_days))
        pl_days = 1 if rng.random() < 0.18 else 0
        if rng.random() < 0.05:
            pl_days = 2
        pl_days = min(pl_days, len(employed) - len(ph_days) - al_days)
        weather = WEATHER_HOURS.get(m, D(0)) if (wages and is_site) else D(0)
        if p["start"] > first:
            weather = (weather * share).quantize(D("0.1"))

        e["Public Holiday Pay"] = money(ph_hours * hr_eff)
        e["Annual Leave"] = money(DAY_HOURS * al_days * hr_eff)
        e["Personal Leave"] = money(DAY_HOURS * pl_days * hr_eff)
        e["Inclement Weather Pay"] = money(weather * hr)
        e["Ordinary Hours"] = base - e["Public Holiday Pay"] - e["Annual Leave"] - e["Personal Leave"] - e["Inclement Weather Pay"]
        if wages:
            e["Annual Leave Loading"] = money(e["Annual Leave"] * LOADING)

        # Mistake 6: Tyler Whitcombe works 1-2 April, then is off on an unpaid workers' compensation claim.
        if p["id"] == "QH-1030" and (y, m) == (2027, 4):
            employed = [d for d in employed if d <= dt.date(2027, 4, 2)]
            for c in ("Public Holiday Pay", "Annual Leave", "Personal Leave", "Inclement Weather Pay", "Annual Leave Loading"):
                e[c] = D(0)
            e["Ordinary Hours"] = money(DAY_HOURS * len(employed) * hr)
            notes.append(("QH-1030", "unpaid workers' compensation absence from 5 April"))
        worked_days = len(employed) - len(ph_days) - al_days - pl_days
        if p["id"] == "QH-1030" and (y, m) == (2027, 4):
            worked_days = len(employed)

        # --- overtime, site workers mostly
        if wages:
            base_ot = D(OT_PROFILE[m]) * p["ot_factor"] * (D(worked_days) / D(len(all_days)))
            if p["id"] == "QH-1030" and (y, m) == (2027, 4):
                base_ot = D(0)
            ot_hours = (base_ot * 2).quantize(D("1"), rounding=ROUND_HALF_UP) / 2
            ot15 = (ot_hours * D("0.65") * 2).quantize(D("1"), rounding=ROUND_HALF_UP) / 2
            ot20 = ot_hours - ot15
            e["Overtime (1.5x)"] = money(ot15 * hr * D("1.5"))
            e["Overtime (2.0x)"] = money(ot20 * hr * D("2.0"))
            meals = int(ot_hours // 4)
            e["Meal Allowance (Overtime)"] = money(MEAL[eba] * meals)

        # --- allowances
        if wages and is_site:
            prorate = share if not (p["id"] == "QH-1030" and (y, m) == (2027, 4)) else D(len(employed)) / D(len(all_days))
            e["INDUSTRY"] = money((IND_NEW if eba else IND_OLD) * prorate)
            if p.get("trade"):
                e["Tool Allowance"] = money(TOOL_TRADE[eba] * prorate)
            if p.get("apprentice_tools"):
                e["Tool Allowance"] = money(TOOL_APPR[eba] * prorate)
            if p.get("leading_hand"):
                e["Leading Hand Allowance"] = money(LEADING_HAND[eba] * prorate)
        elif wages and p.get("trade"):  # the mechanic
            e["Tool Allowance"] = money(TOOL_TRADE[eba] * share)

        # --- bonus at practical completion of the Riverside project, March 2027
        if (y, m) == (2027, 3):
            if p["id"] in PROJECT_BONUS:
                e["Project Completion Bonus"] = D(PROJECT_BONUS[p["id"]])
            elif wages and is_site:
                e["Project Completion Bonus"] = D(500) if p.get("apprentice_tools") else D(750)

        # --- final pay
        lump = D(0)
        if p["end"] and first <= p["end"] <= last:
            ual = money(p["unused_al"] * hr_eff)
            e["Unused Annual Leave on Termination"] = ual
            if wages:
                e["Annual Leave Loading on Termination"] = money(ual * LOADING)
            if p.get("redundant"):
                e["Payment in Lieu of Notice"] = money(D(76) * hr)
            lump = e["Unused Annual Leave on Termination"] + e["Annual Leave Loading on Termination"] + e["Payment in Lieu of Notice"]

        # Mistake 5: Declan Shaw's February salary is paid twice (an off-cycle run duplicated into the month).
        if p["id"] == "QH-1004" and (y, m) == (2027, 2):
            e["Ordinary Hours"] = e["Ordinary Hours"] * 2

        gross = sum(e.values(), D(0))
        sacrifice = D(p["sacrifice"])
        union = UNION_FEE if p.get("union") else D(0)
        child = D(p["child_support"])
        tax = payg(gross - sacrifice - lump, lump)
        if p["id"] == "QH-1030" and (y, m) == (2027, 4):
            tax = D(0)
        net = gross - tax - sacrifice - union - child

        # --- employer super: 12% of qualifying earnings
        qe_cols = ["Ordinary Hours", "Public Holiday Pay", "Inclement Weather Pay", "Annual Leave", "Personal Leave",
                   "Annual Leave Loading", "INDUSTRY", "Tool Allowance", "Leading Hand Allowance",
                   "Project Completion Bonus"]
        qe = sum((e[c] for c in qe_cols), D(0))
        sg = money(qe * SG_RATE)
        # Mistake 1: Rhys Calder was never switched on for super, August to December.
        if p["id"] == "QH-1045" and first < EBA_DATE:
            sg = D(0)
        # Mistake 2: Anjali Rao carries a legacy 11.5% super rate in her pay template.
        if p["id"] == "QH-1008":
            sg = money(qe * D("0.115"))
        # Mistake 3: the new industry allowance pay item is not marked as subject to super.
        if eba and e["INDUSTRY"] > 0:
            sg = money((qe - e["INDUSTRY"]) * SG_RATE)

        row = {
            "Employee ID": p["export_id"], "Full Name": p["name"], "Department": p["dept"], "Job Title": p["title"],
        }
        for c in EARNINGS_COLS:
            row[industry_header(y, m) if c == "INDUSTRY" else c] = e[c]
        row["Gross Earnings"] = gross
        row["PAYG Withholding"] = tax
        row["Salary Sacrifice (Superannuation)"] = sacrifice
        row["Union Fee"] = union
        row["Child Support Deduction"] = child
        row["Net Pay"] = net
        row["Superannuation Guarantee Contribution"] = sg
        row["Overtime Hours"] = ot_hours
        row["FTE"] = p["fte"]
        row["Start Date"] = p["start"].isoformat()
        row["Termination Date"] = p["end"].isoformat() if (p["end"] and first <= p["end"] <= last) else ""
        rows.append(row)
    rows.sort(key=lambda r: (r["Employee ID"], r["Full Name"]))
    return rows


def write_csv(path, header, rows):
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        for r in rows:
            out = []
            for h in header:
                v = r[h]
                if h == "FTE":
                    out.append(f"{v.normalize()}")
                elif h == "Overtime Hours":
                    out.append(f"{v:.1f}")
                elif isinstance(v, Decimal):
                    out.append(f"{v:.2f}")
                else:
                    out.append(v)
            w.writerow(out)


summary = []
for (y, m) in MONTHS:
    rows = build_month(y, m)
    header = list(rows[0].keys())
    path = os.path.join(OUT, f"payroll_{y}_{m:02d}_{MONTH_NAMES[m]}.csv")
    write_csv(path, header, rows)
    if (y, m) == (2027, 4):
        # The corrected April re-export: payroll suspends Tyler Whitcombe's salary sacrifice and
        # child support for the month he was absent, so his net pay is no longer negative.
        fixed = [dict(r) for r in rows]
        for r in fixed:
            if r["Employee ID"] == "QH-1030":
                r["Salary Sacrifice (Superannuation)"] = D(0)
                r["Child Support Deduction"] = D(0)
                r["Net Pay"] = r["Gross Earnings"] - r["PAYG Withholding"] - r["Union Fee"]
        os.makedirs(os.path.join(OUT, "corrected"), exist_ok=True)
        write_csv(os.path.join(OUT, "corrected", "payroll_2027_04_april_corrected.csv"), header, fixed)
    gross = sum(r["Gross Earnings"] for r in rows)
    net = sum(r["Net Pay"] for r in rows)
    sg = sum(r["Superannuation Guarantee Contribution"] for r in rows)
    payg_total = sum(r["PAYG Withholding"] for r in rows)
    ot = sum(r["Overtime Hours"] for r in rows)
    summary.append(dict(file=os.path.basename(path), month=f"{y}-{m:02d}", headcount=len(rows), gross=str(gross),
                        net=str(net), payg=str(payg_total), super=str(sg), overtime_hours=str(ot)))

with open(os.path.join(OUT, "summary.json"), "w") as f:
    json.dump(summary, f, indent=2)
for s in summary:
    print(s)
