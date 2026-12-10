import crypto from "node:crypto";
import { runtimesOfTrait } from "../../runtime/agent-runtimes";
import fs from "node:fs/promises";
import path from "node:path";

import { refusedDestinationWarning, repoDestination } from "../../runtime/repo-destination";
import {
  copies,
  readManifest,
  updateManifest,
  withCopies,
  type CopyRecord,
  type WrapRuntime,
} from "../../runtime/runtime-document-manifest";
import { writeAtomic } from "../../runtime/write-atomic";
import { pruneEmptyAncestors } from "../../tools/setup/utils";
import { reconcileWorkingRepoCopyExcludes } from "../../tools/setup/working-repo-local-state";
import {
  excludeRemovalReport,
  removalWithWarnings,
  type ProjectionSelfRemoval,
  type ProjectionWriteReport,
} from "./projection-types";

/**
 * Owned file copies a wrap places in a Working Repository for one runtime.
 * Mate touches only the files its manifest records as owned; a path the
 * repository holds itself shadows the copy and is never written.
 */

/** Runtimes whose copies share the per-file exclude block. */
const COPY_RUNTIMES: readonly WrapRuntime[] = runtimesOfTrait("projectionCopies");

export interface CopySource {
  /** Where the content comes from, named in warnings. */
  absolute: string;
  content: Buffer;
  sha256: string;
}

/** One runtime's copy set: which keys it may hold and which files outlive it. */
export interface CopySet {
  runtime: WrapRuntime;
  isPlaceable(relativePath: string): boolean;
  /** Owned files left on disk at release, losing only their record and exclude line. */
  keptOnRelease?: ReadonlySet<string>;
}

export function sha256(content: Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export function copySource(absolute: string, content: Buffer): CopySource {
  return { absolute, content, sha256: sha256(content) };
}

/** Inside the repository with no symlinked parent, or the warning that refuses it. */
function destination(
  set: CopySet,
  repoPath: string,
  relativePath: string,
): { path: string; root: string } | { warning: string } {
  if (!set.isPlaceable(relativePath)) {
    return { warning: refusedDestinationWarning(relativePath, "it is not a valid copy path") };
  }
  return repoDestination(repoPath, relativePath);
}

/** `null` when absent; a directory or other non-file reads as a foreign entry. */
async function readDestination(target: string): Promise<Buffer | "foreign" | null> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return null;
  if (!stat.isFile()) return "foreign";
  return fs.readFile(target);
}

async function writeCopy(target: string, content: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeAtomic(target, content);
}

/** The refusal warning when the copy may not be touched; it is then left as it is. */
async function deleteCopy(
  set: CopySet,
  repoPath: string,
  relativePath: string,
): Promise<string | null> {
  const target = destination(set, repoPath, relativePath);
  if ("warning" in target) return target.warning;
  await fs.rm(target.path, { force: true });
  await pruneEmptyAncestors(path.dirname(target.path), target.root);
  return null;
}

interface CopyPlan {
  write: Array<{ relativePath: string; target: string; source: CopySource; warning?: string }>;
  remove: string[];
  shadowed: Array<{ relativePath: string; source: CopySource }>;
  /** Refusal warnings; a refused copy is neither written nor deleted, and its record is dropped. */
  refused: string[];
  records: Record<string, CopyRecord>;
  previous: Record<string, CopyRecord>;
}

async function planCopies(
  set: CopySet,
  repoPath: string,
  sources: ReadonlyMap<string, CopySource>,
): Promise<CopyPlan> {
  const previous = copies(await readManifest(repoPath), set.runtime);
  const plan: CopyPlan = {
    write: [],
    remove: [],
    shadowed: [],
    refused: [],
    records: {},
    previous,
  };

  for (const [relativePath, source] of sources) {
    const owned = previous[relativePath];
    const target = destination(set, repoPath, relativePath);
    if ("warning" in target) {
      plan.refused.push(target.warning);
      continue;
    }
    const current = await readDestination(target.path);
    if (current === "foreign" || (!owned && current !== null)) {
      plan.shadowed.push({ relativePath, source });
      continue;
    }
    const currentSha = current === null ? null : sha256(current);
    const edited = owned !== undefined && currentSha !== null && currentSha !== owned.sha256;
    /** Local edit survives until its companion source changes. */
    const keepEdit = edited && source.sha256 === owned.sha256;
    if (currentSha !== source.sha256 && !keepEdit) {
      plan.write.push({
        relativePath,
        target: target.path,
        source,
        warning: edited
          ? `${relativePath} was edited locally; the edit was replaced from the companion. Edit ${source.absolute} instead.`
          : undefined,
      });
    }
    plan.records[relativePath] = { runtime: set.runtime, sha256: source.sha256 };
  }
  for (const relativePath of Object.keys(previous)) {
    if (sources.has(relativePath) || set.keptOnRelease?.has(relativePath)) continue;
    const target = destination(set, repoPath, relativePath);
    if ("warning" in target) plan.refused.push(target.warning);
    else plan.remove.push(relativePath);
  }
  return plan;
}

/** Every copy-runtime path a Checkout records; the exclude block is shared by them. */
async function recordedCopiesOf(checkout: string): Promise<string[]> {
  const manifest = await readManifest(checkout);
  return COPY_RUNTIMES.flatMap((runtime) => Object.keys(copies(manifest, runtime)));
}

/** This Checkout's copies of the other copy runtimes, whose exclude lines must stay. */
async function otherRuntimesCopies(set: CopySet, repoPath: string): Promise<string[]> {
  const manifest = await readManifest(repoPath);
  return COPY_RUNTIMES.filter((runtime) => runtime !== set.runtime).flatMap((runtime) =>
    Object.keys(copies(manifest, runtime)),
  );
}

function sameRecords(a: Record<string, CopyRecord>, b: Record<string, CopyRecord>): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function shadowWarning(relativePath: string, source: CopySource): string {
  return `${relativePath} in the working repository shadows the companion file ${source.absolute}; the repository file wins.`;
}

/**
 * Adds, updates and deletes owned copies; an unowned path is never touched.
 * Excludes widen and new paths are recorded before any write, so an
 * interrupted reconcile leaves no unrecorded copy and none Git would list.
 */
export async function reconcileCopies(
  set: CopySet,
  repoPath: string,
  sources: ReadonlyMap<string, CopySource>,
): Promise<ProjectionWriteReport> {
  const plan = await planCopies(set, repoPath, sources);
  const warnings = [
    ...plan.shadowed.map(({ relativePath, source }) => shadowWarning(relativePath, source)),
    ...plan.refused,
  ];
  const others = await otherRuntimesCopies(set, repoPath);

  const covering = [
    ...new Set([...others, ...Object.keys(plan.previous), ...Object.keys(plan.records)]),
  ];
  const excludesWidened = (
    await reconcileWorkingRepoCopyExcludes(repoPath, covering, recordedCopiesOf)
  ).changed;
  /** Previous records win: a path not yet rewritten keeps the hash on disk. */
  const interim = { ...plan.records, ...plan.previous };
  if (!sameRecords(interim, plan.previous)) {
    await updateManifest(repoPath, (manifest) => withCopies(manifest, set.runtime, interim));
  }

  for (const { target, source, warning } of plan.write) {
    await writeCopy(target, source.content);
    if (warning) warnings.push(warning);
  }
  for (const relativePath of plan.remove) {
    await deleteCopy(set, repoPath, relativePath);
  }

  const recordsWritten = !sameRecords(plan.records, plan.previous);
  if (recordsWritten) {
    await updateManifest(repoPath, (manifest) => withCopies(manifest, set.runtime, plan.records));
  }
  const excludesNarrowed = (
    await reconcileWorkingRepoCopyExcludes(
      repoPath,
      [...others, ...Object.keys(plan.records)],
      recordedCopiesOf,
    )
  ).changed;

  const written = plan.write.map(({ relativePath }) => relativePath);
  return {
    state:
      written.length > 0 ||
      plan.remove.length > 0 ||
      recordsWritten ||
      excludesWidened ||
      excludesNarrowed
        ? "written"
        : "current",
    warnings,
    changed: { written, removed: plan.remove },
  };
}

/**
 * Deletes every owned copy, then its exclude line unless another Checkout or
 * another runtime records that copy, and prunes what that emptied: a copy is
 * never on disk without the line that hides it. `keptOnRelease` files stay on
 * disk and lose their line.
 */
async function withdraw(set: CopySet, repoPath: string) {
  const recorded = Object.keys(copies(await readManifest(repoPath), set.runtime));
  const owned: string[] = [];
  const warnings: string[] = [];
  for (const relativePath of recorded) {
    if (set.keptOnRelease?.has(relativePath)) continue;
    const refused = await deleteCopy(set, repoPath, relativePath);
    if (refused === null) owned.push(relativePath);
    else warnings.push(refused);
  }
  /** A refused copy's record goes too: it was never provably Mate's to keep. */
  if (recorded.length > 0) {
    await updateManifest(repoPath, (manifest) => withCopies(manifest, set.runtime, {}));
  }
  const excludes = await reconcileWorkingRepoCopyExcludes(
    repoPath,
    await otherRuntimesCopies(set, repoPath),
    recordedCopiesOf,
  );
  /** Deleted copies count as a change too: kept lines make a removal `retained` only when nothing else went. */
  return {
    ...excludes,
    owned,
    warnings,
    changed: recorded.length > 0 || excludes.changed,
  };
}

export async function withdrawCopies(
  set: CopySet,
  repoPath: string,
): Promise<ProjectionWriteReport> {
  const { owned, changed, warnings } = await withdraw(set, repoPath);
  return {
    state: changed ? "written" : "current",
    ...(warnings.length > 0 ? { warnings } : {}),
    changed: { written: [], removed: owned },
  };
}

export async function removeCopies(set: CopySet, repoPath: string): Promise<ProjectionSelfRemoval> {
  const withdrawn = await withdraw(set, repoPath);
  return removalWithWarnings(excludeRemovalReport(withdrawn), withdrawn.warnings);
}

/** Whether any owned copy of the set's runtime is recorded. */
export async function copiesPresent(set: CopySet, repoPath: string): Promise<boolean> {
  return Object.keys(copies(await readManifest(repoPath), set.runtime)).length > 0;
}
