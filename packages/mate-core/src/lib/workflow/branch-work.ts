import { changeNameOf } from "../change-layout";
import { sameRepository } from "../delivery/record";
import { readWorksets } from "../workset/record";
import type { Workflow } from "./declaration";
import { openWork, type WorkInput } from "./work";

/** A recorded Step of a change. */
export interface BranchStep {
  stage: string;
  skill: string;
  /** Its Step Model as recorded; empty without one. */
  models: string[];
}

export interface BranchChange {
  name: string;
  state: "active" | "submitted";
  /** In the order of the Delivery Path's stages, then in the order they were recorded. */
  steps: BranchStep[];
}

/** The work one branch of a Working Repository delivers. */
export interface BranchWork {
  /** The id of the Workset record that names the changes; null without exactly one. */
  workset: string | null;
  /** The Ticket that record holds. */
  ticket: string | null;
  changes: BranchChange[];
}

/** A stage the workflow does not declare comes last, in record order. */
function stepsInPathOrder(
  workflow: Workflow,
  recorded: Readonly<Record<string, readonly string[]>>,
  models: WorkInput["models"],
): BranchStep[] {
  const stages = new Set([...workflow.stages.map((stage) => stage.id), ...Object.keys(recorded)]);
  return [...stages].flatMap((stage) =>
    (recorded[stage] ?? []).map((skill) => ({
      stage,
      skill,
      models: [...(models[stage]?.[skill] ?? [])],
    })),
  );
}

/**
 * The active and submitted changes whose Delivery Record names `branch` for `repository`, with
 * the Workset record that names them. Throws on a record that cannot be read.
 */
export async function readBranchWork(
  companionPath: string,
  workflow: Workflow,
  repository: string,
  branch: string,
): Promise<BranchWork> {
  const work = openWork(companionPath, workflow);
  const read = await Promise.all(
    (await work.names()).map(async (name): Promise<BranchChange | null> => {
      const found = await work.find(name);
      if ("problem" in found) return null;
      const { progress, branches, models } = await found.input();
      const delivered = branches.some(
        (entry) => entry.branch === branch && sameRepository(entry.repository, repository),
      );
      if (!delivered || progress.state === "dropped") return null;
      return {
        name,
        state: progress.state ?? "active",
        steps: stepsInPathOrder(workflow, progress.steps, models),
      };
    }),
  );
  const changes = read.filter((change) => change !== null);
  const names = new Set(changes.map((change) => change.name));
  const { worksets } = await readWorksets(companionPath);
  const holders = worksets.filter((record) =>
    record.changes.some((entry) => names.has(changeNameOf(entry))),
  );
  const record = holders.length === 1 ? holders[0] : undefined;
  return { workset: record?.id ?? null, ticket: record?.ticket ?? null, changes };
}
