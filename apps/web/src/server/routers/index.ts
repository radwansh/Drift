import { router } from "../trpc";
import { authRouter } from "./auth";
import { payrollPeriodsRouter } from "./payroll-periods";
import { anomalyReviewsRouter } from "./anomaly-reviews";
import { comparisonsRouter } from "./comparisons";
import { employeesRouter } from "./employees";
import { employeeFileRouter } from "./employee-file";
import { columnMappingsRouter } from "./column-mappings";
import { exportsRouter } from "./exports";
import { integrationsRouter } from "./integrations";
import { settingsRouter } from "./settings";
import { aiRouter } from "./ai";
import { trialRouter } from "./trial";
import { annualRouter } from "./annual";
import { onboardingRouter } from "./onboarding";

export const appRouter = router({
  auth: authRouter,
  payrollPeriods: payrollPeriodsRouter,
  comparisons: comparisonsRouter,
  /** Review PR 12.3: a payroll manager's own notes on anomalies. */
  anomalyReviews: anomalyReviewsRouter,
  employees: employeesRouter,
  employeeFile: employeeFileRouter,
  columnMappings: columnMappingsRouter,
  exports: exportsRouter,
  integrations: integrationsRouter,
  settings: settingsRouter,
  ai: aiRouter,
  trial: trialRouter,
  annual: annualRouter,
  onboarding: onboardingRouter,
});

export type AppRouter = typeof appRouter;
