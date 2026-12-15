"use client";

import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { Button, Notice } from "@/components/cv";

/**
 * Review PR 12.6. Without this file a thrown error surfaces as the root
 * boundary, which replaces the whole shell — sidebar included — for what is one
 * screen failing. Annual salaries and the Employee File had one; this route did
 * not.
 *
 * A `Notice tone="danger"`, which renders `role="alert"`, so the failure is
 * announced rather than only drawn. The action sits in the body rather than the
 * Notice's `action` slot, which is `flex-none` and would squeeze the message at
 * phone widths.
 *
 * `error.message` is **not** printed. A schema drift reaches the page's own
 * `{error.message}` render already translated by `server/schema-drift.ts`; an
 * error that escapes to this boundary has no such guarantee, and printing it
 * put raw internals in front of the user on the annual page. The detail goes to
 * the console for whoever is debugging.
 */
export default function PayrollPeriodsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("Payroll periods error:", error);
  }, [error]);

  return (
    <Notice tone="danger" title="Could not load your payroll periods">
      <p>Something went wrong while listing the periods you have uploaded. Trying again usually works.</p>
      {error.digest && (
        /* A div, not a <p>: Notice zeroes the margin of every <p> it holds. */
        <div className="mt-1 break-words font-cv-mono text-xs leading-4 text-cv-ink-subtle">
          Reference: {error.digest}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          icon={<RefreshCw aria-hidden="true" />}
          onClick={reset}
        >
          Try again
        </Button>
      </div>
    </Notice>
  );
}
