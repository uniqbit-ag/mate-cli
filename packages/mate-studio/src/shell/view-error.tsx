import { ErrorComponent, type ErrorComponentProps } from "@tanstack/react-router";

import { isFailedCodeLoad, isRestartAnswer } from "../lib/stale-build";
import { ErrorCard } from "./companion-error";

export function ViewError(props: ErrorComponentProps) {
  if (!isFailedCodeLoad(props.error) && !isRestartAnswer(props.error)) {
    return <ErrorComponent {...props} />;
  }
  return (
    <ErrorCard title="Restart Studio" role="alert">
      <p className="m-0 text-sm">
        Studio could not load this view, for example because its files changed on disk. Restart
        Studio, then reload.
      </p>
    </ErrorCard>
  );
}
