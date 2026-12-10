import fs from "node:fs/promises";
import path from "node:path";

import { changeNames, locate } from "../change-layout";
import { readDeliveryRecord, recordStep } from "../delivery/record";
import { submitArtifactType, submitsOpenSpec } from "../delivery/staging/registry";
import { isWithin, physicalPath } from "../../runtime/physical-path";
import { readWorkflow, type Workflow } from "./declaration";
import type { PathProgress, PathSubject } from "./position";

/**
 * The work a companion's Delivery Path places: today the change folders of the artifact type its
 * submit handles. Callers of the Path Position (`mate workflow`, the turn hooks, Studio, submit's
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
  /**
   * Its Path Position input: its recorded steps and state, its plan when its type has one, the
   * artifacts a review can name (companion-relative) and its unmerged branches. Throws on a
   * record that cannot be read.
   */
  input(options?: WorkInputOptions): Promise<WorkInput>;
  /** Records `skill` as a finished step of `stage`; a step already recorded changes nothing. */
  recordStep(stage: string, skill: string): Promise<void>;
}

export interface Work {
  /** The names of the work that exists, sorted. */
  names(): Promise<string[]>;
  /** The named work; else the problem naming where it was expected and the work that exists. */
  find(name: string): Promise<WorkItem | { problem: string }>;
}

export interface WorkOptions {
  /** Where the change folders live; the companion by default, an OpenSpec store elsewhere. */
  root?: string;
}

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
        const verdict = readWorkflow(companion);
        if (!verdict.ok || verdict.workflow === null) return false;
        return !("problem" in (await openWork(companion, verdict.workflow).find(name)));
      } catch {
        return false;
      }
    }),
  );
  return others.filter((_, index) => held[index]);
}

/** The work of `workflow`'s companion at `companionPath`. */
export function openWork(
  companionPath: string,
  workflow: Workflow,
  options: WorkOptions = {},
): Work {
  const type = submitArtifactType(workflow);
  const root = options.root ?? companionPath;
  const names = () => changeNames(root, type);

  const item = (name: string, dir: string): WorkItem => ({
    name,
    recordStep: (stage, skill) => recordStep(dir, name, stage, skill),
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

  return {
    names,
    async find(name) {
      const found = await locate(root, type, name);
      if (found && "dir" in found && !found.archived) return item(name, found.dir);
      const existing = await names();
      const known =
        existing.length > 0 ? `; the changes are ${existing.join(", ")}` : "; there are no changes";
      return {
        problem: `${name} has no change folder at ${type.source}/${name}/${known}.`,
      };
    },
  };
}

const WORK_ITEM_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface CreateWorkItemResult {
  name: string;
  dir: string;
  relativeDir: string;
  files: string[];
}

/**
 * Creates a new work-item folder for `workflow` inside `companionPath` (workspace workflows and
 * delivery workflows with a declared type; never OpenSpec) and writes optional initial files in it.
 */
export async function createWorkItem(
  companionPath: string,
  workflow: Workflow,
  name: string,
  initialFiles: Record<string, string> = {},
  options: WorkOptions = {},
): Promise<CreateWorkItemResult> {
  if (name.includes("\0") || !WORK_ITEM_NAME.test(name)) {
    throw new Error(
      `Invalid work item name \`${name}\`: use lower-case letters, digits, and hyphens.`,
    );
  }
  if (submitsOpenSpec(workflow)) {
    throw new Error(
      "OpenSpec changes are scaffolded by OpenSpec (`openspec new change`), not by createWorkItem.",
    );
  }
  const files = Object.entries(initialFiles).map(([relFile, content]) => {
    const clean = relFile.replaceAll("\\", "/").replace(/^\/+/, "");
    if (
      !clean ||
      clean.includes("\0") ||
      clean.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      throw new Error(`Invalid initial file path \`${relFile}\`.`);
    }
    return { clean, content };
  });

  const type = submitArtifactType(workflow);
  const root = options.root ?? companionPath;
  const rootReal = physicalPath(path.resolve(root));
  const relativeDir = `${type.source}/${name}`;
  const sourceDir = path.join(root, ...type.source.split("/"));
  const dir = path.join(sourceDir, name);
  const escapes = () =>
    !isWithin(physicalPath(sourceDir), rootReal) || !isWithin(physicalPath(dir), rootReal);

  // Checked before and after creating the parents: a linked `source` must not lead outside.
  if (escapes()) throw new Error(`${relativeDir} resolves outside the companion.`);
  await fs.mkdir(sourceDir, { recursive: true });
  if (escapes()) throw new Error(`${relativeDir} resolves outside the companion.`);
  try {
    await fs.mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Work item \`${name}\` already exists at ${relativeDir}.`, {
        cause: error,
      });
    }
    throw error;
  }

  const dirReal = physicalPath(dir);
  const written: string[] = [];
  for (const { clean, content } of files) {
    const target = path.join(dir, ...clean.split("/"));
    if (!isWithin(physicalPath(target), dirReal)) {
      throw new Error(`Initial file \`${clean}\` resolves outside ${relativeDir}.`);
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
    written.push(`${relativeDir}/${clean}`);
  }

  return { name, dir, relativeDir, files: written };
}
