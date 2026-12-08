import { ErrorComponent, type ErrorComponentProps } from "@tanstack/react-router";

import { isFailedCodeLoad } from "../lib/stale-build";

/**
 * Stands in for a view that failed. A failed script already got TanStack's one reload, so a
 * code-load error here (a stylesheet, or the same failure again) only asks for the restart.
 */
export function ViewError(props: ErrorComponentProps) {
  if (!isFailedCodeLoad(props.error)) return <ErrorComponent {...props} />;
  return (
    <section
      role="alert"
      className="error mx-8 grid gap-1.5 rounded-card border border-[color-mix(in_srgb,var(--bad)_40%,var(--border))] bg-bad-soft px-5 py-4 max-sm:mx-4"
    >
      <h2 className="m-0 text-md font-semibold text-bad">Restart Studio</h2>
      <p className="m-0 text-sm">Studio's files changed on disk; restart Studio, then reload.</p>
    </section>
  );
}
