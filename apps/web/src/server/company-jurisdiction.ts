import { eq } from "drizzle-orm";
import { companies } from "@saas/db";
import type { JurisdictionCompany } from "@saas/payroll-core";
import { isCountryCode } from "@/lib/onboarding-options";
import type { ProtectedContext } from "./trpc";

/**
 * Which country and currency a company is, for every jurisdiction gate.
 *
 * **Review PR 5.1.** `companies.settings.country` is written by onboarding step
 * 1 and was read by nothing that decides a jurisdiction. The Payday Super
 * check was handed `{ currencyCode }` alone, so `isAustralianCompany` fell
 * through to the currency proxy for every company, and every super warning
 * carried the basis "Clarivo has no country setting yet" — on a company that
 * had answered that question in onboarding. The two failures that produces are
 * opposite and both real: an Australian company reporting in USD got no check
 * at all, and a New Zealand company reporting in AUD got one.
 *
 * `settings.getCompany` already lifts `country` out of `settings` for the
 * client half (the upload modal's `isAustralianCompany` and
 * `suggestColumnRole`). This is the server half, and the two read the same key
 * the same way so they cannot disagree about the same company.
 *
 * **It is the whole read, not an extra one.** Every caller already selected
 * `companies.currencyCode` for the company; this selects `settings` in the
 * same statement, so no round-trip budget moves.
 *
 * The shape is `JurisdictionCompany` on purpose: it is what
 * `isAustralianCompany`, `australianBasis`, `resolveFiscalStartMonth`,
 * `isUsCompany` and `usBasis` all take, so a new jurisdiction rule needs no
 * new plumbing.
 */
export interface CompanyJurisdiction extends JurisdictionCompany {
  /** ISO 3166-1 alpha-2, or null when onboarding never stored one. */
  country: string | null;
  /** `companies.currency_code`, which is `NOT NULL DEFAULT 'USD'`. */
  currencyCode: string;
}

/**
 * The country as stored, or null.
 *
 * Validated rather than cast: `settings` is jsonb and nothing at the column
 * stops a caller writing `country: 42`. An unparseable value is "unknown",
 * which closes the gate — the rule `visibleNavItems` uses for an unknown plan.
 */
export function countryOfSettings(settings: unknown): string | null {
  if (settings === null || typeof settings !== "object") return null;
  const value = (settings as Record<string, unknown>).country;
  return isCountryCode(value) ? value : null;
}

/** One query. Returns `null` when the company id does not resolve. */
export async function companyJurisdiction(
  db: ProtectedContext["db"],
  companyId: string,
): Promise<CompanyJurisdiction | null> {
  const [row] = await db
    .select({ currencyCode: companies.currencyCode, settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (!row) return null;
  return { country: countryOfSettings(row.settings), currencyCode: row.currencyCode };
}
