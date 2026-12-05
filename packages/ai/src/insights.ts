import { callClaude, isAiAvailable } from "./client";
import { ANNUAL_INSIGHTS_SYSTEM_PROMPT } from "./insights/prompts";

export interface AnnualInsightPayload {
  year: number;
  periodType: string;
  currency: string;
  companyName?: string;
  coverage: {
    uploaded: number;
    expected: number;
    missingLabels: string[];
  };
  /**
   * Past periods nobody uploaded, which the engine **estimated** and included
   * in every figure here (review PR 8.6).
   *
   * The rules used to say "forecasts extend them rather than estimate missing
   * actuals", which is the opposite of what the engine does: `estimateMissing`
   * defaults on, so the 9–22 Aug 2026 register of the US year is projected at
   * 125,138.76 and that amount is inside `totals.grossToDate`. A sentence that
   * denies it makes the year-to-date figure unaccountable.
   */
  estimatedPeriods: Array<{ label: string; end: string; gross: number; employerCost: number }>;
  totals: {
    grossToDate: number;
    netToDate: number;
    employerCostToDate: number;
    headcountLatest: number;
    headcountAvgYtd: number;
  };
  forecast: {
    method: string;
    fullYearNet: number;
    fullYearGross: number;
    fullYearEmployerCost: number;
  };
  /**
   * Review PR 8.2 split the employer costs, and this list did not follow.
   *
   * `employerOnCost` is **every** employer cost, so the old bullet added a
   * 401(k) match and a health premium into a "statutory burden" — the same
   * defect that made the KPI card and the Statutory panel disagree by the
   * whole benefits bill. The four figures below are the engine's own, and the
   * bullet uses `taxesAndSocialSecurity`.
   */
  statutory: {
    incomeTax: number;
    socialSecurityEmployee: number;
    /** Every employer cost. Not a tax. */
    employerOnCost: number;
    /** Employer social security plus employer payroll taxes: what is compelled. */
    statutoryEmployer: number;
    /** Income tax + employee social security + statutory employer. */
    taxesAndSocialSecurity: number;
    /** The match and the premium: chosen, not compelled. */
    benefitsAndRetirementEmployer: number;
  };
  categories: Array<{ category: string; total: number }>;
  departments: Array<{ department: string; total: number }>;
  mix: {
    fixed: number;
    variable: number;
    overtime: number;
    /**
     * The two shares of gross, as percentages (review PR 8.6).
     *
     * Carried rather than divided here, so that **every number in a bullet
     * is a figure from this payload** — the property
     * `review-au-us.test.ts` asserts. A sentence that does its own
     * arithmetic is a sentence nobody can check, which is how a
     * "statutory burden" that existed in no field came to include the
     * health premium.
     */
    variableSharePct: number | null;
    fixedSharePct: number | null;
  };
  yoy: {
    changePctGross: number | null;
    changePctNet: number | null;
    likeForLikePeriods: number | null;
  };
  /**
   * The budget's to-date and full-year positions (review PR 8.3). `null` when
   * the company has set none. It was in neither the workbook nor the insights,
   * so a board pack built from either could not say whether the year is on
   * plan.
   */
  budget: {
    amount: number;
    basis: string;
    toDate: number;
    elapsedActual: number;
    varianceToDate: number;
    varianceToDatePct: number | null;
    varianceFullYear: number;
    varianceFullYearPct: number | null;
  } | null;
  /**
   * The engine's own forecast assumptions, verbatim — the held headcount, the
   * one-off exclusions and (since PR 8.1, declared since PR 8.6) the
   * intermittent lines that are scheduled rather than levelled.
   *
   * Passed through rather than restated, so the written read cannot describe a
   * forecast the engine did not produce.
   */
  assumptions: string[];
  /** One-offs held out of the forecast, by register column. */
  oneOffsExcluded: { total: number; byKey: Array<{ key: string; amount: number }> };
}

/**
 * The house money style — `USD 1,234.56`, never `$1,234.56` (review PR 8.6).
 *
 * The rules printed `$2,368,178` and `A$…` through `style: "currency"` with no
 * decimals, in a product whose every other figure is `USD 2,428,496.00`. The
 * app passes its own `formatMoney` (one implementation, in `lib/utils.ts`), and
 * this is the same shape for a caller that has none.
 */
const FALLBACK_MONEY_CACHE = new Map<string, Intl.NumberFormat>();

function fallbackMoney(amount: number, currency: string): string {
  let fmt = FALLBACK_MONEY_CACHE.get(currency);
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        currencyDisplay: "code",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    } catch {
      fmt = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    FALLBACK_MONEY_CACHE.set(currency, fmt);
  }
  const formatted = fmt.format(amount);
  return formatted.includes(currency) ? formatted : `${currency} ${formatted}`;
}

export interface InsightTextOptions {
  /**
   * How to render a money amount. `apps/web` passes `formatMoney`, so the
   * bullets read in exactly the style as the cards beside them and there is one
   * implementation on the path that matters.
   */
  formatMoney?: (amount: number, currency: string) => string;
}

/**
 * A period's end date, as the product writes dates: "22 Aug 2026".
 *
 * UTC explicitly — the slot's end is a plain ISO day, and formatting it in a
 * local zone west of Greenwich would print the day before.
 */
function dateText(iso: string): string {
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(parsed);
}

function pctText(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "n/a";
  return `${ratio.toFixed(1)}%`;
}

/** A signed percentage, for a variance where the direction is the point. */
function signedPct(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "n/a";
  return `${ratio > 0 ? "+" : ""}${ratio.toFixed(1)}%`;
}

function listText(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The written read, from the figures alone (review PR 8.6).
 *
 * **It had no way of reaching a reader.** `annual.getInsights` served the cache
 * and nothing else, and only `generateInsights` could fill the cache — an
 * editor-gated mutation behind a button disabled by `isAiAvailable`. So a
 * company with no Anthropic key saw "Insights need an Anthropic API key"
 * forever, while this function sat here needing nothing. It is now what
 * `getInsights` returns when there is no model text to serve.
 *
 * **And three of its sentences were false.** A complete year was described as
 * "forecast at", an estimated period was described as not estimated, and every
 * amount was printed with a currency symbol and no decimals. Each is fixed
 * below, beside the figure that proves it.
 *
 * Every number in a bullet comes from `payload`, which is the property
 * `review-au-us.test.ts` asserts: the text may select and order facts, never
 * compute new ones.
 */
export function ruleBasedInsights(
  payload: AnnualInsightPayload,
  options: InsightTextOptions = {},
): string[] {
  const { year, currency, coverage, totals, forecast, statutory, budget } = payload;
  const money = (amount: number) => (options.formatMoney ?? fallbackMoney)(amount, currency);
  const bullets: string[] = [];
  const complete = coverage.uploaded >= coverage.expected && coverage.expected > 0;

  /**
   * **A complete year is not a forecast.** This said "2025 salaries are
   * forecast at $2,368,178" for a US year with all 26 registers uploaded,
   * which invites a reader to discount a figure that is simply what was paid.
   */
  if (complete) {
    bullets.push(
      `All ${coverage.expected} periods of ${year} are uploaded, so these are actuals and nothing is forecast: ` +
        `${money(totals.grossToDate)} gross, ${money(totals.netToDate)} net and ` +
        `${money(totals.employerCostToDate)} total employment cost.`,
    );
  } else {
    bullets.push(
      `${coverage.uploaded} of ${coverage.expected} periods of ${year} are uploaded, with ` +
        `${money(totals.netToDate)} paid net to date. The full year is projected at ` +
        `${money(forecast.fullYearNet)} net on the ${forecast.method} method.`,
    );
  }

  /**
   * **Name the estimate.** The one bullet about coverage said forecasts
   * "extend" the uploaded periods "rather than estimate missing actuals",
   * while the engine was estimating the missing 9–22 Aug 2026 register at
   * 125,138.76 and counting it in the year to date.
   */
  if (payload.estimatedPeriods.length > 0) {
    const named = payload.estimatedPeriods
      .slice(0, 3)
      .map((p) => `${dateText(p.end)} at ${money(p.gross)} gross`);
    const rest = payload.estimatedPeriods.length - Math.min(3, payload.estimatedPeriods.length);
    bullets.push(
      `${payload.estimatedPeriods.length} ${payload.estimatedPeriods.length === 1 ? "period has" : "periods have"} not been uploaded and ` +
        `${payload.estimatedPeriods.length === 1 ? "is" : "are"} estimated — the period ending ` +
        `${listText(named)}${rest > 0 ? ` and ${rest} more` : ""}. Estimates are inside every figure here; ` +
        `upload the ${payload.estimatedPeriods.length === 1 ? "register" : "registers"} to replace them.`,
    );
  } else if (coverage.missingLabels.length > 0) {
    bullets.push(
      `${coverage.missingLabels.length} ${coverage.missingLabels.length === 1 ? "period is" : "periods are"} not uploaded ` +
        `(${coverage.missingLabels.join(", ")}) and ${coverage.missingLabels.length === 1 ? "is" : "are"} left out of ` +
        `the figures rather than estimated, so the year is short by ${coverage.missingLabels.length === 1 ? "a period" : "that many periods"}.`,
    );
  }

  /**
   * **A health premium is not a tax** (review PR 8.2). This added
   * `employerOnCost` — every employer cost — into a "statutory burden", so the
   * US year counted 334,480.00 of health insurance and 79,010.17 of 401(k)
   * match as tax.
   */
  bullets.push(
    `Taxes and social security come to ${money(statutory.taxesAndSocialSecurity)}: ` +
      `${money(statutory.incomeTax)} income tax, ${money(statutory.socialSecurityEmployee)} employee social security and ` +
      `${money(statutory.statutoryEmployer)} compelled employer contributions. ` +
      `Benefits and retirement the employer chose are a further ${money(statutory.benefitsAndRetirementEmployer)}.`,
  );

  /**
   * **Am I over so far** (review PR 8.3). The budget reached neither the
   * workbook nor this text, so a board pack built from either could not say
   * whether the year was on plan.
   */
  if (budget) {
    bullets.push(
      `Against a budget of ${money(budget.amount)}, ${money(budget.elapsedActual)} has been spent where the phased budget ` +
        `allows ${money(budget.toDate)} to this point — ${signedPct(budget.varianceToDatePct)} ` +
        `(${money(budget.varianceToDate)}). The full year is ${signedPct(budget.varianceFullYearPct)} ` +
        `(${money(budget.varianceFullYear)}) against it.`,
    );
  }

  /**
   * **The forecast's own assumptions, verbatim.** They say which columns are
   * held out as one-offs and which are paid intermittently and therefore
   * scheduled rather than levelled — the sales commission above all, which PR
   * 8.1 started placing in the periods it falls due in without ever saying so.
   */
  if (payload.assumptions.length > 0 && !complete) {
    bullets.push(`Forecast assumptions: ${payload.assumptions.join(" ")}`);
  }

  // `mix.variable` already includes overtime (summary.ts sums bonus_commission +
  // overtime), so adding `mix.overtime` again counted it twice: the variable share
  // read 13.8% instead of 10.0%, and fixed-plus-variable came to 103.8% of gross
  // (finding C11/AI2). `mix.overtime` is carried separately only so the narrative
  // can name it. Both shares come from the payload since PR 8.6.
  if (payload.mix.variableSharePct !== null && payload.mix.fixed + payload.mix.variable > 0) {
    bullets.push(
      `${pctText(payload.mix.variableSharePct)} of gross earnings to date is variable pay ` +
        `(bonuses, commissions and overtime), versus ${pctText(payload.mix.fixedSharePct)} fixed.`,
    );
  }

  if (
    payload.yoy.changePctGross !== null &&
    Number.isFinite(payload.yoy.changePctGross) &&
    payload.yoy.likeForLikePeriods !== null
  ) {
    bullets.push(
      `Like-for-like gross is ${signedPct(payload.yoy.changePctGross)} against the same ` +
        `${payload.yoy.likeForLikePeriods} periods last year.`,
    );
  }

  // Five, as the model is asked for and `parseBullets` keeps, so the two paths
  // produce a panel of the same shape. What drops off the end is the mix and the
  // year-on-year line, and both of those are cards of their own on this page —
  // the assumptions are nowhere else.
  return bullets.slice(0, 5);
}

/**
 * Keep only lines that are actually bullets, and strip just the marker.
 *
 * v1 ran `replace(/^[-*\d.)\s]+/, "")` over every non-empty line (finding
 * C11/AI1), which ate the leading number of any bullet that began with one:
 * "2026 payroll rose..." became "payroll rose...", and "12.5% of gross..."
 * became "% of gross...". It also accepted the model's preamble line ("Here are
 * the insights:") as bullet one, because that line is non-empty too.
 */
export function parseBullets(raw: string): string[] {
  const bullets: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    // A bullet marker is "-", "*" or "•" followed by whitespace. Nothing else.
    const match = /^([-*•])\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const text = match[2]!.trim();
    if (text.length > 0) bullets.push(text);
  }
  return bullets.slice(0, 5);
}

export interface AnnualInsightsResult {
  bullets: string[];
  /** Which produced the text, so the cache and the UI never mislabel it. */
  source: "ai" | "rules";
  /** Why the model was not used, when it wasn't. */
  error: string | null;
}

/**
 * Returns the source alongside the text (step 23, findings A2/B5/U7).
 *
 * v1 returned a bare string[], so the caller cached rule-based fallbacks under
 * the model's name and the UI presented deterministic text as AI output.
 */
export async function generateAnnualInsights(
  payload: AnnualInsightPayload,
  options: InsightTextOptions = {},
): Promise<AnnualInsightsResult> {
  if (!isAiAvailable) {
    return {
      bullets: ruleBasedInsights(payload, options),
      source: "rules",
      error: "No API key configured",
    };
  }

  const { text, error } = await callClaude(ANNUAL_INSIGHTS_SYSTEM_PROMPT, JSON.stringify(payload));
  if (!text) {
    return {
      bullets: ruleBasedInsights(payload, options),
      source: "rules",
      error: error ?? "No response",
    };
  }

  const parsed = parseBullets(text);
  if (parsed.length >= 3) {
    return { bullets: parsed, source: "ai", error: null };
  }
  return {
    bullets: ruleBasedInsights(payload, options),
    source: "rules",
    error: `Model returned ${parsed.length} usable bullets`,
  };
}
