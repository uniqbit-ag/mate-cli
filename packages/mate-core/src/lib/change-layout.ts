import fs from "node:fs/promises";
import path from "node:path";

import {
  changeFolderNames,
  isChangeFolderName,
  OPENSPEC_CHANGE_FOLDERS,
  OPENSPEC_SPECS_DIR,
  type ChangeFolders,
} from "../runtime/workflow/change-folders";
import { pathIsDirectory } from "./fs-utils";

/** Companion-relative POSIX paths. */
export const CHANGES_RELATIVE_DIR = OPENSPEC_CHANGE_FOLDERS.source;
export const ARCHIVE_RELATIVE_DIR = OPENSPEC_CHANGE_FOLDERS.archiveRoot;
export const SPECS_RELATIVE_DIR = OPENSPEC_SPECS_DIR;

/** The `YYYY-MM-DD-<name>` anchor `openspec archive` gives an archived change. */
const ANCHOR = /^(\d{4}-\d{2}-\d{2})-(.+)$/;

export function changesDirOf(companionPath: string): string {
  return path.join(companionPath, ...CHANGES_RELATIVE_DIR.split("/"));
}

export function archiveDirOf(companionPath: string): string {
  return path.join(companionPath, ...ARCHIVE_RELATIVE_DIR.split("/"));
}

/** A change name or archive anchor: one path segment that is not the archive directory. */
export function isChangeName(candidate: string): boolean {
  return isChangeFolderName(OPENSPEC_CHANGE_FOLDERS, candidate);
}

export interface Anchor {
  date: string;
  name: string;
}

/** `2026-01-02-acme` → `{date: "2026-01-02", name: "acme"}`; null for anything else, `2026-01-02-` included. */
export function parseAnchor(candidate: string): Anchor | null {
  const match = ANCHOR.exec(candidate);
  if (!match || !isChangeName(match[2])) return null;
  return { date: match[1], name: match[2] };
}

/** The change name of an archive anchor (`2026-01-02-acme` → `acme`); other names pass through. */
export function changeNameOf(anchorOrName: string): string {
  return parseAnchor(anchorOrName)?.name ?? anchorOrName;
}

async function directoryNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Where an artifact type keeps its change folders and archived records. */
export interface ChangeLayout extends ChangeFolders {
  /** True for a directory name below {@link archiveRoot} that is a record. */
  isRecordId: (id: string) => boolean;
  /** The change name record `id` was archived from. */
  recordName: (id: string) => string;
}

export const OPENSPEC_CHANGE_LAYOUT: ChangeLayout = {
  source: CHANGES_RELATIVE_DIR,
  archiveRoot: ARCHIVE_RELATIVE_DIR,
  isRecordId: (id) => parseAnchor(id) !== null,
  recordName: changeNameOf,
};

const below = (root: string, relative: string): string => path.join(root, ...relative.split("/"));

/** The names of `layout`'s changes below `root` that have a folder, sorted. */
export function changeNames(root: string, layout: ChangeLayout): Promise<string[]> {
  return changeFolderNames(root, layout);
}

/**
 * Resolves a change name or record id of `layout` below `root`: the record an id names exactly,
 * else the active change, else the newest record of that name; else the companion-relative path
 * the change's folder is expected at. Null for anything that is not one change-name segment.
 */
export async function locate(
  root: string,
  layout: ChangeLayout,
  target: string,
): Promise<ChangeLocation | { missing: string } | null> {
  if (!isChangeFolderName(layout, target)) return null;
  const archive = layout.archiveRoot === undefined ? null : below(root, layout.archiveRoot);
  if (archive && layout.isRecordId(target) && (await pathIsDirectory(path.join(archive, target)))) {
    return { dir: path.join(archive, target), archived: true };
  }
  const active = path.join(below(root, layout.source), target);
  if (await pathIsDirectory(active)) return { dir: active, archived: false };
  const newest = archive
    ? (await directoryNames(archive))
        .filter((id) => layout.isRecordId(id) && layout.recordName(id) === target)
        .toSorted()
        .at(-1)
    : undefined;
  if (newest) return { dir: path.join(archive!, newest), archived: true };
  return { missing: `${layout.source}/${target}/` };
}

/** {@link locate} in each of `layouts` in turn; null when none holds the change. */
export async function locateAmong(
  root: string,
  layouts: readonly ChangeLayout[],
  target: string,
): Promise<ChangeLocation | null> {
  for (const layout of layouts) {
    const found = await locate(root, layout, target);
    if (found && "dir" in found) return found;
  }
  return null;
}

/** The names of `layout`'s active and archived changes below `root`. */
export async function knownChangeNames(root: string, layout: ChangeLayout): Promise<string[]> {
  const [active, records] = await Promise.all([
    changeNames(root, layout),
    layout.archiveRoot === undefined ? [] : directoryNames(below(root, layout.archiveRoot)),
  ]);
  return [...active, ...records.filter(layout.isRecordId).map(layout.recordName)];
}

/** Active change names, sorted. */
export async function activeChanges(companionPath: string): Promise<string[]> {
  return changeNames(companionPath, OPENSPEC_CHANGE_LAYOUT);
}

/** Archive anchors, optionally only those of change `name`, sorted oldest first. */
export async function archiveAnchors(companionPath: string, name?: string): Promise<string[]> {
  return (await directoryNames(archiveDirOf(companionPath)))
    .filter((anchor) => {
      const parsed = parseAnchor(anchor);
      return parsed !== null && (name === undefined || parsed.name === name);
    })
    .toSorted();
}

export interface ChangeLocation {
  dir: string;
  archived: boolean;
}

/**
 * Resolves a change name or anchor to its directory: the archive an anchor names exactly,
 * else the active change, else the newest archive of that name. Anything that is not a
 * single change-name segment resolves to nothing.
 */
export async function locateChange(
  companionPath: string,
  target: string,
): Promise<ChangeLocation | null> {
  const found = await locate(companionPath, OPENSPEC_CHANGE_LAYOUT, target);
  return found && "dir" in found ? found : null;
}

export interface DeltaSpec {
  /** POSIX path under the change's `specs/`, e.g. `identity/user-auth/spec.md`. */
  file: string;
  /** The companion-relative canonical path the file maps to. */
  canonical: string;
  /** The capability path of a `spec.md` below `specs/`; null for any other file. */
  capability: string | null;
}

const walkFiles = async (current: string, relative: string): Promise<string[]> => {
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return walkFiles(path.join(current, entry.name), entryRelative);
      return entry.isFile() ? [entryRelative] : [];
    }),
  );
  return nested.flat();
};

/**
 * Every file below `dir` at any depth, as sorted POSIX paths relative to it; an unreadable
 * directory contributes nothing.
 */
export async function filesBelow(dir: string): Promise<string[]> {
  return (await walkFiles(dir, "")).toSorted();
}

/** Every file under the change's `specs/`, at any depth, sorted. A change without `specs/` has none. */
export async function deltaSpecs(changeDir: string): Promise<DeltaSpec[]> {
  const files = await filesBelow(path.join(changeDir, "specs"));
  return files.map((file) => {
    const capability = path.posix.dirname(file);
    return {
      file,
      canonical: `${SPECS_RELATIVE_DIR}/${file}`,
      capability: path.posix.basename(file) === "spec.md" && capability !== "." ? capability : null,
    };
  });
}
