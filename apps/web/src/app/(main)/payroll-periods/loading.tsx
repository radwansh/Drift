import { PageLoading } from "@/components/shared/loading-spinner";

/**
 * Review PR 12.6. Annual salaries and the Employee File had a loading state and
 * this route did not, so it showed nothing at all until its data arrived.
 *
 * The scanning drift strip, not a spinner (canvas board "Patterns").
 */
export default function PayrollPeriodsLoading() {
  return <PageLoading label="Loading payroll periods" />;
}
