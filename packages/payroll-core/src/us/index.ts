/**
 * **US payroll checks** (review PR 5), mirroring `../au/`.
 *
 * All of it is pure: no DB, no network, no framework. `rates.ts` and
 * `jurisdiction.ts` arrive with the statutory checks of 5.3; the first module
 * here needs neither, because an FLSA status is something the register itself
 * carries rather than something a country setting implies.
 */
export * from "./exempt-overtime";
