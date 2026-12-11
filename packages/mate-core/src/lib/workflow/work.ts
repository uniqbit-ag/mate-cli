import path from "node:path";

import { companionGit, LITERAL_PATHSPECS } from "../../runtime/companion-git";
import { isSubmittedName } from "../../runtime/pending-records";
import { changeNames, locate } from "../change-layout";
import { readDeliveryRecord, recordStep, type DeliveryRecord } from "../delivery/record";
import { submitArtifactType } from "../delivery/staging/registry";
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
   * artifacts a review can name (companion-relative), its unmerged branches and whether one
   * awaits a pull request. Throws on a
   * record that cannot be read.
   */
  input(options?: WorkInputOptions): Promise<WorkInput>;
  /** Its Delivery Record; null without one. Throws on a record that cannot be read. */
  deliveryRecord(): Promise<DeliveryRecord | null>;
  /**
   * Where `ref` of the companion holds it: its folder, companion-relative, and the commit of
   * `ref` that last changed the folder. Null when `ref` does not hold it. Local Git only.
   */
  heldAt(ref: string): Promise<{ commit: string; folder: string } | null>;
  /**
   * Records `skill` as a finished step of `stage`, with the `models` that ran it; a step
   * already recorded changes nothing.
   */
  recordStep(stage: string, skill: string, models?: readonly string[]): Promise<void>;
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

const HELD_BUDGET_MS = 5_000;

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
    recordStep: (stage, skill, models) => recordStep(dir, name, stage, skill, models),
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
            .filter((entry) => entry.merge?.state !== "merged" && entry.branchDeleted !== true)
            .map((entry) =>
              deliveries.length > 1 ? `${entry.branch} (${entry.repository})` : entry.branch!,
            ),
          pullRequest: deliveries.some(
            (entry) =>
              entry.merge?.state !== "merged" &&
              entry.direct !== true &&
              entry.branchDeleted !== true,
          ),
        },
      };
    },
    deliveryRecord: () => readDeliveryRecord(dir),
    async heldAt(ref) {
      if (!isSubmittedName(name)) return null;
      const folder = path.relative(companionPath, dir).split(path.sep).join("/");
      const git = companionGit(companionPath, { prompt: "never", budgetMs: HELD_BUDGET_MS });
      const held = await git.run(["cat-file", "-e", `${ref}:${folder}`]);
      if (held.status !== 0) return null;
      const log = await git.run([
        ...LITERAL_PATHSPECS,
        "log",
        "-1",
        "--format=%H",
        "--end-of-options",
        ref,
        "--",
        folder,
      ]);
      const commit = log.stdout.trim();
      return log.status === 0 && commit ? { commit, folder } : null;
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
