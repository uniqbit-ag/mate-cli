import { useState } from "react";

import {
  type StudioChange,
  type StudioCompanionPayload,
  type StudioPath,
  type Workflow as DeliveryWorkflow,
} from "@uniqbit/mate-core/studio";

import { changePath, changeStep } from "../overview/change-group";
import { Warnings } from "../warnings";
import { DeliveryPathView, type StageChanges, type StageCounts } from "./delivery-path";
import { reviewNode } from "./steps";

interface WorkflowProps {
  payload: Pick<StudioCompanionPayload, "skills" | "topology" | "warnings"> &
    Partial<Pick<StudioCompanionPayload, "workflow" | "workflowProblems" | "noWorkflow" | "paths">>;
  /** The companion's active changes, placed on the graph at the stage the Overview names. */
  changes?: StudioChange[];
}

const DEFAULT_PATH = "default";

/** The changes at each stage a change can be at, in path order, as the Overview places them. */
function stagesOf(
  changes: StudioChange[],
  workflow: DeliveryWorkflow,
): {
  counts: StageCounts;
  byStage: StageChanges[];
} {
  const at = changes.map((change) => ({
    name: change.name,
    stage: changeStep(change, workflow).stageId,
  }));
  const byStage: StageChanges[] = changePath(workflow).map((stage) => ({
    node: stage.kind === "review" ? reviewNode(stage.id) : stage.id,
    label: stage.label,
    changes: at.flatMap((change) => (change.stage === stage.id ? [change.name] : [])),
  }));
  const counts: StageCounts = {};
  for (const stage of byStage)
    if (stage.changes.length > 0) counts[stage.node] = stage.changes.length;
  return { counts, byStage };
}

const NO_CHANGES: StudioChange[] = [];
const NO_PATHS: StudioPath[] = [];

function PathSelector({
  paths,
  value,
  onChange,
}: {
  paths: StudioPath[];
  value: string;
  onChange: (name: string) => void;
}) {
  return (
    <label className="mb-4 flex items-center gap-2 text-xs text-muted">
      Delivery Path
      <select
        className="h-8 rounded-control border border-rule bg-page px-2 text-sm text-text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {paths.map((entry) => (
          <option key={entry.name} value={entry.name}>
            {entry.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Workflow({ payload, changes = NO_CHANGES }: WorkflowProps) {
  const paths = payload.paths ?? NO_PATHS;
  const [chosen, setChosen] = useState(DEFAULT_PATH);
  const selected = paths.find((entry) => entry.name === chosen);
  const workflow = selected?.workflow ?? payload.workflow;
  if (!workflow) {
    return (
      <>
        <Warnings warnings={payload.warnings} />
        <p className="m-0 rounded-card border border-dashed border-rule px-6 py-7 text-muted">
          This companion has no Delivery Path to show.
        </p>
      </>
    );
  }
  const name = selected?.name ?? DEFAULT_PATH;
  const onPath = changes.filter((change) => (change.workflow ?? DEFAULT_PATH) === name);
  // An invalid declaration comes with the built-in path; the warning above names its problems.
  const { counts, byStage } = stagesOf(onPath, workflow);
  return (
    <>
      <Warnings warnings={payload.warnings} />
      {paths.length > 1 ? <PathSelector paths={paths} value={name} onChange={setChosen} /> : null}
      <div className="workflow-view">
        <DeliveryPathView
          payload={{ ...payload, workflow }}
          counts={counts}
          changesByStage={byStage}
        />
      </div>
    </>
  );
}
