import { describe, it, expect } from "vitest";
import { parseBullets, ruleBasedInsights, type AnnualInsightPayload } from "./insights";
import { generateAnnualInsights } from "./insights";

/** Equivalent of probe AI1: the parser must not eat leading numbers. */
describe("parseBullets", () => {
  it("keeps a leading number that is part of the sentence", () => {
    const raw = [
      "Here are the key insights for the year:",
      "",
      "- 2026 payroll is forecast at USD 3.1M, up from 2.9M.",
      "- 12.5% of gross is variable pay.",
      "- Employer on-costs run at 9.8% of gross.",
    ].join("\n");

    const bullets = parseBullets(raw);

    expect(bullets).toHaveLength(3);
    // v1 produced "payroll is forecast..." and "% of gross is variable pay."
    expect(bullets[0]).toBe("2026 payroll is forecast at USD 3.1M, up from 2.9M.");
    expect(bullets[1]).toBe("12.5% of gross is variable pay.");
  });

  it("drops the model's preamble instead of promoting it to bullet one", () => {
    const raw = ["Here are the insights:", "- Payroll grew 4%."].join("\n");
    expect(parseBullets(raw)).toEqual(["Payroll grew 4%."]);
  });

  it("accepts -, * and bullet markers and ignores unmarked prose", () => {
    const raw = ["- one", "* two", "• three", "four is not a bullet"].join("\n");
    expect(parseBullets(raw)).toEqual(["one", "two", "three"]);
  });

  it("caps at five bullets", () => {
    const raw = [1, 2, 3, 4, 5, 6, 7].map((n) => `- bullet ${n}`).join("\n");
    expect(parseBullets(raw)).toHaveLength(5);
  });
});

function payload(overrides: Partial<AnnualInsightPayload> = {}): AnnualInsightPayload {
  return {
    year: 2026,
    periodType: "monthly",
    currency: "USD",
    coverage: { uploaded: 12, expected: 12, missingLabels: [] },
    totals: {
      grossToDate: 1000,
      netToDate: 800,
      employerCostToDate: 100,
      headcountLatest: 10,
      headcountAvgYtd: 10,
    },
    estimatedPeriods: [],
    forecast: {
      method: "run rate",
      fullYearNet: 800,
      fullYearGross: 1000,
      fullYearEmployerCost: 100,
    },
    statutory: {
      incomeTax: 100,
      socialSecurityEmployee: 50,
      employerOnCost: 100,
      statutoryEmployer: 60,
      taxesAndSocialSecurity: 210,
      benefitsAndRetirementEmployer: 40,
    },
    categories: [],
    departments: [],
    // 900 fixed + 100 variable, of which 100 is overtime.
    mix: {
      fixed: 900,
      variable: 100,
      overtime: 100,
      variableSharePct: 10,
      fixedSharePct: 90,
    },
    yoy: { changePctGross: null, changePctNet: null, likeForLikePeriods: null },
    budget: null,
    assumptions: [],
    oneOffsExcluded: { total: 0, byKey: [] },
    ...overrides,
  };
}

/**
 * `Intl` separates the currency code from the figure with U+00A0, exactly as
 * the app's own `formatMoney` does. The literals below are written with an
 * ordinary space, so the text is normalised rather than the formatter being
 * second-guessed.
 */
const plain = (text: string) => text.replace(/\u00a0/g, " ");

/** U+00A0, named rather than pasted invisibly into a literal. */
const nbsp = String.fromCharCode(0x00a0);

/** Equivalent of probe AI2: the fallback must not count overtime twice. */
describe("rule-based insights", () => {
  it("reports the variable share once, so fixed plus variable does not exceed 100%", async () => {
    const { bullets } = await generateAnnualInsights(payload());
    const variableLine = bullets.find((b) => b.includes("variable pay"));

    expect(variableLine).toBeDefined();
    // mix.variable already includes overtime. v1 added mix.overtime again and
    // printed 20.0% here, making fixed + variable come to 110%.
    expect(variableLine).toContain("10.0%");
    expect(variableLine).toContain("90.0%");
  });

  /**
   * Review PR 8.6: a complete year was described as a forecast.
   *
   * The first bullet read "2025 salaries are forecast at $2,368,178" for a US
   * year with every register uploaded — which invites a reader to discount a
   * figure that is simply what was paid.
   */
  it("calls a complete year actuals, not a forecast", () => {
    const bullets = ruleBasedInsights(payload());

    expect(plain(bullets[0]!)).toContain("All 12 periods of 2026 are uploaded");
    expect(plain(bullets[0]!)).toContain("actuals and nothing is forecast");
    expect(plain(bullets.join(" "))).not.toContain("is forecast at");
  });

  /** And a part year says what is projected, and on what method. */
  it("names the method when something is still to come", () => {
    const bullets = ruleBasedInsights(
      payload({ coverage: { uploaded: 9, expected: 12, missingLabels: [] } }),
    );

    expect(plain(bullets[0]!)).toContain("9 of 12 periods of 2026 are uploaded");
    expect(plain(bullets[0]!)).toContain("run rate");
  });

  /**
   * The amounts printed through `style: "currency"` with no decimals, so a US
   * year read "$2,368,178" and an Australian one "A$…", in a product whose
   * every other figure is `USD 2,428,496.00`.
   */
  it("prints money in the house style, with no symbol", () => {
    const raw = ruleBasedInsights(payload()).join(" ");

    // The real shape: the code, a non-breaking space, grouped, to two decimals.
    expect(raw).toContain(`USD${nbsp}1,000.00`);
    expect(raw).not.toMatch(/[$£€]/);
    // And never the old no-decimals style.
    expect(plain(raw)).not.toContain("USD 1,000 ");

    // And a caller with its own formatter is the one used.
    const injected = ruleBasedInsights(payload(), {
      formatMoney: (amount, currency) => `${currency}/${amount.toFixed(1)}`,
    });
    expect(injected.join(" ")).toContain("USD/1000.0");
  });

  /**
   * Review PR 8.2 split the employer costs and this list did not follow: it
   * added every employer cost into a "statutory burden", so a 401(k) match
   * and a health premium were counted as tax.
   */
  it("keeps benefits out of taxes and social security", () => {
    const text = plain(ruleBasedInsights(payload()).join(" "));

    expect(text).toContain("Taxes and social security come to USD 210.00");
    expect(text).toContain("USD 60.00 compelled employer contributions");
    expect(text).toContain("Benefits and retirement the employer chose are a further USD 40.00");
    // The old sum: 100 + 50 + 100 of every employer cost.
    expect(text).not.toContain("USD 250.00");
  });

  /**
   * An estimated period is a past period the engine filled in, and its amount
   * is inside every total in the payload. The old bullet said the opposite:
   * "forecasts extend them rather than estimate missing actuals".
   */
  it("says an estimated period is estimated, and names the date and amount", () => {
    const bullets = ruleBasedInsights(
      payload({
        coverage: { uploaded: 11, expected: 12, missingLabels: [] },
        estimatedPeriods: [
          { label: "BW17", end: "2026-08-22", gross: 125_138.76, employerCost: 28_338.79 },
        ],
      }),
    );
    const line = plain(bullets.find((b) => b.includes("estimated"))!);

    expect(line).toBeDefined();
    expect(line).toContain("22 Aug 2026");
    expect(line).toContain("USD 125,138.76");
    expect(plain(bullets.join(" "))).not.toContain("rather than estimate missing actuals");
  });

  /** A gap left unestimated is the other case, and must not claim an amount. */
  it("says a gap left unestimated is left out", () => {
    const bullets = ruleBasedInsights(
      payload({
        coverage: { uploaded: 11, expected: 12, missingLabels: ["Jun 2026"] },
      }),
    );
    const line = bullets.find((b) => b.includes("Jun 2026"))!;

    expect(line).toContain("left out of the figures rather than estimated");
  });

  /** The budget reached neither the workbook nor this text (review PR 8.3). */
  it("says whether the year is over budget, to date and in full", () => {
    const bullets = ruleBasedInsights(
      payload({
        budget: {
          amount: 1_200,
          basis: "gross",
          toDate: 1_100,
          elapsedActual: 1_000,
          varianceToDate: -100,
          varianceToDatePct: -9.1,
          varianceFullYear: -200,
          varianceFullYearPct: -16.7,
        },
      }),
    );
    const line = plain(bullets.find((b) => b.includes("budget of"))!);

    expect(line).toContain("USD 1,200.00");
    expect(line).toContain("allows USD 1,100.00 to this point");
    expect(line).toContain("-9.1%");
    expect(line).toContain("-16.7%");
  });

  /**
   * PR 8.1 started scheduling an intermittent commission into the periods it
   * falls due in rather than levelling it, and nothing said so. The engine's
   * own assumptions are passed through verbatim so the text cannot describe a
   * forecast it did not produce.
   */
  it("passes the forecast assumptions through word for word", () => {
    const assumption =
      "Sales Commission is paid about every 2 periods rather than every period, so 1 payment is projected into the periods it falls due in rather than spread across all of them.";
    const bullets = ruleBasedInsights(
      payload({
        coverage: { uploaded: 9, expected: 12, missingLabels: [] },
        assumptions: [assumption],
      }),
    );

    expect(bullets.some((b) => b.includes(assumption))).toBe(true);
  });

  it("falls back to rule-based text when no API key is configured, and says so", async () => {
    const result = await generateAnnualInsights(payload());
    expect(result.bullets.length).toBeGreaterThanOrEqual(3);
    expect(result.bullets[0]).toContain("2026");
    // The caller must be able to tell this apart from a model answer, so it is
    // never cached or labelled as one (step 23).
    expect(result.source).toBe("rules");
    expect(result.error).toBeTruthy();
  });
});
