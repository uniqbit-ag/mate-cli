import fs from "node:fs/promises";
import path from "node:path";

import { errnoCode } from "../../runtime/errno";
import { isWithin, physicalPath } from "../../runtime/physical-path";
import { readRecordedPath, type DeliveryRecord } from "../delivery/record";
import { DEFAULT_PATH, NAME } from "../workflow/declaration";
import { onePath, openWork, type WorkProblem } from "../workflow/work";
import { pathNameOf, submitsOpenSpec, workflowOfEntry, type WorkflowEntry } from "./entry";

export interface WorkItemProgress {
  /** The recorded steps by stage id, in the order they were recorded. */
  steps: Readonly<Record<string, readonly string[]>>;
  /** The state its Delivery Record holds; absent before one is written. */
  state?: DeliveryRecord["state"];
  /** The reviewable files in review order, companion-relative; one may not be written yet. */
  files: Array<{ id: string; path: string }>;
}

export interface WorkspaceWorkItem {
  name: string;
  /** Reads the item from disk on every call. Throws on a Delivery Record that cannot be read. */
  read(): Promise<WorkItemProgress>;
  /**
   * Records `skill` as a finished step of `stage` in the item's Delivery Record. A step already
   * recorded changes nothing.
   */
  recordStep(stage: string, skill: string, models?: readonly string[]): Promise<void>;
}

export interface FindWorkItemOptions {
  /**
   * Takes an item that records no path as one of this entry's path; the first step recorded then
   * records the path. Without it such an item belongs to the default path alone.
   */
  adopt?: boolean;
}

export interface WorkItems {
  /** The names of the entry's active work items, sorted. */
  names(): Promise<string[]>;
  find(name: string, options?: FindWorkItemOptions): Promise<WorkspaceWorkItem | WorkProblem>;
}

/** The active work items of `entry` in the companion. */
export function openWorkItems(companionPath: string, entry: WorkflowEntry): WorkItems {
  const workflow = workflowOfEntry(entry);
  const pathName = pathNameOf(entry);
  const paths = onePath(workflow);
  if (pathName !== DEFAULT_PATH) paths.named.set(pathName, workflow);
  const work = openWork(companionPath, paths);

  /** An item whose record cannot be read counts to the default path, so that one entry lists it. */
  const pathOf = async (name: string): Promise<string> => {
    const dir = path.join(companionPath, ...entry.itemFolder.split("/"), name);
    return (await readRecordedPath(dir).catch(() => undefined)) ?? DEFAULT_PATH;
  };

  return {
    async names() {
      const names = await work.names();
      if (entry.mode === "workspace") return names;
      const followed = await Promise.all(names.map(pathOf));
      return names.filter((_, index) => followed[index] === pathName);
    },
    async find(name, { adopt = false } = {}) {
      const item = await work.find(name, { workflow: pathName });
      if ("problem" in item) return item;
      if (!adopt && pathName !== DEFAULT_PATH && item.recordedPath === undefined) {
        return { problem: `${name} records no path, so it follows the default path.` };
      }
      return {
        name,
        async read() {
          const { progress, subject } = await item.input();
          return {
            steps: progress.steps,
            ...(progress.state === undefined ? {} : { state: progress.state }),
            files: [...(subject.artifacts ?? [])],
          };
        },
        recordStep: item.recordStep,
      };
    },
  };
}

export interface CreatedWorkItem {
  name: string;
  /** Absolute path of the new folder. */
  dir: string;
  /** Companion-relative path of the new folder. */
  relativeDir: string;
  /** Companion-relative paths of the files written. */
  files: string[];
}

interface InitialFile {
  file: string;
  content: string;
}

function checkedFiles(initialFiles: Readonly<Record<string, string>>): InitialFile[] {
  const files = Object.entries(initialFiles).map(([name, content]) => {
    const file = name.replaceAll("\\", "/").replace(/^\/+/, "");
    if (
      file.includes("\0") ||
      file.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      throw new Error(`Invalid initial file path \`${name}\`.`);
    }
    return { file, content };
  });
  for (const [index, { file }] of files.entries()) {
    const clash = files.some(
      (other, at) => at !== index && (other.file === file || other.file.startsWith(`${file}/`)),
    );
    if (clash) throw new Error(`Invalid initial file path \`${file}\`: another file needs it.`);
  }
  return files;
}

/**
 * Creates the folder of a new work item with its first files, whose names are relative to that
 * folder. Refuses `openspec`, whose changes OpenSpec creates, a name or file name that is not
 * plain, an existing item, and a folder or file that resolves outside, also through a link. A
 * refusal leaves no item folder behind.
 */
export async function createWorkItem(
  companionPath: string,
  entry: WorkflowEntry,
  name: string,
  initialFiles: Readonly<Record<string, string>> = {},
): Promise<CreatedWorkItem> {
  if (!NAME.test(name)) {
    throw new Error(
      `Invalid work item name \`${name}\`: use lower-case letters, digits, and hyphens.`,
    );
  }
  if (submitsOpenSpec(entry)) {
    throw new Error(
      "OpenSpec changes are scaffolded by OpenSpec (`openspec new change`), not by createWorkItem.",
    );
  }
  const files = checkedFiles(initialFiles);

  const root = physicalPath(path.resolve(companionPath));
  const relativeDir = `${entry.itemFolder}/${name}`;
  const parent = path.join(companionPath, ...entry.itemFolder.split("/"));
  const dir = path.join(parent, name);
  const refuseOutside = () => {
    if (!isWithin(physicalPath(parent), root) || !isWithin(physicalPath(dir), root)) {
      throw new Error(`${relativeDir} resolves outside the companion.`);
    }
  };

  refuseOutside();
  await fs.mkdir(parent, { recursive: true });
  refuseOutside();
  try {
    await fs.mkdir(dir);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
    throw new Error(`Work item \`${name}\` already exists at ${relativeDir}.`, { cause: error });
  }

  try {
    const itemRoot = physicalPath(dir);
    for (const { file, content } of files) {
      const target = path.join(dir, ...file.split("/"));
      if (!isWithin(physicalPath(target), itemRoot)) {
        throw new Error(`Initial file \`${file}\` resolves outside ${relativeDir}.`);
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, { encoding: "utf8", flag: "wx" });
    }
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { name, dir, relativeDir, files: files.map(({ file }) => `${relativeDir}/${file}`) };
}
