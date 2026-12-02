import type { AnomalyFlag } from "@saas/types";
import type { ComparisonOutput } from "@saas/payroll-core";
import { callClaude, isAiAvailable } from "./client";
import { ANOMALY_SYSTEM_PROMPT } from "./anomaly/prompts";

const SEVERITY_ORDER: Record<string, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

function bySeverity(a: { severity: string }, b: { severity: string }): number {
  return (SEVERITY_ORDER[a.severity] ?? 2) - (SEVERITY_ORDER[b.severity] ?? 2);
}

/** Identity of a finding: which employee, and which rule fired. */
function keyOf(employeeId: string, type: string): string {
  return `${employeeId}\u0000${type}`;
}

/**
 * The eight fields of a comparison row this function actually sends to the
 * model — nothing else is read, so nothing else is asked for.
 *
 * A full `ComparisonOutput` still satisfies it, so the comparison pipeline
 * passes its rows unchanged. The narrower type is for the other caller:
 * `routers/ai.ts` reads `comparison_results` from the database, whose rows are
 * not `ComparisonOutput`, and the only way to pass them before was
 * `as unknown as` — the cast CLAUDE.md's "alias and parse, never cast" rule
 * exists to stop. A mapped object checked by the compiler is the alternative.
 */
export type AnomalyContext = Pick<
  ComparisonOutput,
  | "employeeExternalId"
  | "employeeName"
  | "department"
  | "status"
  | "grossDelta"
  | "netDelta"
  | "componentDeltas"
  | "anomalyFlags"
>;

/**
 * A finding as the engine actually produces it: `type` is a string, not the
 * eight-value enum on `@saas/types`' `AnomalyFlag`.
 *
 * **That enum is stale and nothing noticed, because nothing parsed with it.**
 * `anomaly-detector.ts` emits `negative_net`, `net_exceeds_gross`,
 * `net_change_beyond_tolerance`, `base_rate_change`,
 * `new_component_with_value`, `component_removed_with_value` and
 * `employer_contribution_missing` — not one of which is in the enum's list. So
 * validating stored flags against it would drop **every** finding a real
 * comparison made, which is the silent suppression the function below exists to
 * prevent, arriving by the other door.
 *
 * `type` is therefore open here. Reconciling the enum with the detector is a
 * separate change: `AnomalyFlag` is also what `packages/types` publishes for
 * the comparison payload, so narrowing it touches the dashboard's contract.
 */
export type AnomalyFinding = Omit<AnomalyFlag, "type"> & { type: string };

/**
 * Let the model improve how a finding reads. Nothing else.
 *
 * Step 10a of docs/PAYROLL_AUDIT_FIX_PLAN.md. What this did before: it parsed
 * the model's `anomalies` array, mapped it straight onto `AnomalyFlag`
 * with no validation of any field, and **returned it in place of the
 * rule-based list**.
 *
 * Two different failures, and the second is worse than the one the audit
 * recorded:
 *
 * - **Invention.** No check that `employeeId` named a real employee, that
 *   `severity` was one of the three allowed values, or that the finding
 *   corresponded to anything the engine had detected. The prompt made this
 *   likely rather than theoretical: it offered a closed type list including
 *   `id_mismatch`, `missing_data` and `unusual_department_change`, none of
 *   which any rule produces. A hallucinated employee landed on the dashboard
 *   as a payroll finding.
 * - **Suppression.** Because the model's array replaced the engine's, a model
 *   that simply omitted a finding deleted it. A `critical` net-exceeds-gross
 *   could disappear because a language model did not think it important, and
 *   nothing would record that it had been dropped.
 *
 * So the engine's findings are the record. The model may supply better wording
 * for a finding that exists; it cannot add one, remove one, or change how
 * serious it is. Severity in particular stays the engine's: it is computed
 * from rules, and letting a model downgrade `critical` to `info` is the
 * suppression above by another route.
 */
export async function refineAnomalies(
  ruleBasedAnomalies: AnomalyFinding[],
  comparisonResults: AnomalyContext[],
): Promise<AnomalyFinding[]> {
  const asFound = () => ruleBasedAnomalies.slice().sort(bySeverity);

  if (!isAiAvailable || ruleBasedAnomalies.length === 0) {
    return asFound();
  }

  const userMessage = JSON.stringify({
    anomalies: ruleBasedAnomalies,
    comparisonResults: comparisonResults.map((r) => ({
      employeeExternalId: r.employeeExternalId,
      employeeName: r.employeeName,
      department: r.department,
      status: r.status,
      grossDelta: r.grossDelta,
      netDelta: r.netDelta,
      componentDeltas: r.componentDeltas,
      anomalyFlags: r.anomalyFlags,
    })),
  });

  const { text: claudeRaw } = await callClaude(ANOMALY_SYSTEM_PROMPT, userMessage);
  if (!claudeRaw) return asFound();

  try {
    const parsed = JSON.parse(claudeRaw.replace(/```json|```/g, "").trim());
    const rows: unknown[] = Array.isArray(parsed?.anomalies) ? parsed.anomalies : [];

    // Collect only descriptions, and only for findings the engine actually
    // made. Anything else — an unknown employee, an invented type, a missing
    // or empty description — is dropped without comment, because there is
    // nothing for it to improve.
    const descriptions = new Map<string, string>();
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const { employeeId, type, description } = row as Record<string, unknown>;
      if (typeof employeeId !== "string" || typeof type !== "string") continue;
      if (typeof description !== "string" || description.trim() === "") continue;
      descriptions.set(keyOf(employeeId, type), description.trim());
    }

    return ruleBasedAnomalies
      .map((flag) => {
        const reworded = descriptions.get(keyOf(flag.employeeId, flag.type));
        // Identity and severity are the engine's; only the prose can change.
        return reworded ? { ...flag, description: reworded } : flag;
      })
      .sort(bySeverity);
  } catch {
    return asFound();
  }
}
