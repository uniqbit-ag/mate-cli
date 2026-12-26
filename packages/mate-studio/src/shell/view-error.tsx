import { ErrorComponent, type ErrorComponentProps } from "@tanstack/react-router";
import { connectionStateOf } from "@uniqbit/mate-core/studio";

import { isFailedCodeLoad } from "../lib/stale-build";
import { ErrorCard } from "./companion-error";

export function ViewError(props: ErrorComponentProps) {
  if (!isFailedCodeLoad(props.error) && connectionStateOf(props.error) !== "restart") {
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
