import type { StudioCompanionPayload } from "@uniqbit/mate-core/studio";
import { Warnings } from "../warnings";
import { Changes } from "./changes";

interface DashboardProps {
  payload: Pick<StudioCompanionPayload, "changes" | "warnings" | "submitted"> &
    Partial<Pick<StudioCompanionPayload, "workflow" | "noWorkflow" | "paths">>;
  selected?: string;
  companion?: string;
}

export function Dashboard({ payload, selected, companion }: DashboardProps) {
  return (
    <>
      <Warnings warnings={payload.warnings} />
      <Changes
        changes={payload.changes}
        submitted={payload.submitted}
        selected={selected}
        companion={companion}
        workflow={payload.workflow ?? null}
        {...(payload.paths ? { paths: payload.paths } : {})}
      />
    </>
  );
}
