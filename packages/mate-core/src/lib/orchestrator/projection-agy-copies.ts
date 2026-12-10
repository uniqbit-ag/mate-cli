import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  AGY_COMPANION_RULE_COPY,
  isPlaceableAgyCopyKey,
} from "../../runtime/runtime-document-manifest";
import { renderAgyCompanionRule } from "./agy-companion-rule";
import {
  copiesPresent,
  copySource,
  reconcileCopies,
  removeCopies,
  withdrawCopies,
  type CopySet,
  type CopySource,
} from "./projection-copies";
import type {
  ProjectionInput,
  ProjectionSelfRemoval,
  ProjectionWriteReport,
} from "./projection-types";

/**
 * Antigravity CLI reads rules and workspace skills only from the launch folder
 * up to the repository root, so the wrap copies the companion's skills into
 * the Working Repository's `.agents/skills/` and renders its rule beside them.
 */

const AGENTS_DIR = ".agents";
const SKILLS_DIR = "skills";
const SKIPPED_NAMES = new Set(["node_modules", ".DS_Store"]);

const AGY_COPIES: CopySet = { runtime: "agy", isPlaceable: isPlaceableAgyCopyKey };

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
    const absolute = path.join(dir, entry.name);
    const rel = `${relative}/${entry.name}`;
    // Links are skipped: a link out of the companion would copy whatever it names.
    const stat = await fs.lstat(absolute).catch(() => null);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await walk(absolute, rel, into);
      continue;
    }
    // A file loose in `skills/` is no skill; agy reads `skills/<name>/` only.
    if (relative === `${AGENTS_DIR}/${SKILLS_DIR}`) continue;
    if (!stat.isFile()) continue;
    into.set(rel, copySource(absolute, await fs.readFile(absolute)));
  }
}

async function agySources(input: ProjectionInput & { companionPath: string }) {
  const sources = new Map<string, CopySource>();
  await walk(
    path.join(input.companionPath, AGENTS_DIR, SKILLS_DIR),
    `${AGENTS_DIR}/${SKILLS_DIR}`,
    sources,
  );
  const repository = input.repository ?? {
    id: path.basename(path.resolve(input.repoPath)),
    path: input.repoPath,
  };
  const rule = renderAgyCompanionRule({
    companionPath: input.companionPath,
    repository,
    capabilities: input.config?.capabilities ?? [],
    allowedAgents: input.config?.allowedAgents ?? [],
  });
  sources.set(
    AGY_COMPANION_RULE_COPY,
    copySource(path.join(input.companionPath, "AGENTS.md"), Buffer.from(rule, "utf8")),
  );
  return sources;
}

/** Writes the companion rule and skill copies; an unowned path is never touched. */
export async function reconcileAgyCopies(
  input: ProjectionInput & { companionPath: string },
): Promise<ProjectionWriteReport> {
  return reconcileCopies(AGY_COPIES, input.repoPath, await agySources(input));
}

/** A companion without `agy` leaves a repository it never wrapped for `agy` untouched. */
export async function withdrawAgyCopies(repoPath: string): Promise<ProjectionWriteReport> {
  if (!(await copiesPresent(AGY_COPIES, repoPath))) {
    return { state: "current", changed: { written: [], removed: [] } };
  }
  return withdrawCopies(AGY_COPIES, repoPath);
}

/** Nothing recorded is nothing to remove: the shared exclude block is OpenCode's entry to report. */
export async function removeAgyCopies(repoPath: string): Promise<ProjectionSelfRemoval> {
  if (!(await copiesPresent(AGY_COPIES, repoPath))) return "absent";
  return removeCopies(AGY_COPIES, repoPath);
}

export async function agyCopiesPresent(repoPath: string): Promise<boolean> {
  return copiesPresent(AGY_COPIES, repoPath);
}
