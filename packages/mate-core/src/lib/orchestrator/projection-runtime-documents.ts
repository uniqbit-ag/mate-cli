import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { gitTracks } from "../../runtime/git-tracked";
import { repoDestination } from "../../runtime/repo-destination";
import {
  CLAUDE_LOCAL_CONFIG_DOCUMENT,
  documentRegions,
  readManifest,
  updateManifest,
  withDocument,
  withoutDocuments,
  type ManagedRegion,
  type RenderedRuntimeDocument,
} from "../../runtime/runtime-document-manifest";
import { writeAtomic } from "../../runtime/write-atomic";
import { pruneEmptyAncestors } from "../../tools/setup/utils";
import {
  removalWithWarnings,
  writeWithWarnings,
  type ProjectionRemovalReport,
  type ProjectionWriteReport,
  type ProjectionWriteState,
} from "./projection-types";
import { errnoCode } from "../../runtime/errno";

export {
  AGY_HOOKS_DOCUMENT,
  AGY_MCP_DOCUMENT,
  CLAUDE_LOCAL_CONFIG_DOCUMENT,
  CLAUDE_MCP_DOCUMENT,
  CLAUDE_SETTINGS_DOCUMENT,
  OPENCODE_CONFIG_DOCUMENT,
} from "../../runtime/runtime-document-manifest";

/**
 * A document Mate does not own the surroundings of. Mate's regions are stripped
 * from one exactly as from any other, but it is never deleted when emptied and
 * no directory around it is ever pruned — the file is the user's, and everything
 * else in it belongs to Claude Code.
 */
export function isExternalDocument(documentPath: string): boolean {
  return documentPath === CLAUDE_LOCAL_CONFIG_DOCUMENT;
}

/**
 * Excludes don't hide tracked files, so regions with machine-absolute paths
 * would land in a committed document: warn, still write. Best-effort: any
 * `ls-files` failure reads as "not tracked".
 */
export async function trackedDocumentWarnings(
  repoPath: string,
  documentPath: string,
  repositoryId: string,
): Promise<string[]> {
  if (!(await gitTracks(repoPath, documentPath))) return [];
  return [
    `${documentPath} is tracked by Git in ${repositoryId}; ${FRAMEWORK_NAME} writes machine-absolute companion paths into it, so committing it would push this machine's paths to everyone else on the repository. Untrack it with \`git rm --cached ${documentPath}\` if those paths should stay local.`,
  ];
}

export const runtimeDocumentDeps = {
  homeDir: (): string => os.homedir(),
};

type DocumentTarget =
  | { kind: "inside"; path: string; root?: string }
  | { kind: "refused"; warning: string };

function documentPathIn(repoPath: string, documentPath: string): DocumentTarget {
  if (isExternalDocument(documentPath)) {
    return {
      kind: "inside",
      path: path.join(runtimeDocumentDeps.homeDir(), ...documentPath.slice("~/".length).split("/")),
    };
  }
  return repoDestination(repoPath, documentPath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function readRaw(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

/**
 * Unparseable throws, never reads as empty: writing back a torn
 * `~/.claude.json` would wipe the user's auth and history.
 */
function parseDocument(raw: string | null, target: string): Record<string, unknown> {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`${target} is not valid JSON; refusing to rewrite it`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`${target} is not a JSON object; refusing to rewrite it`);
  return parsed;
}

function containerFor(
  document: Record<string, unknown>,
  at: string[],
  create: boolean,
): Record<string, unknown> | null {
  let node = document;
  for (const key of at.slice(0, -1)) {
    const next = node[key];
    if (isRecord(next)) {
      node = next;
      continue;
    }
    if (!create) return null;
    const created: Record<string, unknown> = {};
    node[key] = created;
    node = created;
  }
  return node;
}

function keyPresent(document: Record<string, unknown>, at: string[]): boolean {
  const container = containerFor(document, at, false);
  return container !== null && Object.hasOwn(container, at.at(-1)!);
}

function applyRegion(document: Record<string, unknown>, region: ManagedRegion): void {
  const container = containerFor(document, region.at, true)!;
  const key = region.at.at(-1)!;
  if (region.kind === "value") {
    container[key] = region.value;
    return;
  }
  if (region.kind === "map") {
    const present = isRecord(container[key]);
    const found = present ? (container[key] as Record<string, unknown>) : {};
    const existing = region.stripPrefix
      ? Object.fromEntries(
          Object.entries(found).filter(([name]) => !name.startsWith(region.stripPrefix!)),
        )
      : found;
    const next = { ...existing, ...region.entries };
    if (Object.keys(next).length > 0) container[key] = next;
    else if (present && Object.keys(found).length > 0) delete container[key];
    else if (!present) pruneEmptyContainers(document, region.at);
    return;
  }
  const existing = Array.isArray(container[key]) ? (container[key] as unknown[]) : [];
  const seen = new Set(existing.map((entry) => JSON.stringify(entry)));
  container[key] = [
    ...existing,
    ...region.values.filter((value) => !seen.has(JSON.stringify(value))),
  ];
}

function revertRegion(document: Record<string, unknown>, region: ManagedRegion): void {
  const container = containerFor(document, region.at, false);
  if (!container) return;
  const key = region.at.at(-1)!;

  if (region.kind === "value") {
    if (JSON.stringify(container[key]) === JSON.stringify(region.value)) delete container[key];
  } else if (region.kind === "map") {
    const existing = isRecord(container[key])
      ? { ...(container[key] as Record<string, unknown>) }
      : null;
    if (existing) {
      for (const [name, entry] of Object.entries(region.entries)) {
        if (JSON.stringify(existing[name]) === JSON.stringify(entry)) delete existing[name];
      }
      if (Object.keys(existing).length > 0) container[key] = existing;
      else delete container[key];
    }
  } else {
    const existing = Array.isArray(container[key]) ? (container[key] as unknown[]) : null;
    if (existing) {
      const removed = new Set(region.values.map((value) => JSON.stringify(value)));
      const remaining = existing.filter((entry) => !removed.has(JSON.stringify(entry)));
      if (remaining.length > 0) container[key] = remaining;
      else delete container[key];
    }
  }

  pruneEmptyContainers(document, region.at);
}

function pruneEmptyContainers(document: Record<string, unknown>, at: string[]): void {
  for (let depth = at.length - 1; depth > 0; depth -= 1) {
    const parent = containerFor(document, at.slice(0, depth), false);
    const parentKey = at[depth - 1];
    const node = parent?.[parentKey];
    if (parent && isRecord(node) && Object.keys(node).length === 0) delete parent[parentKey];
  }
}

/**
 * Writes the document's managed regions into whatever is already there, and
 * records them. An unchanged document is not rewritten, so `current` means
 * untouched. What the last wrap recorded comes back out first, guarded by
 * value. `documents` without this destination withdraws it; no `documents` at
 * all is `skipped` and leaves the record alone.
 */
export async function placeRuntimeDocument(
  repoPath: string,
  documentPath: string,
  documents?: readonly RenderedRuntimeDocument[],
): Promise<ProjectionWriteState | ProjectionWriteReport> {
  if (!documents) return "skipped";

  const rendered = documents.find((candidate) => candidate.path === documentPath);
  if (!rendered) return asWrite(await removeRuntimeDocument(repoPath, documentPath));

  const destination = documentPathIn(repoPath, documentPath);
  if (destination.kind === "refused") return { state: "skipped", warnings: [destination.warning] };
  const target = destination.path;
  const raw = await readRaw(target);
  const document = parseDocument(raw, target);

  const prior = documentRegions(await readManifest(repoPath), documentPath);
  for (const region of prior ?? []) revertRegion(document, region);
  const applied = rendered.regions.filter(
    (region) => !(region.kind === "value" && region.yields && keyPresent(document, region.at)),
  );
  for (const region of applied) applyRegion(document, region);
  const next = serialize(document);

  const recorded = JSON.stringify(prior) === JSON.stringify(applied);
  if (next === raw && recorded) return "current";

  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeAtomic(target, next);
  await updateManifest(repoPath, (manifest) => withDocument(manifest, documentPath, applied));
  return "written";
}

export function asWrite(
  removed: "removed" | "absent" | ProjectionRemovalReport,
): ProjectionWriteState | ProjectionWriteReport {
  if (typeof removed === "string") return removed === "removed" ? "written" : "current";
  return writeWithWarnings(
    removed.state === "removed" ? "written" : "current",
    removed.warnings ?? [],
  );
}

/**
 * Strips the recorded regions and leaves the document Mate found; a document
 * left empty is deleted along with any directory Mate created to hold it.
 * A refused destination keeps its record and warns.
 */
export async function removeRuntimeDocument(
  repoPath: string,
  documentPath: string,
): Promise<"removed" | "absent" | ProjectionRemovalReport> {
  const regions = documentRegions(await readManifest(repoPath), documentPath);
  if (!regions) return "absent";

  const reverted = await revertDocumentOnDisk(repoPath, documentPath, regions);
  if (reverted !== null) return removalWithWarnings("absent", [reverted]);
  await updateManifest(repoPath, (manifest) => withoutDocuments(manifest, [documentPath]));
  return "removed";
}

async function revertDocumentOnDisk(
  repoPath: string,
  documentPath: string,
  regions: readonly ManagedRegion[],
): Promise<string | null> {
  const destination = documentPathIn(repoPath, documentPath);
  if (destination.kind === "refused") return destination.warning;
  const target = destination.path;
  const raw = await readRaw(target);
  if (raw === null) return null;

  const document = parseDocument(raw, target);
  for (const region of regions) revertRegion(document, region);
  if (Object.keys(document).length === 0 && destination.root !== undefined) {
    await fs.unlink(target);
    const holder = path.dirname(target);
    if (holder !== destination.root) await pruneEmptyAncestors(holder, destination.root);
  } else {
    await writeAtomic(target, serialize(document));
  }
  return null;
}

/**
 * Withdraws several destinations against a single manifest update. A document
 * that throws keeps its manifest entry, and the destinations that did succeed
 * are still withdrawn. The first error is returned rather than raised.
 */
export async function removeRuntimeDocuments(
  repoPath: string,
  documentPaths: readonly string[],
): Promise<{
  removed: string[];
  absent: string[];
  warnings: string[];
  error?: { document: string; error: Error };
}> {
  const manifest = await readManifest(repoPath);
  const recorded = documentPaths.filter((candidate) => documentRegions(manifest, candidate));
  const absent = documentPaths.filter((candidate) => !documentRegions(manifest, candidate));
  if (recorded.length === 0) return { removed: [], absent, warnings: [] };

  const settled = await Promise.allSettled(
    recorded.map((documentPath) =>
      revertDocumentOnDisk(repoPath, documentPath, documentRegions(manifest, documentPath)!),
    ),
  );

  const removed: string[] = [];
  const warnings: string[] = [];
  let failure: { document: string; error: Error } | undefined;
  for (const [index, result] of settled.entries()) {
    const documentPath = recorded[index]!;
    if (result.status === "rejected") {
      failure ??= {
        document: documentPath,
        error: result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
      };
      continue;
    }
    if (result.value !== null) {
      warnings.push(result.value);
      continue;
    }
    removed.push(documentPath);
  }

  await updateManifest(repoPath, (current) => withoutDocuments(current, removed));
  return { removed, absent, warnings, ...(failure ? { error: failure } : {}) };
}
