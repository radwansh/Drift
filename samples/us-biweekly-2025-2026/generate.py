"""
Bi-weekly US payroll registers for a fictional Illinois distribution company,
calendar 2025 (26 pay periods) and 2026 up to the period ending 14 Nov 2026 (22 files: 23 periods with one left out),
with one 2026 period deliberately left out. Gusto/ADP-style column names.

Rates used (cited in the review): Social Security 6.2% employee + 6.2% employer up to
the wage base ($176,100 in 2025, $184,500 in 2026); Medicare 1.45% each, no cap, plus
0.9% Additional Medicare (employee only) on wages above $200,000 in the year.
Federal and state income tax are approximations (annualised brackets, Illinois flat
4.95%); FUTA 0.6% on the first $7,000; SUTA modelled at 3.0% on the first $13,500.
Nothing here checks income tax, so the approximation does not affect the review.

Planted issues (for the review, not a demo):
  U1 2026: Social Security keeps being withheld and matched for the CEO after the
     $184,500 wage base is reached.
  U2 2026: a terminated warehouse associate (termination date 2026-06-12) is still
     paid in the next two periods, with the termination date on the row.
  U3 2026: 401(k) employer match is zero for one employee for five periods while
     the employee still defers.
  U4 2026: an exempt (salaried) operations manager is paid overtime for three periods.
  U5 2026: retro pay after the April merit increase (legitimate one-off).
  U6 2026: the period ending 2026-08-22 is not uploaded (a gap).
Every row reconciles: gross = earnings; net = gross - taxes - deductions.
"""
import csv, datetime as dt, json, os, random, sys
from decimal import Decimal as D, ROUND_HALF_UP

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
rng = random.Random(4242)
C = D("0.01")
def m(x): return D(str(x)).quantize(C, rounding=ROUND_HALF_UP)

SS_BASE = {2025: D(176100), 2026: D(184500)}
FUTA_BASE, SUTA_BASE = D(7000), D(13500)

# id, name, dept, title, flsa, kind, rate (hourly or annual), hire, extras
P = []
def emp(i, name, dept, title, flsa, kind, rate, hire, **kw):
    P.append(dict(id=i, name=name, dept=dept, title=title, flsa=flsa, kind=kind, rate=D(str(rate)),
                  hire=dt.date.fromisoformat(hire), **kw))

emp("PO-0101", "Caroline Whitaker", "Executive", "Chief Executive Officer", "Exempt", "salary", 265000, "2014-03-03", k401=D("0.08"), med=D("212.00"))
emp("PO-0102", "Marcus Delgado", "Finance & HR", "Controller", "Exempt", "salary", 148000, "2017-06-12", k401=D("0.06"), med=D("188.00"))
emp("PO-0103", "Priya Natarajan", "Finance & HR", "HR Manager", "Exempt", "salary", 112000, "2019-02-04", k401=D("0.05"), med=D("146.00"))
emp("PO-0104", "Tom Brennan", "Finance & HR", "Payroll Specialist", "Non-exempt", "hourly", "34.50", "2021-09-13", k401=D("0.04"), med=D("96.00"))
emp("PO-0105", "Angela Foss", "Finance & HR", "AP Clerk", "Non-exempt", "hourly", "26.75", "2022-04-18", k401=D("0.03"))
emp("PO-0106", "Derek Lindgren", "Operations", "Operations Manager", "Exempt", "salary", 118000, "2016-08-22", k401=D("0.06"), med=D("188.00"))
emp("PO-0107", "Shanice Porter", "Operations", "Warehouse Supervisor", "Exempt", "salary", 84000, "2018-11-05", k401=D("0.05"), med=D("146.00"))
emp("PO-0108", "Ramon Ortiz", "Operations", "Warehouse Supervisor", "Exempt", "salary", 82000, "2020-03-16", k401=D("0.04"), med=D("212.00"))
emp("PO-0109", "Kelly Nguyen", "Sales", "Sales Director", "Exempt", "salary", 136000, "2015-05-11", k401=D("0.07"), med=D("146.00"), commission=D("0.020"))
for n, (name, hire) in enumerate([("Jordan Pierce", "2019-07-08"), ("Alexis Moreau", "2021-01-25"), ("Brian Okafor", "2023-03-06"), ("Megan Tully", "2024-06-17")]):
    emp(f"PO-011{n}", name, "Sales", "Account Executive", "Exempt", "salary", [72000, 70000, 66000, 64000][n], hire,
        k401=D("0.04"), med=D("96.00"), commission=D("0.045"))
emp("PO-0120", "Grace Holloway", "Customer Service", "Customer Service Lead", "Non-exempt", "hourly", "27.40", "2019-10-14", k401=D("0.04"), med=D("96.00"))
for n in range(5):
    emp(f"PO-012{n+1}", ["Luis Romero", "Tasha Greene", "Owen Fitzgerald", "Dana Kowalski", "Aisha Bello"][n], "Customer Service",
        "Customer Service Representative", "Non-exempt", "hourly", ["22.80", "22.80", "21.90", "21.90", "21.50"][n],
        ["2020-05-04", "2021-08-16", "2022-10-03", "2023-07-24", "2025-01-13"][n], k401=D("0.03") if n % 2 == 0 else D(0))
names_wh = ["Carlos Mendez", "Tyrone Banks", "Hector Salinas", "Jake Kowalczyk", "Ricky Dawson", "Jamal Carter", "Ben Schultz",
            "Victor Alvarez", "Nate Olsen", "Sam Petrovic", "Eddie Morales", "Kevin O'Hara", "Andre Simmons", "Luke Brandt",
            "Mario Russo", "Chris Yamada", "Darnell Hayes", "Paul Novak"]
for n, name in enumerate(names_wh):
    emp(f"PO-02{n+10}", name, "Warehouse", "Warehouse Associate" if n % 4 else "Forklift Operator", "Non-exempt", "hourly",
        "21.75" if n % 4 else "24.25", f"20{18 + n % 7}-{1 + n % 12:02d}-{5 + n % 20:02d}",
        k401=D("0.03") if n % 3 == 0 else D(0), med=D("96.00") if n % 2 == 0 else D(0), ot=D(str(1.0 + (n % 5) * 0.15)))
for n, name in enumerate(["Gary Whitfield", "Ron Castillo", "Dwayne Price", "Mike Sorensen", "Earl Jenkins", "Tony Vasquez"]):
    emp(f"PO-03{n+10}", name, "Transport", "CDL Driver", "Non-exempt", "hourly", "29.50", f"20{17 + n}-0{1 + n}-1{n}",
        k401=D("0.04") if n % 2 == 0 else D(0), med=D("188.00") if n % 2 else D("96.00"), ot=D("1.4"))
# 2025 and 2026 movements
emp("PO-0401", "Hannah Lowell", "Sales", "Account Executive", "Exempt", "salary", 66000, "2025-04-07", k401=D("0.04"), med=D("96.00"), commission=D("0.045"))
emp("PO-0402", "Isaac Moreno", "Warehouse", "Warehouse Associate", "Non-exempt", "hourly", "21.75", "2025-09-15", ot=D("1.2"))
emp("PO-0403", "Rachel Kim", "Finance & HR", "Payroll Specialist", "Non-exempt", "hourly", "33.00", "2026-02-09", k401=D("0.05"), med=D("96.00"))
emp("PO-0404", "Devon Wright", "Warehouse", "Warehouse Associate", "Non-exempt", "hourly", "22.40", "2026-05-04", ot=D("1.1"))
emp("PO-0405", "Lena Fischer", "Customer Service", "Customer Service Representative", "Non-exempt", "hourly", "22.40", "2026-09-21")
for p in P:
    p.setdefault("k401", D(0)); p.setdefault("med", D(0)); p.setdefault("commission", D(0)); p.setdefault("ot", D("1.0"))
    p["term"] = None
# leavers
def leave(i, d, payout_hours):
    for p in P:
        if p["id"] == i: p["term"] = dt.date.fromisoformat(d); p["pto_payout"] = D(payout_hours)
leave("PO-0105", "2025-07-18", "46")     # AP clerk resigns
leave("PO-0212", "2025-10-31", "22")     # warehouse associate
leave("PO-0125", "2026-03-13", "18")     # CS rep (hired 2025)
leave("PO-0218", "2026-06-12", "31")     # U2: still paid after this
leave("PO-0313", "2026-10-02", "40")     # driver

MERIT = {2025: dt.date(2025, 4, 1), 2026: dt.date(2026, 4, 1)}
HOLIDAYS = {dt.date(2025, 1, 1), dt.date(2025, 5, 26), dt.date(2025, 7, 4), dt.date(2025, 9, 1), dt.date(2025, 11, 27), dt.date(2025, 11, 28), dt.date(2025, 12, 25),
            dt.date(2026, 1, 1), dt.date(2026, 5, 25), dt.date(2026, 7, 3), dt.date(2026, 9, 7), dt.date(2026, 11, 26), dt.date(2026, 11, 27), dt.date(2026, 12, 25)}
OT_SEASON = {1: 4, 2: 3, 3: 4, 4: 4, 5: 5, 6: 5, 7: 5, 8: 6, 9: 7, 10: 9, 11: 12, 12: 10}

def rate_for(p, end):
    r = p["rate"]
    for y, d in MERIT.items():
        if end >= d and p["hire"] < d:
            r = r * (D("1.035") if p["kind"] == "hourly" else D("1.04"))
    return (m(r) if p["kind"] == "hourly" else r.quantize(D(1)))

def fed_tax(annual):
    std = D(15750)
    t = max(D(0), annual - std); tax = D(0)
    for lo, hi, rt in [(0, 11925, "0.10"), (11925, 48475, "0.12"), (48475, 103350, "0.22"), (103350, 197300, "0.24"),
                       (197300, 250525, "0.32"), (250525, 626350, "0.35"), (626350, 10**9, "0.37")]:
        if t > lo: tax += (min(t, D(hi)) - lo) * D(rt)
    return tax

periods = []
end = dt.date(2025, 1, 11)
while end <= dt.date(2026, 11, 21):
    periods.append((end - dt.timedelta(days=13), end)); end += dt.timedelta(days=14)
SKIP = {dt.date(2026, 8, 22)}   # U6

ytd = {}  # (id, year) -> dict
summary = []
for (start, end) in periods:
    y = end.year
    rows = []
    for p in P:
        if p["hire"] > end: continue
        if p["term"] and p["term"] < start:
            # U2: PO-0218 still paid for two periods after termination
            if not (p["id"] == "PO-0218" and start <= dt.date(2026, 7, 10)): continue
        Y = ytd.setdefault((p["id"], y), dict(ss=D(0), medw=D(0), futa=D(0), suta=D(0)))
        r = rate_for(p, end)
        hourly_equiv = r if p["kind"] == "hourly" else m(r / 2080)
        days = [start + dt.timedelta(days=i) for i in range(14) if (start + dt.timedelta(days=i)).weekday() < 5]
        work_days = [d for d in days if d >= p["hire"] and (not p["term"] or d <= p["term"] or p["id"] == "PO-0218")]
        share = D(len(work_days)) / D(10)
        hol = sum(1 for d in work_days if d in HOLIDAYS)
        pto_days = 0
        if rng.random() < 0.12: pto_days = rng.choice([1, 1, 2, 3, 5])
        if end.month == 12 and end.day > 20 and rng.random() < 0.5: pto_days = max(pto_days, 3)
        pto_days = min(pto_days, len(work_days) - hol)
        e = {k: D(0) for k in ["Regular Earnings", "Overtime Earnings", "Holiday Pay", "PTO Pay", "Bonus", "Commission", "Retro Pay"]}
        reg_hours = D(8) * (len(work_days) - hol - pto_days)
        ot_hours = D(0)
        if p["kind"] == "hourly":
            e["Regular Earnings"] = m(reg_hours * r)
            e["Holiday Pay"] = m(D(8) * hol * r)
            e["PTO Pay"] = m(D(8) * pto_days * r)
            if p["dept"] in ("Warehouse", "Transport", "Customer Service"):
                ot_hours = (D(OT_SEASON[end.month]) * p["ot"] * share * D(str(rng.choice([0.6, 0.8, 1.0, 1.2, 1.5])))).quantize(D("0.5"))
                if p["dept"] == "Customer Service": ot_hours = (ot_hours / 3).quantize(D("0.5"))
                e["Overtime Earnings"] = m(ot_hours * r * D("1.5"))
        else:
            period_pay = m(r / 26 * share)
            e["Holiday Pay"] = m(D(8) * hol * hourly_equiv)
            e["PTO Pay"] = m(D(8) * pto_days * hourly_equiv)
            e["Regular Earnings"] = period_pay - e["Holiday Pay"] - e["PTO Pay"]
            reg_hours = D(8) * (len(work_days) - hol - pto_days)
            # U4: exempt operations manager paid overtime, three periods in Oct 2026
            if p["id"] == "PO-0106" and dt.date(2026, 10, 1) <= end <= dt.date(2026, 11, 7):
                ot_hours = D(12); e["Overtime Earnings"] = m(ot_hours * hourly_equiv * D("1.5"))
        if p["commission"] and end.day <= 14:  # commission once a month, on the first pay date
            e["Commission"] = m(p["rate"] * D("6.5") * p["commission"] * D(str(rng.choice([0.6, 0.8, 1.0, 1.1, 1.3]))) / 12)
        if end == dt.date(y, 3, 14 if y == 2025 else 13) or end == dt.date(2026, 3, 14):
            pass
        if (y == 2025 and end == dt.date(2025, 3, 8)) or (y == 2026 and end == dt.date(2026, 3, 7)):
            if p["kind"] == "salary": e["Bonus"] = m(p["rate"] * D(str(rng.choice([0.03, 0.05, 0.08]))))
            else: e["Bonus"] = D(500)
        # U5: retro pay in the period after the April 2026 merit (increase backdated two weeks)
        if y == 2026 and end == dt.date(2026, 4, 18) and p["hire"] < MERIT[2026]:
            base_now = (r if p["kind"] == "hourly" else r / 2080)
            e["Retro Pay"] = m(D(80) * (base_now - base_now / (D("1.035") if p["kind"] == "hourly" else D("1.04"))))
        # final pay
        if p["term"] and start <= p["term"] <= end:
            e["PTO Pay"] += m(p["pto_payout"] * hourly_equiv)
        gross = sum(e.values(), D(0))
        k401 = m(gross * p["k401"])
        k401 = min(k401, max(D(0), D(24500 if y == 2026 else 23500) - Y.get("k", D(0))))
        Y["k"] = Y.get("k", D(0)) + k401
        med = p["med"] if gross > 0 else D(0)
        dental = D("14.00") if med else D(0)
        fica_wages = gross - med - dental
        # Social Security with the wage base (U1: not applied for the CEO in 2026)
        room = max(D(0), SS_BASE[y] - Y["ss"])
        ss_wages = fica_wages if (p["id"] == "PO-0101" and y == 2026) else min(fica_wages, room)
        Y["ss"] += fica_wages
        ss_ee = m(ss_wages * D("0.062")); ss_er = ss_ee
        add_med = max(D(0), (Y["medw"] + fica_wages) - D(200000)) - max(D(0), Y["medw"] - D(200000))
        Y["medw"] += fica_wages
        medi_ee = m(fica_wages * D("0.0145") + add_med * D("0.009")); medi_er = m(fica_wages * D("0.0145"))
        taxable = gross - k401 - med - dental
        fit = m(fed_tax(taxable * 26) / 26) if taxable > 0 else D(0)
        sit = m(max(D(0), taxable - D("106.73")) * D("0.0495"))
        child = D("185.00") if p["id"] in ("PO-0214", "PO-0311") else D(0)
        net = gross - fit - ss_ee - medi_ee - sit - k401 - med - dental - child
        futa = m(min(fica_wages, max(D(0), FUTA_BASE - Y["futa"])) * D("0.006")); Y["futa"] += fica_wages
        suta = m(min(fica_wages, max(D(0), SUTA_BASE - Y["suta"])) * D("0.030")); Y["suta"] += fica_wages
        match = m(min(p["k401"], D("0.04")) * gross) if p["k401"] else D(0)
        if p["id"] == "PO-0104" and dt.date(2026, 5, 1) <= end <= dt.date(2026, 7, 10): match = D(0)   # U3
        er_health = {D("96.00"): D("420.00"), D("146.00"): D("610.00"), D("188.00"): D("780.00"), D("212.00"): D("905.00")}.get(p["med"], D(0)) if gross > 0 else D(0)
        rows.append({
            "Employee ID": p["id"], "Employee Name": p["name"], "Department": p["department"] if "department" in p else p["dept"],
            "Job Title": p["title"], "FLSA Status": p["flsa"], "Work State": "IL",
            "Regular Hours": f"{reg_hours:.2f}", "Overtime Hours": f"{ot_hours:.2f}",
            **{k: f"{v:.2f}" for k, v in e.items()},
            "Gross Pay": f"{gross:.2f}",
            "Federal Income Tax": f"{fit:.2f}", "Employee Social Security": f"{ss_ee:.2f}", "Employee Medicare": f"{medi_ee:.2f}",
            "State Income Tax": f"{sit:.2f}", "401(k) Pre-Tax": f"{k401:.2f}", "Medical Pre-Tax": f"{med:.2f}",
            "Dental Pre-Tax": f"{dental:.2f}", "Child Support": f"{child:.2f}",
            "Net Pay": f"{net:.2f}",
            "Employer Social Security": f"{ss_er:.2f}", "Employer Medicare": f"{medi_er:.2f}", "Employer FUTA": f"{futa:.2f}",
            "Employer SUTA": f"{suta:.2f}", "401(k) Employer Match": f"{match:.2f}", "Employer Health Insurance": f"{er_health:.2f}",
            "Hire Date": p["hire"].isoformat(), "Termination Date": p["term"].isoformat() if p["term"] and p["term"] <= end and p["term"] >= start - dt.timedelta(days=28) else "",
        })
    if end in SKIP: continue
    rows.sort(key=lambda r: r["Employee ID"])
    fn = f"payroll_{start.isoformat()}_to_{end.isoformat()}.csv"
    with open(os.path.join(OUT, fn), "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys())); w.writeheader(); w.writerows(rows)
    summary.append(dict(file=fn, start=start.isoformat(), end=end.isoformat(), headcount=len(rows),
                        gross=str(sum(D(r["Gross Pay"]) for r in rows)), net=str(sum(D(r["Net Pay"]) for r in rows))))
json.dump(summary, open(os.path.join(OUT, "summary.json"), "w"), indent=1)
print(len(summary), "files;", summary[0], summary[-1])
