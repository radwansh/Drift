/**
 * **US payroll checks** (review PR 5), mirroring `../au/`.
 *
 * All of it is pure: no DB, no network, no framework.
 *
 * `exempt-overtime.ts` (5.5) needs neither of the other two, because an FLSA
 * status is something the register itself carries rather than something a
 * country setting implies. `statutory.ts` (5.3) does need them, because it
 * states a figure about an employer's own withholding — the same reason the
 * Payday Super check is gated, and the reason `jurisdiction.ts` exists at all.
 */
export * from "./exempt-overtime";
export * from "./jurisdiction";
export * from "./retirement-match";
export * from "./rates";
export * from "./statutory";
