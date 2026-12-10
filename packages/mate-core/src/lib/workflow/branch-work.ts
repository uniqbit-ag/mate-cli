import { changeNameOf } from "../change-layout";
import { sameRepository, type DeliveryRecord } from "../delivery/record";
import { pullRequestCreateUrl, type RemoteRepo } from "../delivery/remote";
import { readWorksets } from "../workset/record";
import type { Workflow } from "./declaration";
import { openWork } from "./work";

export interface BranchStep {
  stage: string;
  skill: string;
  models: string[];
}

export interface BranchChange {
  name: string;
  state: "active" | "submitted";
  /** In the order of the Delivery Path's stages, then in the order they were recorded. */
  steps: BranchStep[];
}

export interface BranchWork {
  /** Where a person creates the branch's pull request; null for a host Mate builds no link for. */
  createUrl: string | null;
  /** The id of the Workset record that names the changes; null without exactly one. */
  workset: string | null;
  ticket: string | null;
  changes: BranchChange[];
}

function stepsInPathOrder(workflow: Workflow, record: DeliveryRecord): BranchStep[] {
  const recorded = record.stages ?? {};
  const stages = new Set([...workflow.stages.map((stage) => stage.id), ...Object.keys(recorded)]);
  return [...stages].flatMap((stage) =>
    (recorded[stage] ?? []).map((skill) => ({
      stage,
      skill,
      models: [...(record.models?.[stage]?.[skill] ?? [])],
    })),
  );
}

/**
 * The active and submitted changes whose Delivery Record names `branch` for `repository`, with
 * the Workset record that names them, and the link that creates the branch's pull request on
 * `remote`. Throws on a record that cannot be read.
 */
export async function readBranchWork(
  companionPath: string,
  workflow: Workflow,
  repository: string,
  branch: string,
  remote: RemoteRepo | null,
): Promise<BranchWork> {
  const work = openWork(companionPath, workflow);
  const [read, { worksets }] = await Promise.all([
    Promise.all(
      (await work.names()).map(async (name): Promise<BranchChange | null> => {
        const found = await work.find(name);
        if ("problem" in found) return null;
        const record = await found.deliveryRecord();
        const delivered = record?.deliveries.some(
          (entry) => entry.branch === branch && sameRepository(entry.repository, repository),
        );
        if (!record || !delivered || record.state === "dropped") return null;
        return {
          name,
          state: record.state ?? "active",
          steps: stepsInPathOrder(workflow, record),
        };
      }),
    ),
    readWorksets(companionPath),
  ]);
  const changes = read.filter((change) => change !== null);
  const names = new Set(changes.map((change) => change.name));
  const holders = worksets.filter((record) =>
    record.changes.some((entry) => names.has(changeNameOf(entry))),
  );
  const record = holders.length === 1 ? holders[0] : undefined;
  return {
    createUrl: remote ? pullRequestCreateUrl(remote, branch) : null,
    workset: record?.id ?? null,
    ticket: record?.ticket ?? null,
    changes,
  };
}
