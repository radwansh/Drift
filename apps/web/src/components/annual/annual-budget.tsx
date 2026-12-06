"use client";

import { useEffect, useState } from "react";
import { PiggyBank } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import type { AnnualSummary } from "@saas/payroll-core";
import { Button, Notice, Panel, TextField, Variance } from "@/components/cv";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { formatMoney, formatPct, formatSignedPct } from "@/components/annual/annual-utils";
import { Waterfall, type WaterfallRow } from "@/components/annual/waterfall";

type Basis = "gross" | "employer_cost" | "net";
type PhasingMode = "pay_periods" | "prior_year" | "custom";

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** A month carries a figure only if it is a finite number above zero. */
function hasFigure(amount: number): boolean {
  return Number.isFinite(amount) && amount > 0;
}

/**
 * How the annual figure is spread across the year (review PR 8.3).
 *
 * The dialog never sent phasing and the card never read it, so the only
 * comparison on screen was a whole-year budget against a whole-year
 * forecast — which says nothing in March. The default is the honest one: a
 * month with three pay dates costs more than a month with two, and that is
 * arithmetic rather than a judgement.
 */
const PHASING_LABELS: Record<PhasingMode, string> = {
  pay_periods: "Evenly across pay periods",
  prior_year: "Last year's monthly shape",
  custom: "Month by month",
};

const PHASING_HINTS: Record<PhasingMode, string> = {
  pay_periods: "A month with three pay dates carries three periods' worth of the budget.",
  prior_year:
    "Shaped like last year's own cost by period. Falls back to pay periods if last year is not uploaded.",
  custom: "Twelve figures you set. They are scaled to the annual amount above.",
};

const BASIS_LABELS: Record<Basis, string> = {
  gross: "Gross pay",
  employer_cost: "Total employment cost",
  net: "Net pay",
};

/** Group digits while typing, so a large figure is readable as it is entered. */
function formatWithSeparators(raw: string): string {
  const cleaned = raw.replace(/[^\d.]/g, "");
  const [intPart, ...rest] = cleaned.split(".");
  const grouped = (intPart ?? "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return rest.length > 0 ? `${grouped}.${rest.join("").slice(0, 2)}` : grouped;
}

function parseAmount(display: string): number | null {
  const cleaned = display.replace(/,/g, "").trim();
  if (cleaned === "") return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

interface BudgetInputProps {
  year: number;
  currency: string;
  disabled?: boolean;
}

/**
 * The budget editor (step 37, finding U6), on Ink & Signal.
 *
 * v1 was a bare number input in the toolbar that saved 600ms after every
 * keystroke — so typing "1200000" fired a save for 1, 12, 120, 1200 and so on,
 * each one a write and an invalidation. It had no thousands separators (a
 * `type="number"` field cannot show them), no error message if the save failed,
 * and the placeholder was clipped to "Set annual bu".
 *
 * It is now a dialog with a grouped text input, a basis select and an explicit
 * Save, so exactly one write happens per edit. The amount is a `TextField mono`
 * with the currency as its prefix, so the code sits beside the figure rather
 * than inside the label.
 */
export function BudgetInput({ year, currency, disabled }: BudgetInputProps) {
  const [open, setOpen] = useState(false);
  const utils = trpc.useUtils();

  const query = trpc.annual.getBudget.useQuery({ year, currency }, { enabled: !disabled });
  const save = trpc.annual.setBudget.useMutation({
    onSuccess: () => {
      void utils.annual.getBudget.invalidate();
      void utils.annual.getSummary.invalidate();
      setOpen(false);
    },
  });

  const [display, setDisplay] = useState("");
  const [basis, setBasis] = useState<Basis>("gross");
  const [mode, setMode] = useState<PhasingMode>("pay_periods");
  const [months, setMonths] = useState<string[]>(() => Array.from({ length: 12 }, () => ""));

  // Seed from the server only when the dialog opens, so a background refetch
  // cannot overwrite what is being typed (finding C18).
  useEffect(() => {
    if (!open || query.data === undefined) return;
    setDisplay(query.data.amount === null ? "" : formatWithSeparators(String(query.data.amount)));
    setBasis((query.data.basis as Basis) ?? "gross");
    setMode((query.data.mode as PhasingMode) ?? "pay_periods");
    setMonths(() => {
      const next = Array.from({ length: 12 }, () => "");
      for (const p of query.data?.phasing ?? []) {
        if (p.month >= 1 && p.month <= 12) next[p.month - 1] = String(p.amount);
      }
      return next;
    });
    save.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query.data === undefined]);

  /**
   * Only the months that carry a figure. An empty month is not zero — it is
   * "no opinion", and the engine falls it back to a flat pay period rather
   * than asserting the company pays nobody that month.
   */
  const customPhasing = months
    .map((value, i) => ({ month: i + 1, amount: Number(value) }))
    .filter((m) => hasFigure(m.amount));

  const parsed = parseAmount(display);
  const invalid = parsed !== null && Number.isNaN(parsed);
  const current = query.data?.amount ?? null;

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        icon={<PiggyBank aria-hidden="true" />}
        disabled={disabled || query.isLoading}
        onClick={() => setOpen(true)}
      >
        {current === null ? "Set annual budget" : `Budget ${formatMoney(current, currency)}`}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Annual budget for {year}</DialogTitle>
            <DialogDescription>
              Compared against the full-year forecast on the basis you choose.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4">
            <TextField
              id="budget-amount"
              label="Amount"
              mono
              prefix={currency}
              // Text, not number: a number input cannot display separators.
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={display}
              onChange={(e) => setDisplay(formatWithSeparators(e.target.value))}
              placeholder="e.g. 1,200,000"
              error={invalid ? "Enter the amount as a number." : undefined}
              hint="Leave empty to remove the budget."
            />

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="budget-basis"
                className="text-[13px] font-medium leading-[18px] tracking-[0.005em] text-cv-ink"
              >
                Measured against
              </label>
              <Select value={basis} onValueChange={(v) => setBasis(v as Basis)}>
                <SelectTrigger id="budget-basis">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(BASIS_LABELS) as Basis[]).map((b) => (
                    <SelectItem key={b} value={b}>
                      {BASIS_LABELS[b]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="budget-phasing"
                className="text-[13px] font-medium leading-[18px] tracking-[0.005em] text-cv-ink"
              >
                Spread across the year
              </label>
              <Select value={mode} onValueChange={(v) => setMode(v as PhasingMode)}>
                <SelectTrigger id="budget-phasing">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(PHASING_LABELS) as PhasingMode[]).map((m) => (
                    <SelectItem key={m} value={m}>
                      {PHASING_LABELS[m]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="m-0 text-xs leading-4 text-cv-ink-subtle">{PHASING_HINTS[mode]}</p>
            </div>

            {mode === "custom" && (
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 p-0 text-[13px] font-medium leading-[18px] text-cv-ink">
                  Monthly shape
                </legend>
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {MONTH_NAMES.map((name, i) => (
                    <label key={name} className="flex flex-col gap-1">
                      <span className="text-xs leading-4 text-cv-ink-muted">{name}</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        aria-label={`${name} budget`}
                        className="w-full rounded-cv-sm border border-cv-border bg-cv-surface px-2 py-1 font-cv-mono text-xs tabular-nums text-cv-ink focus-visible:outline-none focus-visible:shadow-cv-focus-ring"
                        value={months[i] ?? ""}
                        onChange={(e) =>
                          setMonths((prev) => {
                            const next = [...prev];
                            next[i] = e.target.value.replace(/[^d.]/g, "");
                            return next;
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                <p className="m-0 text-xs leading-4 text-cv-ink-subtle">
                  {/* Scaled, not required to add up: a reader typing a shape
                      should not also have to make it total the annual figure. */}
                  Relative weights. A month left empty counts as one pay period.
                </p>
              </fieldset>
            )}

            {/* A real error state: a failed save was previously silent. */}
            {save.error && (
              <Notice tone="danger" title="Could not save the budget">
                {save.error.data?.code === "FORBIDDEN"
                  ? "Setting the budget requires the admin or manager role."
                  : save.error.message}
              </Notice>
            )}
          </div>

          <DialogFooter>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button
              onClick={() =>
                save.mutate({
                  year,
                  currency,
                  amount: parsed,
                  basis,
                  mode,
                  phasing: mode === "custom" ? customPhasing : [],
                })
              }
              disabled={save.isPending || invalid}
              loading={save.isPending}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Metric({
  label,
  value,
  sub,
  children,
}: {
  label: string;
  value?: string;
  sub?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <p className="m-0 text-xs leading-4 font-medium text-cv-ink-muted">{label}</p>
      {value !== undefined && (
        <p className="m-0 mt-1 break-words text-lg font-semibold leading-6 tabular-nums text-cv-ink">
          {value}
        </p>
      )}
      {children}
      {sub && <p className="m-0 mt-0.5 break-words text-xs leading-4 text-cv-ink-subtle">{sub}</p>}
    </div>
  );
}

function ProgressBar({ pct, className }: { pct: number | null; className?: string }) {
  const width = pct === null || pct < 0 ? 0 : Math.min(pct, 100);
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-cv-full bg-cv-surface-sunken">
      <div
        className={cn("h-full rounded-cv-full bg-cv-ink", className)}
        style={{ width: `${width}%` }}
      />
    </div>
  );
}

export function AnnualBudgetCard({ summary }: { summary: AnnualSummary }) {
  const currency = summary.currency;
  /**
   * **The engine computes this now** (review PR 8.3). It was arithmetic in
   * this component, and the two halves of the "used vs elapsed" bar were
   * measured over different populations as a result: `used` divided
   * `bridge.actual` — the uploaded periods only — by the budget, while
   * `elapsed` counted every row that is not a forecast, including a past slot
   * nobody uploaded and the engine estimated. On US 2026 with a budget equal
   * to the year's true cost that read 85.0% used against 88.5% elapsed, an
   * apparent underspend of one whole period — the missing 22 August register
   * at 152,681.76. Both sides now count the estimate: 88.6% against 88.5%.
   *
   * It also means the same figures reach the workbook and the written
   * insights, instead of existing only inside one React component.
   */
  const budget = summary.budget;

  if (!budget) {
    return (
      <Panel
        compact
        headingId="annual-budget-h"
        title="Budget vs forecast"
        description={`${summary.year} \u00b7 ${currency}`}
      >
        <p className="m-0 text-sm leading-5 text-cv-ink-muted">
          No budget set yet. Use the Set annual budget button to compare one against the full-year
          forecast.
        </p>
      </Panel>
    );
  }

  const elapsedSlots = Math.round(budget.elapsed * summary.coverage.expected);
  const overToDate = budget.varianceToDate > 0;
  const overFullYear = budget.varianceFullYear > 0;

  return (
    <Panel
      compact
      headingId="annual-budget-h"
      title="Budget vs forecast"
      description={`${summary.year} \u00b7 ${currency} \u00b7 ${BASIS_LABELS[
        budget.basis as Basis
      ].toLowerCase()} \u00b7 ${PHASING_LABELS[budget.mode as PhasingMode].toLowerCase()}`}
    >
      <div className="flex flex-col gap-5">
        <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
          <Metric
            label="Annual budget"
            value={formatMoney(budget.amount, currency)}
            sub={`${summary.coverage.uploaded} of ${summary.coverage.expected} periods uploaded`}
          />
          <Metric
            label="Budget to date"
            value={formatMoney(budget.toDate, currency)}
            /* The phasing summed over the slots that have elapsed, which is
               the question a payroll owner asks nine months in and the card
               could not answer at all. */
            sub={`${elapsedSlots} of ${summary.coverage.expected} periods elapsed. Paid ${formatMoney(
              budget.elapsedActual,
              currency,
            )}.`}
          />
          <Metric
            label="Year to date vs budget"
            sub={`${formatSignedPct(budget.varianceToDatePct)} \u00b7 ${
              overToDate ? "over so far" : "under so far"
            }`}
          >
            <span className="mt-1 block">
              <Variance
                value={budget.varianceToDate}
                size="lg"
                format={(n) => formatMoney(n, currency)}
              />
            </span>
          </Metric>
          <Metric
            label="Full year vs budget"
            /* An arrow, a sign and a colour, through the money formatter: over
               budget is rust because on a payroll bill up is the thing to look
               at, and under budget is cobalt. Neither is a success or an error. */
            sub={`${formatSignedPct(budget.varianceFullYearPct)} \u00b7 ${
              overFullYear ? "over budget" : "under budget"
            }${
              summary.coverage.estimatedLabels.length > 0
                ? `, incl. ${summary.coverage.estimatedLabels.length} estimated`
                : ""
            }`}
          >
            <span className="mt-1 block">
              <Variance
                value={budget.varianceFullYear}
                size="lg"
                format={(n) => formatMoney(n, currency)}
              />
            </span>
          </Metric>
        </div>

        <BudgetWaterfall budget={budget} currency={currency} year={summary.year} />

        <Metric label="Budget used vs year elapsed">
          <div className="mt-3 flex max-w-md flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-xs leading-4 text-cv-ink-subtle">Used</span>
              <ProgressBar pct={budget.used !== null ? budget.used * 100 : null} />
              <span className="w-14 shrink-0 text-right font-cv-mono text-xs tabular-nums text-cv-ink-muted">
                {budget.used === null ? "0%" : formatPct(budget.used * 100)}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-xs leading-4 text-cv-ink-subtle">Elapsed</span>
              <ProgressBar pct={budget.elapsed * 100} className="bg-cv-ink-subtle" />
              <span className="w-14 shrink-0 text-right font-cv-mono text-xs tabular-nums text-cv-ink-muted">
                {formatPct(budget.elapsed * 100)}
              </span>
            </div>
          </div>
        </Metric>
      </div>
    </Panel>
  );
}

/**
 * **Budget to forecast, as a waterfall** (review PR 9.1).
 *
 * The review asks for the driver bridge here as well, and it cannot be drawn:
 * a budget in this product is **one amount** plus a monthly phasing
 * (`BudgetView`), with no categories and no headcount, so there is nothing to
 * state per head and no category to compare against. A "driver bridge" from a
 * single number would have exactly one line, called "everything".
 *
 * What the data does support is the split the card already implies and never
 * draws: the variance that has happened, and the variance still forecast. The
 * two add to the full-year variance exactly, and budget plus that variance is
 * the forecast — so this reconciles by construction, the same property the
 * driver bridge has.
 *
 * Over budget is rust and under is cobalt, which is `Waterfall`'s own rule
 * rather than a judgement made here: on a payroll bill, up is the direction to
 * look at.
 */
function BudgetWaterfall({
  budget,
  currency,
  year,
}: {
  budget: NonNullable<AnnualSummary["budget"]>;
  currency: string;
  year: number;
}) {
  const restOfYear = budget.varianceFullYear - budget.varianceToDate;
  const forecast = budget.amount + budget.varianceFullYear;

  const rows: WaterfallRow[] = [
    { label: "Budget", kind: "total", base: 0, span: budget.amount, value: budget.amount },
  ];

  let running = budget.amount;
  for (const [label, amount] of [
    ["Paid so far vs budget", budget.varianceToDate],
    ["Rest of year vs budget", restOfYear],
  ] as const) {
    // A step of nothing is not drawn: a zero-height bar with a label is noise.
    if (Math.abs(amount) < 0.005) continue;
    if (amount >= 0) {
      rows.push({ label, kind: "increase", base: running, span: amount, value: amount });
      running += amount;
    } else {
      running += amount;
      rows.push({ label, kind: "decrease", base: running, span: -amount, value: amount });
    }
  }

  rows.push({ label: `${year} forecast`, kind: "total", base: 0, span: forecast, value: forecast });

  return (
    <Metric label="Budget to forecast">
      <div className="mt-3">
        <Waterfall
          rows={rows}
          currency={currency}
          label={`Budget ${formatMoney(budget.amount, currency)} to ${year} forecast ${formatMoney(
            forecast,
            currency,
          )}: paid so far against budget to date ${formatMoney(
            budget.varianceToDate,
            currency,
          )}, rest of year against budget ${formatMoney(restOfYear, currency)}.`}
        />
      </div>
    </Metric>
  );
}
