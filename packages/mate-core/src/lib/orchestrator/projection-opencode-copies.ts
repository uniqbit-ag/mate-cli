import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { isPlaceableCopyKey } from "../../runtime/runtime-document-manifest";
import {
  copiesPresent,
  copySource,
  reconcileCopies,
  removeCopies,
  withdrawCopies,
  type CopySet,
  type CopySource,
} from "./projection-copies";
import type { ProjectionSelfRemoval, ProjectionWriteReport } from "./projection-types";

/**
 * Copies the companion's `.opencode/` into the Working Repository's own
 * `.opencode/`, the one slot OpenCode reads beside the user's global config.
 * Regular files, not links: OpenCode does not live-reload a linked folder.
 * Mate touches only the files its manifest records as owned.
 */

const OPENCODE_DIR = ".opencode";
/** Files OpenCode writes itself: its install files stay on release, its secret files go. */
const OPENCODE_INSTALL_FILES = ["package.json", "package-lock.json", "bun.lock", ".gitignore"];
/** `service.json` holds OpenCode's server password. */
const OPENCODE_SECRET_FILES = ["service.json"];
const MERGED_INTO_WRAPPED_DOCUMENT = "opencode.json";
const SKIPPED_TOP_LEVEL = new Set([
  MERGED_INTO_WRAPPED_DOCUMENT,
  ...OPENCODE_INSTALL_FILES,
  ...OPENCODE_SECRET_FILES,
]);
const KEPT_ON_RELEASE = new Set(OPENCODE_INSTALL_FILES.map((name) => `${OPENCODE_DIR}/${name}`));
const SKIPPED_NAMES = new Set(["node_modules", ".DS_Store"]);

const OPENCODE_COPIES: CopySet = {
  runtime: "opencode",
  isPlaceable: isPlaceableCopyKey,
  keptOnRelease: KEPT_ON_RELEASE,
};

async function walk(dir: string, relative: string, into: Map<string, CopySource>): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (SKIPPED_NAMES.has(entry.name)) continue;
    if (relative === "" && SKIPPED_TOP_LEVEL.has(entry.name)) continue;
    const absolute = path.join(dir, entry.name);
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) {
      await walk(absolute, rel, into);
      continue;
    }
    if (!stat.isFile()) continue;
    into.set(`${OPENCODE_DIR}/${rel}`, copySource(absolute, await fs.readFile(absolute)));
  }
}

async function companionSources(companionPath: string): Promise<Map<string, CopySource>> {
  const sources = new Map<string, CopySource>();
  await walk(path.join(companionPath, OPENCODE_DIR), "", sources);
  return sources;
}

/** Adds, updates and deletes owned copies; an unowned path is never touched. */
export async function reconcileCompanionCopies(
  repoPath: string,
  companionPath: string,
): Promise<ProjectionWriteReport> {
  return reconcileCopies(OPENCODE_COPIES, repoPath, await companionSources(companionPath));
}

export async function withdrawCompanionCopies(repoPath: string): Promise<ProjectionWriteReport> {
  return withdrawCopies(OPENCODE_COPIES, repoPath);
}

export async function removeCompanionCopies(repoPath: string): Promise<ProjectionSelfRemoval> {
  return removeCopies(OPENCODE_COPIES, repoPath);
}

/** Whether any owned copy is recorded. */
export async function companionCopiesPresent(repoPath: string): Promise<boolean> {
  return copiesPresent(OPENCODE_COPIES, repoPath);
}
