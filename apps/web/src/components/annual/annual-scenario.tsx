"use client";

import { useMemo, useState } from "react";
import { FlaskConical } from "lucide-react";
import type { AnnualSummary } from "@saas/payroll-core";
import { applyScenario, costPerHeadForecast, type Scenario } from "@saas/payroll-core";
import { Button, Panel, TextField, Variance } from "@/components/cv";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { formatMoney, formatCompact } from "@/components/annual/annual-utils";

interface AnnualScenarioProps {
  summary: AnnualSummary;
}

/**
 * Scenario planner (step 43), on Ink & Signal.
 *
 * Runs in the browser against the summary already on screen, so the baseline a
 * user compares against is exactly what they are looking at and no round trip is
 * needed per keystroke.
 */
export function AnnualScenario({ summary }: AnnualScenarioProps) {
  const [people, setPeople] = useState(0);
  const [increasePct, setIncreasePct] = useState(0);
  const [bonusPerHead, setBonusPerHead] = useState(0);
  const [pickedFrom, setPickedFrom] = useState<number | null>(null);
  const [pickedBonus, setPickedBonus] = useState<number | null>(null);

  const currency = summary.currency;

  /**
   * The periods a scenario can actually change (review PR 8.5).
   *
   * This filtered `kind !== "actual"`, which offered `estimated` and `missing`
   * slots as well — and both are in the **past**: a period the company ran that
   * nobody uploaded. `applyScenario` now changes `forecast` slots only, so
   * listing the others would invite a choice that silently does nothing.
   */
  const forecastSlots = useMemo(
    () =>
      summary.periods
        .map((p, i) => ({ index: i + 1, label: p.label, kind: p.kind }))
        .filter((p) => p.kind === "forecast"),
    [summary],
  );

  /**
   * The defaults were the literal slots 1 and 12, which on a bi-weekly year are
   * both long past — so the two dropdowns opened on a period that is not in
   * their own list and `<SelectValue>` rendered blank. A choice that is no
   * longer in range (the year switched under it) falls back the same way.
   */
  const inRange = (value: number | null) =>
    value !== null && forecastSlots.some((s) => s.index === value) ? value : null;
  const fromSlot = inRange(pickedFrom) ?? forecastSlots[0]?.index ?? 1;
  const bonusSlot =
    inRange(pickedBonus) ?? forecastSlots[forecastSlots.length - 1]?.index ?? fromSlot;

  const scenario: Scenario = useMemo(
    () => ({
      headcountChange: people !== 0 ? { fromSlotIndex: fromSlot, people } : undefined,
      salaryIncreasePct:
        increasePct !== 0 ? { fromSlotIndex: fromSlot, percent: increasePct } : undefined,
      oneOffBonus:
        bonusPerHead !== 0 ? { slotIndex: bonusSlot, amountPerHead: bonusPerHead } : undefined,
    }),
    [people, fromSlot, increasePct, bonusPerHead, bonusSlot],
  );

  // The money formatter goes in rather than being decided in `payroll-core`,
  // which has no currency: the bonus in the assumption line printed raw.
  const result = useMemo(
    () => applyScenario(summary, scenario, { formatMoney: (n) => formatMoney(n, currency) }),
    [summary, scenario, currency],
  );
  const perHead = costPerHeadForecast(summary);
  const hasScenario = result.assumptions.length > 0;

  if (forecastSlots.length === 0) return null;

  return (
    <Panel
      headingId="annual-scenario-h"
      title={
        <span className="inline-flex items-center gap-2">
          <FlaskConical className="h-5 w-5 shrink-0 text-cv-ink-subtle" aria-hidden="true" />
          Scenario planner
        </span>
      }
      description={`Applies changes to the ${forecastSlots.length} remaining ${
        forecastSlots.length === 1 ? "period" : "periods"
      } only; a period that has already happened is never changed. Cost per head in the next forecast period is ${formatMoney(
        perHead,
        currency,
      )}, excluding one-offs.`}
    >
      <div className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <TextField
            id="scenario-people"
            label="Headcount change"
            mono
            type="number"
            step={1}
            value={people}
            onChange={(e) => setPeople(Number(e.target.value) || 0)}
          />

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              htmlFor="scenario-from"
              className="text-[13px] font-medium leading-[18px] tracking-[0.005em] text-cv-ink"
            >
              From period
            </label>
            <Select value={String(fromSlot)} onValueChange={(v) => setPickedFrom(Number(v))}>
              <SelectTrigger id="scenario-from">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {forecastSlots.map((s) => (
                  <SelectItem key={s.index} value={String(s.index)}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <TextField
            id="scenario-increase"
            label="Pay increase"
            mono
            suffix="%"
            type="number"
            step={0.5}
            value={increasePct}
            onChange={(e) => setIncreasePct(Number(e.target.value) || 0)}
          />

          <div className="flex min-w-0 flex-col gap-1.5">
            <TextField
              id="scenario-bonus"
              label="One-off bonus per head"
              mono
              prefix={currency}
              type="number"
              step={100}
              min={0}
              value={bonusPerHead}
              onChange={(e) => setBonusPerHead(Number(e.target.value) || 0)}
            />
            <Select value={String(bonusSlot)} onValueChange={(v) => setPickedBonus(Number(v))}>
              <SelectTrigger aria-label="Bonus period">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {forecastSlots.map((s) => (
                  <SelectItem key={s.index} value={String(s.index)}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {hasScenario ? (
          <div className="flex flex-col gap-3 rounded-cv-lg border border-cv-line p-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="min-w-0">
                <p className="m-0 text-xs font-medium leading-4 text-cv-ink-muted">
                  Baseline, full year
                </p>
                <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">
                  {formatCompact(result.baseline.totalEmploymentCost, currency)}
                </p>
              </div>
              <div className="min-w-0">
                <p className="m-0 text-xs font-medium leading-4 text-cv-ink-muted">
                  Scenario, full year
                </p>
                <p className="m-0 mt-1 text-lg font-semibold leading-6 tabular-nums text-cv-ink">
                  {formatCompact(result.scenario.totalEmploymentCost, currency)}
                </p>
              </div>
              <div className="min-w-0">
                <p className="m-0 text-xs font-medium leading-4 text-cv-ink-muted">Difference</p>
                {/* A signed change: arrow, sign and colour, with the amount
                    through the money formatter. Costing more is rust. */}
                <span className="mt-1 block">
                  <Variance
                    value={result.difference.totalEmploymentCost}
                    size="lg"
                    format={(n) => formatMoney(n, currency)}
                  />
                </span>
              </div>
            </div>
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs leading-4 text-cv-ink-subtle">
              {result.assumptions.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
            <div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setPeople(0);
                  setIncreasePct(0);
                  setBonusPerHead(0);
                }}
              >
                Reset
              </Button>
            </div>
          </div>
        ) : (
          <p className="m-0 text-sm leading-5 text-cv-ink-muted">
            Enter a headcount change, a pay increase or a bonus to see its effect on the full year.
          </p>
        )}
      </div>
    </Panel>
  );
}
