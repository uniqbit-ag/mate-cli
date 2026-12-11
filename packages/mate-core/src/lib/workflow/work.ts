import path from "node:path";

import { errorMessage } from "../../runtime/error-message";
import { changeNames, locate } from "../change-layout";
import { fixedPathProblem, readDeliveryRecord, recordStep } from "../delivery/record";
import type { ArtifactType } from "../delivery/staging/artifact-type";
import { describeWorkflowProblems, submitArtifactType } from "../delivery/staging/registry";
import {
  DEFAULT_PATH,
  pathNames,
  readWorkflows,
  workflowOf,
  type Workflow,
  type WorkflowPaths,
} from "./declaration";
import type { PathProgress, PathSubject } from "./position";

/**
 * The work a companion's Delivery Paths place: today the change folders of every artifact type a
 * path's submit handles, each on the path its record names. Callers of the Path Position (`mate workflow`, the turn hooks, Studio, submit's
 * stage warnings) reach work only here and never see a folder, so a source of work that is not a
 * change folder changes this module alone.
 */

/** A piece of work as the Path Position reads it. */
export interface WorkInput {
  progress: PathProgress;
  subject: PathSubject & { name: string };
}

export interface WorkInputOptions {
  /** Whether its plan validates; only a validation run can say, so true by default. */
  valid?: boolean;
}

/** A piece of work that exists. */
export interface WorkItem {
  name: string;
  /** The path it follows: its recorded one, else the one asked for, else `default`. */
  path: string;
  workflow: Workflow;
  /**
   * Its Path Position input: its recorded steps and state, its plan when its type has one, the
   * artifacts a review can name (companion-relative) and its unmerged branches. Throws on a
   * record that cannot be read.
   */
  input(options?: WorkInputOptions): Promise<WorkInput>;
  /**
   * Records `skill` as a finished step of `stage`, and the path asked for when the record names
   * none; a step already recorded changes nothing.
   */
  recordStep(stage: string, skill: string): Promise<void>;
}

/** Why work was not found; `absent` when no folder holds it. */
export interface WorkProblem {
  problem: string;
  absent?: true;
}

export interface FindOptions {
  /** The path asked for, which the work follows unless its record names one. */
  workflow?: string;
}

export interface Work {
  /** The names of the work that exists, sorted. */
  names(): Promise<string[]>;
  /**
   * The named work; else the problem naming where it was expected and the work that exists, or
   * the path it records that does not hold it.
   */
  find(name: string, options?: FindOptions): Promise<WorkItem | WorkProblem>;
}

export interface WorkOptions {
  /** Where the change folders live; the companion by default, an OpenSpec store elsewhere. */
  root?: string;
}

/** A companion with one path. */
export const onePath = (workflow: Workflow): WorkflowPaths => ({
  default: workflow,
  named: new Map(),
});

/**
 * The companions of `linked`, other than `inUse`, that hold `name` as active work. Each is read
 * through its own workflow; one whose workflow cannot be read, or that has none, is skipped.
 */
export async function findChangeInLinkedCompanions(
  linked: string[],
  name: string,
  inUse: string,
): Promise<string[]> {
  const others = linked.filter((companion) => path.resolve(companion) !== path.resolve(inUse));
  const held = await Promise.all(
    others.map(async (companion) => {
      try {
        const verdict = readWorkflows(companion);
        if (!verdict.ok || verdict.paths === null) return false;
        return !("problem" in (await openWork(companion, verdict.paths).find(name)));
      } catch {
        return false;
      }
    }),
  );
  return others.filter((_, index) => held[index]);
}

/** The types every path's submit handles, the default path's first. */
export function submitTypes(paths: WorkflowPaths): ArtifactType[] {
  const types = new Map<string, ArtifactType>();
  for (const workflow of [paths.default, ...paths.named.values()]) {
    const type = submitArtifactType(workflow);
    if (!types.has(type.name)) types.set(type.name, type);
  }
  return [...types.values()];
}

/**
 * The active work of path `name`'s submit type (`default` when absent); none without a workflow.
 * Throws on an invalid declaration or an unknown path.
 */
export async function pathChanges(companionPath: string, name?: string): Promise<string[]> {
  const verdict = readWorkflows(companionPath);
  if (!verdict.ok) throw new Error(describeWorkflowProblems(verdict.file, verdict.problems));
  if (verdict.paths === null) return [];
  const workflow = workflowOf(verdict.paths, name);
  if (!workflow) {
    throw new Error(`unknown path ${name}; the paths are ${pathNames(verdict.paths).join(", ")}`);
  }
  return openWork(companionPath, onePath(workflow)).names();
}

/** The work of the companion at `companionPath`, whose Delivery Paths are `paths`. */
export function openWork(
  companionPath: string,
  paths: WorkflowPaths,
  options: WorkOptions = {},
): Work {
  const types = submitTypes(paths);
  const root = options.root ?? companionPath;
  const names = async () =>
    [
      ...new Set((await Promise.all(types.map((type) => changeNames(root, type)))).flat()),
    ].toSorted();
  const known = pathNames(paths).join(", ");

  const item = (
    name: string,
    dir: string,
    type: ArtifactType,
    pathName: string,
    asked: string | undefined,
  ): WorkItem => ({
    name,
    path: pathName,
    workflow: workflowOf(paths, pathName)!,
    recordStep: (stage, skill) => recordStep(dir, name, stage, skill, asked),
    async input({ valid = true } = {}) {
      const [record, plan, reviews] = await Promise.all([
        readDeliveryRecord(dir),
        type.plan?.(dir),
        type.reviews?.(dir) ?? [],
      ]);
      const progress: PathProgress = {
        steps: record?.stages ?? {},
        ...(record?.state ? { state: record.state } : {}),
        ...(plan ? { plan: { valid, ...plan } } : {}),
      };
      const folder = path.relative(companionPath, dir).split(path.sep).join("/");
      const deliveries = record?.deliveries.filter((entry) => entry.branch !== undefined) ?? [];
      return {
        progress,
        subject: {
          name,
          artifacts: reviews.map((review) => ({ id: review.id, path: `${folder}/${review.file}` })),
          unmerged: deliveries
            .filter((entry) => entry.merge?.state !== "merged")
            .map((entry) =>
              deliveries.length > 1 ? `${entry.branch} (${entry.repository})` : entry.branch!,
            ),
        },
      };
    },
  });

  /** The work in `dir`, a `type` change, on its path; or why it is on none. */
  async function onPath(
    name: string,
    dir: string,
    type: ArtifactType,
    asked: string | undefined,
  ): Promise<WorkItem | WorkProblem> {
    let recorded: string | undefined;
    try {
      recorded = (await readDeliveryRecord(dir))?.workflow;
    } catch (error) {
      return { problem: errorMessage(error) };
    }
    if (recorded !== undefined && asked !== undefined && asked !== recorded) {
      return { problem: fixedPathProblem(name, recorded) };
    }
    const pathName = recorded ?? asked ?? DEFAULT_PATH;
    const workflow = workflowOf(paths, pathName);
    if (!workflow) {
      return {
        problem: `${name} follows ${pathName}, which the companion does not declare; the paths are ${known}.`,
      };
    }
    const submits = submitArtifactType(workflow).name;
    if (submits !== type.name) {
      return {
        problem: `${name} is a change of type ${type.name}, but its path ${pathName} submits ${submits}; the paths are ${known}.`,
      };
    }
    return item(name, dir, type, pathName, asked);
  }

  return {
    names,
    async find(name, { workflow: asked } = {}) {
      for (const type of types) {
        const found = await locate(root, type, name);
        if (found && "dir" in found && !found.archived) return onPath(name, found.dir, type, asked);
      }
      const existing = await names();
      const where = types.map((type) => `${type.source}/${name}/`).join(" or ");
      const listed =
        existing.length > 0 ? `; the changes are ${existing.join(", ")}` : "; there are no changes";
      return { problem: `${name} has no change folder at ${where}${listed}.`, absent: true };
    },
  };
}
