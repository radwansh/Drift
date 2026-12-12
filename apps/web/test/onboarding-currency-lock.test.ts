import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Step 3 of onboarding must submit the currency it displays.
 *
 * **There is no DOM here.** `apps/web/vitest.config.ts` sets
 * `environment: "node"` and the repo has no jsdom and no React testing
 * library, so this is a source assertion in the shape
 * `test/auth-loading-ui.test.ts` and `test/annual-ui.test.ts` already use.
 * What a source assertion can honestly cover is the structural property that
 * the bug was made of — that neither place deriving a currency from the
 * country can run while the currency is locked — and that is the whole of it.
 *
 * **The bug.** `onboarding-flow.tsx` derived the currency from the country in
 * two places, both gated on `state.stepsSaved < 3` and neither on
 * `state.currencyLocked`:
 *
 * - the `useState` initialiser, and
 * - the step 1 handler, after the country saves.
 *
 * `currencyLocked` means the company already has a ready payroll period, so
 * step 3 renders **read-only** from `state.currencyCode` — while the form
 * submitted the derived value. For a company whose stored currency differed
 * from its country's default, the step showed one currency and sent another,
 * and `onboarding.saveCurrency` refuses a change once payroll exists. The
 * result was a dead end with nothing on screen to correct: the panel is
 * read-only, so there was no control that could make the submitted value match
 * the displayed one.
 *
 * It could only ever bite a company that predates onboarding, because
 * `stepsSaved < 3` is true for exactly those — which is also the only group
 * that can already have payroll. The guard written to protect existing figures
 * fired against the one population it must never block.
 *
 * `saveCurrency` itself is correct and is deliberately left alone: refusing a
 * real currency change against uploaded payroll is the right answer. The fault
 * was the client sending a change nobody asked for.
 */

const SOURCE = path.resolve(
  import.meta.dirname,
  "../src/components/onboarding/onboarding-flow.tsx",
);

const source = fs.readFileSync(SOURCE, "utf8");

/** Call sites, not the import. */
const CALL_SITE = /defaultCurrencyForCountry\(\s*(?:state\.)?country\s*\)/g;

describe("the onboarding currency never diverges from what step 3 shows", () => {
  it("has call sites to guard", () => {
    // If this ever reaches 0 the assertions below would pass vacuously.
    expect(source.match(CALL_SITE)?.length ?? 0).toBeGreaterThan(0);
  });

  it("guards every country-derived currency on !state.currencyLocked", () => {
    const unguarded: string[] = [];

    for (const match of source.matchAll(CALL_SITE)) {
      const at = match.index ?? 0;
      // The guard sits in the conditional that wraps the call — the ternary's
      // test, or the `if` above it. 300 characters covers both as written and
      // keeps the window tight enough that an unrelated mention cannot satisfy
      // it.
      const before = source.slice(Math.max(0, at - 300), at);
      if (!before.includes("currencyLocked")) {
        const line = source.slice(0, at).split("\n").length;
        unguarded.push(`line ${line}: ${match[0]}`);
      }
    }

    expect(unguarded).toEqual([]);
  });

  it("renders the locked panel from the stored currency", () => {
    // The other half of the invariant: what the read-only step displays is
    // `state.currencyCode`, so guarding the derivations is what makes the
    // submitted value equal to it.
    expect(source).toContain("state.currencyLocked");
    expect(source).toMatch(/state\.currencyCode/);
  });
});
