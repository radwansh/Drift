import type {
  ComparisonOutput,
  AggregatedSummary,
  ExposureSummary,
  FlagExposure,
  PeriodTotal,
} from "./types";
import { collectAnomalies } from "./anomaly-detector";
import { DEFAULT_MINOR_UNITS, roundToMinorUnits, smallestUnit } from "./money";
import { classifyComponent } from "./annual/classify";
import { median } from "./annual/math";
import { EMPLOYER_COST_CATEGORIES, isQuantityCategory, type Category } from "./annual/types";
import { bridgeComparison } from "./driver-bridge";

/** Rounds to the currency's minor units; see ./money. */
type Round = (value: number) => number;

/**
 * Builds a period total from two sums.
 *
 * The percentage is null rather than 0 when the previous period is empty: a
 * movement from nothing is not a 0% change, and rendering it as one has it read
 * as "no change".
 */
function periodTotal(previous: number, current: number, round: Round): PeriodTotal {
  const absolute = current - previous;
  return {
    previous: round(previous),
    current: round(current),
    absolute: round(absolute),
    percentage: previous !== 0 ? round((absolute / previous) * 100) : null,
  };
}

/**
 * Per-employee net, or null when it is absent.
 *
 * Everything below reads gross and net off the employee rows rather than
 * summing `currentComponents` / `previousComponents`. That sum was the bug:
 * components are every mapped column that is not id, name, department, gross or
 * net, so with positive deduction columns their total comes to gross plus
 * deductions — neither of the two numbers anyone wanted, under labels saying it
 * was one of them.
 */
export function aggregateResults(
  results: ComparisonOutput[],
  decimals: number = DEFAULT_MINOR_UNITS,
  /**
   * The company's saved answer for what a component is, else the built-in
   * vocabulary. Used to keep quantities out of the money breakdown.
   */
  categoryOf: (componentKey: string) => Category = classifyComponent,
): AggregatedSummary {
  // One rounder for the whole aggregation, built from the company's currency.
  const round: Round = (value) => roundToMinorUnits(value, decimals);

  const total = results.length;
  let increased = 0;
  let decreased = 0;
  let unchanged = 0;

  let grossPrevious = 0;
  let grossCurrent = 0;
  let netPrevious = 0;
  let netCurrent = 0;
  let grossMissing = 0;
  let netMissing = 0;
  /**
   * Whether this register holds any money at all outside gross and net.
   *
   * Only ever compared against zero — see `grossNetUnmapped` below — so the
   * magnitudes are summed as absolutes and never reported.
   */
  let componentMoney = 0;

  for (const r of results) {
    if (r.status === "increased") increased++;
    else if (r.status === "decreased") decreased++;
    else if (r.status === "unchanged") unchanged++;

    // A departed employee has no current figures and a new one no previous, so
    // a null on that side is expected rather than missing. Anywhere else a null
    // is a data gap: it is counted, never silently added as zero.
    if (r.status !== "departed") {
      if (r.currentGross === null) grossMissing++;
      else grossCurrent += r.currentGross;
      if (r.currentNet === null) netMissing++;
      else netCurrent += r.currentNet;
    }

    if (r.status !== "new") {
      if (r.previousGross === null) grossMissing++;
      else grossPrevious += r.previousGross;
      if (r.previousNet === null) netMissing++;
      else netPrevious += r.previousNet;
    }

    // Stops at the first non-zero: this only ever answers "is there any", and
    // a register of 1,500 people has no reason to be summed for a boolean.
    if (componentMoney === 0) {
      for (const d of r.componentDeltas) {
        componentMoney += Math.abs(d.currentValue ?? 0) + Math.abs(d.previousValue ?? 0);
        if (componentMoney > 0) break;
      }
    }
  }

  const totalNet = periodTotal(netPrevious, netCurrent, round);
  const totalGross = periodTotal(grossPrevious, grossCurrent, round);

  /**
   * **The register has pay in it, and no gross or net.**
   *
   * The last line of defence against the Tidewell failure, and the reason it
   * is an assertion about the data rather than one more validation rule: by
   * the time a comparison is being aggregated the upload is long past, and
   * every gate it should have tripped is behind it.
   *
   * What happened without it. A register whose totals are named
   * `Gross Earnings` and `Net Pay` had neither recognised, so every row
   * imported with gross 0 and net 0 while its components came through intact.
   * Nothing was empty and nothing errored. The status classifier reads net, so
   * all 1,030 matched people were "unchanged", "employees affected" was 0, and
   * largest increase and decrease were both "None" — and the pay-run-cost card
   * showed the employer superannuation on its own, 1,124,666.80, under the
   * label "gross plus employer costs", against a real gross of 11,312,550.04.
   *
   * That is the shape worth catching: not a zero a reader would distrust, but
   * a plausible figure that is not what its label says. Both sides are tested,
   * because one period legitimately having no pay is a shutdown month, not a
   * mapping fault.
   */
  const grossNetUnmapped =
    grossCurrent === 0 &&
    grossPrevious === 0 &&
    netCurrent === 0 &&
    netPrevious === 0 &&
    componentMoney > 0;

  /**
   * **What the pay run costs the employer** (review PR 9.2).
   *
   * Gross plus every employer cost. The summary carried net and gross
   * alone, and the headline KPI was net, so on the one screen built to
   * approve a pay run the employer's own cost was nowhere: AU February to
   * March 2027 reported a net rise of 64,436.21 against a cost rise of
   * 106,347.21 — a 72,000.00 bonus's tax and super, which net cannot show.
   */
  const employerPrevious = sumEmployerCosts(results, "previous", categoryOf);
  const employerCurrent = sumEmployerCosts(results, "current", categoryOf);
  const totalEmployerCosts = periodTotal(employerPrevious, employerCurrent, round);
  const totalEmploymentCost = periodTotal(
    grossPrevious + employerPrevious,
    grossCurrent + employerCurrent,
    round,
  );

  const newEmployees = results.filter((r) => r.status === "new").length;
  const departedEmployees = results.filter((r) => r.status === "departed").length;

  /**
   * **Joined and left by date** (PR 6.4), which is what the cards lead with.
   *
   * Null rather than 0 when no row on either side carries the date: a company
   * that mapped no date columns cannot be told it had no leavers. With dates
   * present these count the people whose hire or termination date falls inside
   * the current period — so a final pay is counted in the month it was paid,
   * where "departed" could only ever notice the month *after*.
   */
  const anyHireDate = results.some((r) => r.hireDate !== null);
  const anyTerminationDate = results.some((r) => r.terminationDate !== null);
  const joinedByDate = anyHireDate ? results.filter((r) => r.joinedInPeriod).length : null;
  const leftByDate = anyTerminationDate ? results.filter((r) => r.leftInPeriod).length : null;

  const lifeEvents = {
    leaving: results.filter((r) => r.lifeEvent === "leaving").length,
    firstFullPeriod: results.filter((r) => r.lifeEvent === "first_full_period").length,
    idReused: results.filter((r) => r.lifeEvent === "id_reused").length,
  };

  const resultsWithDelta = results.filter(
    (r) => r.netDelta !== null && r.status !== "new" && r.status !== "departed",
  );

  const netDeltas = resultsWithDelta.map((r) => r.netDelta as number);
  const totalDeltaSum = netDeltas.reduce((s, v) => s + v, 0);

  /**
   * **The two halves of the movement** (review PR 9.2), over the same
   * continuing employees. Their sum is `totalNet.absolute`, which is why
   * one figure hides both: AU December to January is 999.44 up across 24
   * people and 2,205.65 down across 6, and nets to a quiet −1,206.21.
   */
  let increasesTotal = 0;
  let decreasesTotal = 0;
  for (const delta of netDeltas) {
    if (delta > 0) increasesTotal += delta;
    else if (delta < 0) decreasesTotal += delta;
  }

  // Percentage movement per employee, against that employee's own previous net.
  const pctDeltas = resultsWithDelta
    .map((r) => pctOfPreviousNet(r))
    .filter((p): p is number => p !== null);

  const avgPct =
    pctDeltas.length > 0 ? pctDeltas.reduce((s, v) => s + v, 0) / pctDeltas.length : null;

  const largestIncrease =
    resultsWithDelta
      .filter((r) => (r.netDelta ?? 0) > 0)
      .sort((a, b) => (b.netDelta ?? 0) - (a.netDelta ?? 0))[0] ?? null;

  const largestDecrease =
    resultsWithDelta
      .filter((r) => (r.netDelta ?? 0) < 0)
      .sort((a, b) => (a.netDelta ?? 0) - (b.netDelta ?? 0))[0] ?? null;

  const distribution = computeDistribution(results);
  const { componentBreakdown, quantityBreakdown } = computeComponentBreakdown(
    results,
    round,
    categoryOf,
    decimals,
  );
  const departmentBreakdown = computeDepartmentBreakdown(results, round);
  const topMovers = computeTopMovers(results, round);
  const anomalies = collectAnomalies(results);
  const exposure = summariseExposure(anomalies, round);
  const companyNotes = computeCompanyNotes(results, round, smallestUnit(decimals));

  const avgAbsolute = netDeltas.length > 0 ? totalDeltaSum / netDeltas.length : 0;

  return {
    // The headline is net, and it is the same movement as totalNet.
    totalPayrollVariance: {
      absolute: totalNet.absolute,
      percentage: totalNet.percentage,
    },
    totalNet,
    totalGross,
    grossNetUnmapped,
    totalEmployerCosts,
    totalEmploymentCost,
    increasesTotal: round(increasesTotal),
    decreasesTotal: round(decreasesTotal),
    /**
     * Review PR 9.1. Computed here rather than in the router so every consumer
     * of a summary has it — the Dashboard, the workbook and the narrative read
     * one decomposition of one movement, and its endpoints are
     * `totalEmploymentCost` by construction rather than by a second reading of
     * the registers.
     */
    drivers: bridgeComparison(results, { basis: "tec", categoryOf, decimals }),
    exposure,
    incompleteTotals: { grossMissing, netMissing },
    employeesAffected: { total, increased, decreased, unchanged },
    newEmployees,
    departedEmployees,
    joinedByDate,
    leftByDate,
    lifeEvents,
    largestIncrease: largestIncrease
      ? {
          employeeName: largestIncrease.employeeName,
          department: largestIncrease.department,
          amount: largestIncrease.netDelta!,
        }
      : null,
    largestDecrease: largestDecrease
      ? {
          employeeName: largestDecrease.employeeName,
          department: largestDecrease.department,
          amount: largestDecrease.netDelta!,
        }
      : null,
    averageChange: {
      absolute: round(avgAbsolute),
      percentage: avgPct !== null ? round(avgPct) : null,
    },
    distribution,
    componentBreakdown,
    quantityBreakdown,
    departmentBreakdown,
    topMovers,
    anomalies,
    companyNotes,
  };
}

/**
 * An employee's net movement as a percentage of their own previous net.
 *
 * Null when there is no previous net to divide by, so the caller decides what
 * an unmeasurable movement means rather than inheriting a 0.
 */
function pctOfPreviousNet(r: ComparisonOutput): number | null {
  if (r.netDelta === null || r.previousNet === null || r.previousNet === 0) return null;
  return (r.netDelta / r.previousNet) * 100;
}

/**
 * **The bands say what they hold** (review PR 7.4).
 *
 * They were "1-10%" and ">10%", and the first one started at 0.01% — so a
 * movement of 0.4% sat in a bucket labelled "1-10%". "Up to 10%" is what that
 * bucket actually contains, and it needs no footnote.
 *
 * The strings are stored inside `comparison_runs.result_summary`, so a summary
 * written before this change still carries the old five. Nothing keys on them —
 * the chart reads `label` and `count` off the array and draws whatever is
 * there — which is what makes renaming them safe and is why the type stays
 * `string` on `AggregatedSummary` rather than being narrowed to this union.
 */
type DistributionLabel =
  | "decreased more than 10%"
  | "decreased up to 10%"
  | "unchanged"
  | "increased up to 10%"
  | "increased more than 10%";

/**
 * **The distribution and the status counts are one answer** (review PR 7.4).
 *
 * They disagreed, and the cause was a second definition of "unchanged" three
 * lines below the first: the function checked `r.status === "unchanged"` and then
 * *also* swept anyone within ±0.01% of last period's net into the same bucket.
 * The classifier had already called those people increased or decreased, so the
 * US 22 Mar → 5 Apr 2025 comparison drew 1 in "unchanged" while
 * `employeesAffected.unchanged` said 0 — two figures from one summary, on one
 * screen, disagreeing about the same person.
 *
 * **`status` decides the bucket's sign, and the percentage only decides its
 * band.** That is the whole fix: there is one rule for "did this change", it
 * lives in the classifier, and this function no longer has an opinion.
 *
 * A movement with **no percentage** — a previous net of zero, so any rise is
 * unbounded — lands in "more than 10%", not in "unchanged". It used to go to
 * "unchanged" to keep the buckets summing to the population; they still sum,
 * because a status of increased or decreased now always lands in an increased or
 * decreased band. Calling an unbounded rise "unchanged" was the cost of that,
 * and it was the wrong one.
 */
function computeDistribution(results: ComparisonOutput[]) {
  const buckets: Record<DistributionLabel, number> = {
    "decreased more than 10%": 0,
    "decreased up to 10%": 0,
    unchanged: 0,
    "increased up to 10%": 0,
    "increased more than 10%": 0,
  };

  for (const r of results) {
    // Somebody present in only one of the two registers has no movement to
    // band. They are counted by `employeesAffected.total`, not here.
    if (r.status === "new" || r.status === "departed") continue;

    if (r.status === "unchanged") {
      buckets["unchanged"]++;
      continue;
    }

    const pct = pctOfPreviousNet(r);
    // `null` is a previous net of zero: unbounded, so the outer band.
    const big = pct === null || Math.abs(pct) > 10;

    if (r.status === "increased") {
      buckets[big ? "increased more than 10%" : "increased up to 10%"]++;
    } else {
      buckets[big ? "decreased more than 10%" : "decreased up to 10%"]++;
    }
  }

  return Object.entries(buckets).map(([label, count]) => ({ label, count }));
}

/**
 * The money breakdown, and **only** money.
 *
 * It summed every component, so a register's hours columns were added to a
 * chart of currency — "Ordinary Hours" led the Australian one, and the US
 * year put "Regular Hours" and "Overtime Hours" in beside the pay. Hours are
 * not dropped on the floor: they go to `quantityBreakdown`, which a caller
 * formats with a non-money formatter (`formatRatio`, never `formatMoney`).
 *
 * `employeeCount` counted anybody whose delta was not null — **a change of
 * zero included** — so every component reported the whole compared
 * population: "Bonus, 43 employees" in a period where nobody's bonus moved.
 * It now counts a movement of at least the currency's smallest unit, the
 * same threshold the anomaly detector uses.
 */
function computeComponentBreakdown(
  results: ComparisonOutput[],
  round: Round,
  categoryOf: (componentKey: string) => Category,
  decimals: number,
) {
  /** A movement smaller than this is rounding, not a change. */
  const quantum = smallestUnit(decimals);

  /** Neither money nor a figure this chart can add up. */
  const isQuantity = (category: Category): boolean =>
    isQuantityCategory(category);
  const isIgnored = (category: Category): boolean => category === "ignore";

  type Tally = { totalChange: number; employeeCount: number; category: Category };
  const money: Record<string, Tally> = {};
  const quantities: Record<string, Tally> = {};

  for (const r of results) {
    if (!r.componentDeltas) continue;

    for (const delta of r.componentDeltas) {
      const component = delta.component;
      const category = categoryOf(component);
      if (isIgnored(category)) continue;

      const into = isQuantity(category) ? quantities : money;
      const tally = (into[component] ??= { totalChange: 0, employeeCount: 0, category });

      tally.totalChange += delta.absoluteDiff ?? 0;
      // A change of zero is not an affected employee.
      if (delta.absoluteDiff !== null && Math.abs(delta.absoluteDiff) >= quantum) {
        tally.employeeCount++;
      }
    }
  }

  const toList = (map: Record<string, Tally>) =>
    Object.entries(map)
      .map(([component, data]) => ({
        component,
        totalChange: round(data.totalChange),
        employeeCount: data.employeeCount,
        /** So a chart can group earnings, deductions and employer costs. */
        category: data.category,
      }))
      .sort((a, b) => Math.abs(b.totalChange) - Math.abs(a.totalChange));

  return { componentBreakdown: toList(money), quantityBreakdown: toList(quantities) };
}

/**
 * Department totals are **gross** — what the department costs in pay, which is
 * what anyone comparing departments means. They were the component sum, so a
 * department's "total" carried its deductions as well as its pay.
 */
function computeDepartmentBreakdown(results: ComparisonOutput[], round: Round) {
  const deptMap: Record<
    string,
    {
      headcountCurrent: Set<string>;
      headcountPrevious: Set<string>;
      totalCurrent: number;
      totalPrevious: number;
    }
  > = {};

  for (const r of results) {
    const dept = r.department ?? "Unassigned";

    if (!deptMap[dept]) {
      deptMap[dept] = {
        headcountCurrent: new Set(),
        headcountPrevious: new Set(),
        totalCurrent: 0,
        totalPrevious: 0,
      };
    }

    if (r.status !== "departed") {
      deptMap[dept].headcountCurrent.add(r.employeeExternalId);
      deptMap[dept].totalCurrent += r.currentGross ?? 0;
    }

    if (r.status !== "new") {
      deptMap[dept].headcountPrevious.add(r.employeeExternalId);
      deptMap[dept].totalPrevious += r.previousGross ?? 0;
    }
  }

  return Object.entries(deptMap)
    .map(([department, data]) => {
      const absoluteChange = data.totalCurrent - data.totalPrevious;
      const percentageChange =
        data.totalPrevious !== 0 ? round((absoluteChange / data.totalPrevious) * 100) : null;
      return {
        department,
        headcountCurrent: data.headcountCurrent.size,
        headcountPrevious: data.headcountPrevious.size,
        totalCurrent: round(data.totalCurrent),
        totalPrevious: round(data.totalPrevious),
        absoluteChange: round(absoluteChange),
        percentageChange,
      };
    })
    .sort((a, b) => Math.abs(b.absoluteChange) - Math.abs(a.absoluteChange));
}

/**
 * Top movers by net movement.
 *
 * The three money cells in a row now tie by construction: `previousNet` and
 * `currentNet` are the employee's own net, and `changeAmount` is their
 * difference. They did not tie before — the two flanking columns were the
 * component sum while the middle one was the real net delta, under headers
 * reading "Previous Net" and "Current Net".
 */
function computeTopMovers(results: ComparisonOutput[], round: Round) {
  return results
    .filter((r) => r.netDelta !== null && r.status !== "new" && r.status !== "departed")
    .map((r) => {
      const pct = pctOfPreviousNet(r);
      return {
        employeeName: r.employeeName,
        department: r.department,
        previousNet: round(r.previousNet ?? 0),
        currentNet: round(r.currentNet ?? 0),
        changeAmount: round(r.netDelta!),
        changePercentage: pct !== null ? round(pct) : null,
      };
    })
    .sort((a, b) => Math.abs(b.changeAmount) - Math.abs(a.changeAmount))
    .slice(0, 10);
}

/**
 * **One note for a thing that happened to everybody.**
 *
 * An annual bonus, a pay rise, an enterprise-agreement increase: when the
 * same component moves the same way for more than half the people compared,
 * that is one event, not forty-four findings. The US year paid a bonus to 43
 * of 43 in March 2025 and 44 of 44 in March 2026, and each produced a
 * warning per person — a list nobody reads to the end.
 *
 * Only the **majority** case. A component that moved for a third of the
 * company is not a company-wide event, and rolling it up would hide the
 * third it did happen to.
 */
export function computeCompanyNotes(results: ComparisonOutput[], round: Round, quantum: number) {
  /** Only employees present on both sides can have moved. */
  const compared = results.filter((r) => r.previousNet !== null && r.currentNet !== null);
  if (compared.length === 0) return [];

  /**
   * `moves` holds every mover's movement as a magnitude, so the note can
   * carry a median the comparator measures an individual against. Collected
   * here because this loop already visits every delta once; a second pass in
   * the comparator would walk the whole register again to learn the same
   * thing.
   */
  type Tally = { up: number; down: number; total: number; moves: number[] };
  const byComponent = new Map<string, Tally>();

  for (const r of compared) {
    for (const d of r.componentDeltas) {
      if (d.absoluteDiff === null || Math.abs(d.absoluteDiff) < quantum) continue;
      const tally = byComponent.get(d.component) ?? { up: 0, down: 0, total: 0, moves: [] };
      if (d.absoluteDiff > 0) tally.up += 1;
      else tally.down += 1;
      tally.total += d.absoluteDiff;
      tally.moves.push(Math.abs(d.absoluteDiff));
      byComponent.set(d.component, tally);
    }
  }

  const majority = compared.length / 2;
  const notes: AggregatedSummary["companyNotes"] = [];

  for (const [component, tally] of byComponent) {
    const movedUp = tally.up > majority;
    const movedDown = tally.down > majority;
    if (!movedUp && !movedDown) continue;

    notes.push({
      component,
      direction: movedUp ? "up" : "down",
      employeeCount: movedUp ? tally.up : tally.down,
      comparedCount: compared.length,
      totalChange: round(tally.total),
      medianAbsMove: round(median(tally.moves)),
    });
  }

  return notes.sort((a, b) => Math.abs(b.totalChange) - Math.abs(a.totalChange));
}

/**
 * **Every employer cost on one side of the comparison** (review PR 9.2).
 *
 * Per key over the whole register, then `Math.abs` on that total — not
 * `Math.abs` per employee. It is what `buildCategoryTotals` does for the
 * annual engine, so the comparison's pay-run cost and the annual view's
 * employer-cost line cannot disagree about the same period. Per employee it
 * would turn one negative correction row into a positive cost and read above
 * the register.
 *
 * The side is whole: the current side is every row of the current register,
 * a joiner's included, and the previous side every row of the previous one, a
 * leaver's included — the same rule gross and net are summed by, and the only
 * one under which the endpoints equal the registers' own totals.
 */
function sumEmployerCosts(
  results: ComparisonOutput[],
  side: "current" | "previous",
  categoryOf: (componentKey: string) => Category,
): number {
  const byKey = new Map<string, number>();
  const absent = side === "current" ? "departed" : "new";
  for (const r of results) {
    if (r.status === absent) continue;
    const components = side === "current" ? r.currentComponents : r.previousComponents;
    for (const [key, value] of Object.entries(components)) {
      if (value === null || value === undefined) continue;
      if (!EMPLOYER_COST_CATEGORIES.includes(categoryOf(key))) continue;
      byKey.set(key, (byKey.get(key) ?? 0) + value);
    }
  }
  let total = 0;
  for (const value of byKey.values()) total += Math.abs(value);
  return total;
}

/**
 * **The open exposure, summed once** (review PR 9.3).
 *
 * `info` flags are excluded: an explained movement is not money to check, and
 * including them would put every life-event note and variable-pay note in the
 * approval total. A flag with no amount is **counted**, never valued at zero —
 * see `FlagExposure` for why that distinction is load-bearing.
 *
 * Rounded per type and then summed, so the lines a reader adds are the lines
 * that make the total.
 */
function summariseExposure(
  anomalies: readonly {
    type: string;
    severity: "info" | "warning" | "critical";
    exposure: FlagExposure | null;
  }[],
  round: Round,
): ExposureSummary {
  const byType = new Map<string, { amount: number; count: number }>();
  let counted = 0;
  let uncounted = 0;

  for (const flag of anomalies) {
    if (flag.severity === "info") continue;
    /**
     * No amount, or an amount that measures a movement rather than a claim
     * (`FlagExposure.counted`) — the second is the one that matters here. A
     * base-rate change carries the size of a step, which belongs on the
     * finding and not in a total: a rate keyed wrong for two months and then
     * corrected appears as a step up, a flat month and a step down, and the
     * real overpayment is none of them. Both land in `uncounted`, which is a
     * count and never a zero. See `FlagExposure.counted`.
     */
    if (flag.exposure === null || !flag.exposure.counted) {
      uncounted += 1;
      continue;
    }
    counted += 1;
    const entry = byType.get(flag.type) ?? { amount: 0, count: 0 };
    entry.amount += Math.abs(flag.exposure.amount);
    entry.count += 1;
    byType.set(flag.type, entry);
  }

  const lines = [...byType.entries()]
    .map(([type, entry]) => ({ type, amount: round(entry.amount), count: entry.count }))
    .sort((a, b) => b.amount - a.amount || a.type.localeCompare(b.type));

  return {
    total: round(lines.reduce((sum, line) => sum + line.amount, 0)),
    byType: lines,
    counted,
    uncounted,
  };
}
