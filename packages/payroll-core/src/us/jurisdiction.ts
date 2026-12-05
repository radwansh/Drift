import { AU_COUNTRY_CODE, type JurisdictionCompany } from "../au/jurisdiction";

/**
 * Deciding that a company is American (`docs/US_PAYROLL_SPEC.md` section 1,
 * read together with AU spec section 1).
 *
 * **Section 1 of the US spec says nothing in the vocabulary needs this**, and
 * that is still true: `classifyComponent` takes no country, `OASDI`, `FICA`,
 * `FUTA` and `401(k)` are not words another country's register carries, and a
 * gate in front of them would buy nothing. This predicate exists for the one
 * thing the spec names as different — the **statutory checks** of review PR
 * 5.3, which state a figure about an employer's own withholding. The Payday
 * Super check is gated for exactly that reason, and so is this.
 *
 * **The currency proxy is weaker here than in Australia, and the basis says
 * so.** `companies.currency_code` is `NOT NULL DEFAULT 'USD'`, so "reports in
 * USD" is what every company that never touched the setting reports. The
 * Australian predicate's second weakness — an Australian company left on the
 * USD default is not read as Australian — is this predicate's **first**: a
 * company that answered nothing reads as American. So:
 *
 *   - **The country is the answer when there is one**, in both directions, as
 *     in `au/jurisdiction.ts`. Onboarding step 1 stores it in
 *     `companies.settings.country` and `companyJurisdiction` in
 *     `apps/web/src/server/company-jurisdiction.ts` reads it.
 *   - **Where nothing stored it, USD is accepted as the proxy**, and gate 2 is
 *     what makes that cheap: `statutory.ts` runs nothing unless the register
 *     itself carries a column a US statutory rule claimed. A Lebanese or Gulf
 *     register on the USD default has no OASDI, Medicare or 401(k) column, so
 *     the check does not run and nothing false is said. This is the same
 *     two-gate argument the Payday Super check makes, with the halves swapped:
 *     there the currency is the strong signal and the column the cheap one.
 *   - **`usBasis` always says which of the three it was**, and names the
 *     default where that is what happened, because a company that reads as
 *     American only because nobody set the country is a company whose reader
 *     needs to know that before trusting a critical finding.
 *
 * The predicate is the only place the proxy is written down, so a company that
 * has answered the question needs no change here.
 */

export const US_CURRENCY_CODE = "USD";
export const US_COUNTRY_CODE = "US";

function code(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

export function isUsCompany(company: JurisdictionCompany | null | undefined): boolean {
  if (!company) return false;
  const country = code(company.country);
  // A real answer beats a proxy, in both directions: a company that says it is
  // in Australia is not American however it reports — which is what keeps the
  // AU fixture year out of every US check.
  if (country.length > 0) return country === US_COUNTRY_CODE;
  return code(company.currencyCode) === US_CURRENCY_CODE;
}

/**
 * True only when the company **says** it is American, rather than reading as
 * American because `currency_code` defaults to USD.
 *
 * The distinction earns its keep in exactly one place, and it is a quietness
 * decision rather than a correctness one. `statutory.ts` warns an American
 * company whose register carries no tax lines that the checks could not run —
 * useful to somebody who answered "United States" and expected them. Said to a
 * company that answered nothing and uploaded an *Australian* register, it is a
 * US-flavoured notice nobody asked for, sitting next to the Payday Super
 * warning that is the actual finding. `au-payroll.test.ts` is the case: no
 * country, USD by default, a superannuation column on the register.
 *
 * The check itself still runs off the proxy, because gate 2 — a US statutory
 * column on the register — is what makes that cheap. Only the "could not run"
 * notice needs somebody to have asked.
 */
export function isUsCompanyByCountry(
  company: JurisdictionCompany | null | undefined,
): boolean {
  return code(company?.country) === US_COUNTRY_CODE;
}

/**
 * Why the company was, or was not, treated as American — in words.
 *
 * The same contract as `australianBasis`: a wrong-jurisdiction match must never
 * be silent, and the review's item 6 asks for this sentence on the panel. The
 * US-only extra is the third branch: "reports in USD" is the column's default,
 * and a basis line that did not say so would read like an answer somebody gave.
 */
export function usBasis(company: JurisdictionCompany | null | undefined): string {
  const country = code(company?.country);
  if (country.length > 0) {
    if (country === US_COUNTRY_CODE) return "Based on this company being set to the United States.";
    const named = country === AU_COUNTRY_CODE ? "Australia" : country;
    return `Based on this company being set to ${named}, not the United States.`;
  }
  const currency = code(company?.currencyCode);
  if (currency === US_CURRENCY_CODE) {
    return (
      "Based on this company reporting in USD, which is also the default. " +
      "Set the country in Settings to make this certain."
    );
  }
  return currency.length > 0
    ? `Based on this company reporting in ${currency} rather than USD.`
    : "Based on this company having no currency set.";
}
