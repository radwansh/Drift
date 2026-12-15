import type { AiNarrative } from "@saas/types";
import type { AggregatedSummary } from "@saas/payroll-core";
import { callClaude, isAiAvailable } from "./client";
import { NARRATIVE_SYSTEM_PROMPT } from "./narrative/prompts";
import { formatMoney } from "./money";

/**
 * **Exported for review PR 7.3**, so the Dashboard can show deterministic prose
 * without spending a Claude call.
 *
 * The Dashboard wrote its own text — a `buildNarrative` in the page component —
 * which printed a negative variance without its minus sign, described the net
 * variance as "the total of the increases", and said "0 new employees were
 * added this period". This function is the one that was already right, and
 * exporting it is what let that one be deleted rather than repaired.
 *
 * It calls nothing and costs nothing, which is what makes it safe on a
 * `memberProcedure` that a viewer reaches: a narrative they can read without
 * anybody being billed for it.
 */
export function ruleBasedNarrative(
  summary: AggregatedSummary,
  companyName: string,
  currentPeriod: string,
  previousPeriod: string,
  currency: string,
): AiNarrative {
  // Step 8b: every amount here was written as `$${n.toFixed(2)}` and the
  // function took no currency at all, so a Lebanese or Kuwaiti payroll was
  // narrated in dollars.
  const money = (amount: number) => formatMoney(amount, currency);
  const variance = summary.totalPayrollVariance;
  const affected = summary.employeesAffected;
  const direction = variance.absolute >= 0 ? "increase" : "decrease";
  const absVariance = Math.abs(variance.absolute);
  const pctText = variance.percentage !== null
    ? ` (${variance.percentage.toFixed(1)}%)`
    : "";

  // "net pay", not "total payroll": the figure is net. It was the sum of every
  // mapped component — gross plus deductions on a register with positive
  // deduction columns — described as total payroll.
  let summaryText =
    `For ${companyName}, comparing ${currentPeriod} to ${previousPeriod}, ` +
    `net pay saw a ${direction} of ${money(absVariance)}${pctText}. `;

  summaryText +=
    `${affected.total} employees were compared: ` +
    `${affected.increased} had increases, ${affected.decreased} had decreases, ` +
    `and ${affected.unchanged} were unchanged. `;

  if (summary.newEmployees > 0 || summary.departedEmployees > 0) {
    summaryText +=
      `${summary.newEmployees} new employee(s) joined and ` +
      `${summary.departedEmployees} employee(s) departed during this period. `;
  }

  if (summary.anomalies.length > 0) {
    const criticalCount = summary.anomalies.filter((a) => a.severity === "critical").length;
    const warningCount = summary.anomalies.filter((a) => a.severity === "warning").length;
    summaryText +=
      `${summary.anomalies.length} anomaly flag(s) were detected ` +
      `(${criticalCount} critical, ${warningCount} warning).`;
  }

  const highlights: string[] = [];
  if (summary.largestIncrease) {
    highlights.push(
      `${summary.largestIncrease.employeeName} had the largest increase at ${money(summary.largestIncrease.amount)}`,
    );
  }
  if (summary.largestDecrease) {
    highlights.push(
      `${summary.largestDecrease.employeeName} had the largest decrease at ${money(Math.abs(summary.largestDecrease.amount))}`,
    );
  }
  if (summary.averageChange.absolute !== 0) {
    const avgDir = summary.averageChange.absolute >= 0 ? "increase" : "decrease";
    highlights.push(
      `Average change per employee was an ${avgDir} of ${money(Math.abs(summary.averageChange.absolute))}`,
    );
  }

  const concerns: string[] = [];
  for (const anomaly of summary.anomalies) {
    if (anomaly.severity === "critical" || anomaly.severity === "warning") {
      concerns.push(
        `${anomaly.employeeName}: ${anomaly.description} (${anomaly.severity})`,
      );
    }
  }
  if (concerns.length === 0 && summary.anomalies.length > 0) {
    concerns.push(`${summary.anomalies.length} anomaly(ies) detected - review recommended`);
  }

  let severity: "routine" | "review" | "critical" = "routine";
  const hasCritical = summary.anomalies.some((a) => a.severity === "critical");
  const hasWarning = summary.anomalies.some((a) => a.severity === "warning");
  const largeChange = variance.percentage !== null && Math.abs(variance.percentage) > 15;
  if (hasCritical) severity = "critical";
  else if (hasWarning || largeChange) severity = "review";

  return {
    summary: summaryText.trim(),
    highlights,
    concerns,
    severity,
  };
}

export interface GeneratedNarrative {
  narrative: AiNarrative;
  /** Which produced the text, so the store and the UI never mislabel it. */
  source: "ai" | "rules";
  /** Which model answered. Null whenever `source` is `"rules"`. */
  model: string | null;
  /** Why the model was not used, when it wasn't. */
  error: string | null;
}

/**
 * The narrative **and where it came from**, in the shape
 * `generateAnnualInsights` already returns.
 *
 * The rule-based fallback below is indistinguishable from model output by
 * looking at the text, and `comparison_runs.ai_narrative` is stored and read
 * back — so a caller that cannot tell the two apart has no choice but to
 * label deterministic prose with a model name, which CLAUDE.md's "Optional
 * services degrade" forbids. `callClaude` already reports its own failures
 * rather than swallowing them; this passes that through.
 */
export async function generateNarrativeWithSource(
  summary: AggregatedSummary,
  companyName: string,
  currentPeriod: string,
  previousPeriod: string,
  currency: string,
): Promise<GeneratedNarrative> {
  const asRules = (error: string | null): GeneratedNarrative => ({
    narrative: ruleBasedNarrative(summary, companyName, currentPeriod, previousPeriod, currency),
    source: "rules",
    model: null,
    error,
  });

  if (!isAiAvailable) return asRules("ANTHROPIC_API_KEY is not configured");

  // The currency goes to the model too, so it can name it rather than guess.
  const userMessage = JSON.stringify({
    companyName,
    currentPeriod,
    previousPeriod,
    currency,
    summary,
  });

  const { text: claudeRaw, error, model } = await callClaude(NARRATIVE_SYSTEM_PROMPT, userMessage);

  if (!claudeRaw) return asRules(error ?? "Model returned no text");

  try {
    const parsed = JSON.parse(claudeRaw.replace(/```json|```/g, "").trim());
    return {
      narrative: {
        summary: parsed.summary ?? "",
        highlights: parsed.highlights ?? [],
        concerns: parsed.concerns ?? [],
        severity: parsed.severity ?? "routine",
      },
      source: "ai",
      model,
      error: null,
    };
  } catch {
    return asRules("Model returned text that is not the expected JSON");
  }
}

/**
 * `currency` is required rather than defaulted (step 8b). A default is what let
 * every caller omit it and every figure print in dollars; a required argument
 * makes the compiler find the next caller that forgets.
 *
 * Kept as the narrative on its own for the callers that only render it. Anything
 * that **stores** the text wants `generateNarrativeWithSource` instead, because
 * stored text outlives the knowledge of what wrote it.
 */
export async function generateNarrative(
  summary: AggregatedSummary,
  companyName: string,
  currentPeriod: string,
  previousPeriod: string,
  currency: string,
): Promise<AiNarrative> {
  const result = await generateNarrativeWithSource(
    summary,
    companyName,
    currentPeriod,
    previousPeriod,
    currency,
  );
  return result.narrative;
}
