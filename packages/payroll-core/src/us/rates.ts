/**
 * United States payroll-tax and retirement figures, by tax year.
 *
 * **A dated table, keyed on the calendar year, and deliberately short** — the
 * same shape and the same rule as `src/au/rates.ts`. `docs/US_PAYROLL_SPEC.md`
 * section 0 and AU spec section 0 say the same thing: statutory figures are
 * re-set every year, nothing may be hard-coded without a recheck against the
 * source, and a year this table does not carry is **not checkable** rather than
 * quietly charged at last year's numbers. `usRatesFor` returns `undefined` and
 * `statutory.ts` says so in words.
 *
 * That is the whole reason this is a table and not a handful of constants. A
 * missing year showing a confident figure is the failure mode it exists to
 * prevent, and the US figures move in more places than the Australian ones:
 * the wage base, the deferral limit and two of the three catch-ups all changed
 * between 2025 and 2026.
 *
 * **Sources.** Every retirement figure is IRS Notice 2025-67's own sentence,
 * read from the notice PDF and written up in `docs/US_PAYROLL_SPEC.md` section
 * 3.1 with the Code section the notice cites. The Social Security and Medicare
 * figures are SSA's "Contribution and Benefit Base" and IRS Topic no. 751, in
 * spec section 2. Both are listed in spec section 9. Re-read the notice and the
 * SSA page before adding a year; do not extrapolate one.
 *
 * **What is deliberately not here: FUTA and SUTA.** Review PR 5.3 item 7 makes
 * them optional (P2) and no check reads them, so the figures are not carried: a
 * rate sitting in a signed-off table with no reader is a figure somebody will
 * eventually trust without the recheck. The review states them — FUTA at 0.6%
 * of the first $7,000 after the state credit, SUTA by state from a dated table
 * — and they belong here, re-read from IRS Publication 15 and the state, on the
 * day that check is built.
 */

export interface UsRates {
  /** The calendar year, as the IRS and SSA label it. */
  taxYear: string;
  /** Inclusive first day, YYYY-MM-DD. */
  start: string;
  /** Inclusive last day, YYYY-MM-DD. */
  end: string;
  /** OASDI, each side. 6.2% (IRS, Topic no. 751). */
  socialSecurityRate: number;
  /**
   * The contribution and benefit base: wages above it attract no further
   * Social Security, on either side (SSA, "Contribution and Benefit Base").
   */
  socialSecurityWageBase: number;
  /**
   * `socialSecurityWageBase x socialSecurityRate`, which is the figure the
   * check actually tests — review PR 5.3 item 2: *test the tax withheld, not
   * the wages*, because that needs no knowledge of which deductions are
   * Section 125 and which are not.
   *
   * Stored rather than computed, for the same reason the AU table stores the
   * maximum contributions base: the product of the two is published, and the
   * agreement between the published figure and the multiplication is the
   * cross-check that says the pair was read correctly. `184,500 x 0.062 =
   * 11,439.00` and `176,100 x 0.062 = 10,918.20`, both exactly as published.
   */
  maximumEmployeeSocialSecurityTax: number;
  /** Medicare (HI), each side, on all wages with no cap. 1.45%. */
  medicareRate: number;
  /**
   * Additional Medicare: 0.9% on the employee's wages above the threshold, with
   * **no employer share** (IRS, Topic no. 751 and the Additional Medicare Tax
   * Q&A). The missing employer half is what makes the employer's Medicare
   * column the only honest way to derive Medicare wages — see `statutory.ts`.
   */
  additionalMedicareRate: number;
  /** $200,000 of the employee's wages in the calendar year. Not indexed. */
  additionalMedicareThreshold: number;
  /**
   * The section 402(g)(1) elective deferral limit: 401(k), 403(b), SARSEP and
   * the TSP together, pre-tax and Roth. A governmental or tax-exempt 457(b)
   * plan has its **own** limit under 457(e)(15) and is not added to this one,
   * which is why a 457(b) column must never be summed into the same total.
   */
  electiveDeferralLimit: number;
  /** Section 414(v)(2)(B)(i), age 50 and over. */
  catchUpFrom50: number;
  /** Section 414(v)(2)(E)(i), ages 60 to 63. Unchanged for 2026. */
  catchUpFrom60To63: number;
  /**
   * The Roth catch-up wage threshold, under section 414(v)(7)(A), against the
   * **preceding** calendar year's FICA wages from this same employer — W-2 box
   * 3, not aggregated across unrelated employers (T.D. 10033).
   *
   * **The year label is the trap**, and `docs/US_PAYROLL_SPEC.md` 3.1 spells it
   * out: Notice 2025-67 raises "the Roth catch-up wage threshold **for 2025**
   * … used to determine whether … catch-up contributions … **for 2026** must be
   * designated as Roth" to $150,000. This field is keyed on the **contribution**
   * year, so the 2026 row carries $150,000 and it is tested against the
   * employee's 2025 wages — never against their 2026 wages, and never against
   * the $155,000 Notice 2026-66 sets for 2026 wages and therefore for 2027
   * catch-ups.
   *
   * `null` for a year the rule did not apply in: SECURE 2.0 section 603 bites
   * from 2026, so 2025 has no such requirement at all. A nullable field rather
   * than a 2025 figure, because printing one would assert a rule that did not
   * exist.
   */
  rothCatchUpPriorYearWageThreshold: number | null;
}

export const US_RATES: readonly UsRates[] = [
  {
    taxYear: "2025",
    start: "2025-01-01",
    end: "2025-12-31",
    socialSecurityRate: 0.062,
    socialSecurityWageBase: 176_100,
    maximumEmployeeSocialSecurityTax: 10_918.2,
    medicareRate: 0.0145,
    additionalMedicareRate: 0.009,
    additionalMedicareThreshold: 200_000,
    electiveDeferralLimit: 23_500,
    catchUpFrom50: 7_500,
    catchUpFrom60To63: 11_250,
    rothCatchUpPriorYearWageThreshold: null,
  },
  {
    taxYear: "2026",
    start: "2026-01-01",
    end: "2026-12-31",
    socialSecurityRate: 0.062,
    socialSecurityWageBase: 184_500,
    maximumEmployeeSocialSecurityTax: 11_439,
    medicareRate: 0.0145,
    additionalMedicareRate: 0.009,
    additionalMedicareThreshold: 200_000,
    electiveDeferralLimit: 24_500,
    catchUpFrom50: 8_000,
    catchUpFrom60To63: 11_250,
    rothCatchUpPriorYearWageThreshold: 150_000,
  },
];

/** The figures for the tax year a date falls in, or `undefined`. */
export function usRatesFor(date: string): UsRates | undefined {
  return US_RATES.find((r) => date >= r.start && date <= r.end);
}
