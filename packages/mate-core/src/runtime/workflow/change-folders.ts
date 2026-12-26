import fs from "node:fs/promises";
import path from "node:path";

import { templateRoot } from "./globs";
import { submitType, type DeclaredArtifactType, type Workflow } from "./workflow";

/** Companion-relative POSIX directories of an artifact type's change folders. */
export interface ChangeFolders {
  source: string;
  archiveRoot?: string;
}

export const OPENSPEC_CHANGE_FOLDERS = {
  source: "openspec/changes",
  archiveRoot: "openspec/changes/archive",
} as const satisfies ChangeFolders;

export const OPENSPEC_SPECS_DIR = "openspec/specs";

const SEGMENT = /^[^./\\\0][^/\\\0]*$/;

export function declaredChangeFolders(declared: DeclaredArtifactType): ChangeFolders {
  return {
    source: templateRoot(declared.change),
    ...(declared.archive === undefined ? {} : { archiveRoot: templateRoot(declared.archive) }),
  };
}

/** Where `workflow`'s submit type keeps change folders: a declared type's, else `openspec/changes`. */
export function changeFolders(workflow: Workflow): ChangeFolders {
  const declared = submitType(workflow);
  return declared ? declaredChangeFolders(declared) : OPENSPEC_CHANGE_FOLDERS;
}

/** A change folder name of `folders`: one path segment that is not its archive folder. */
export function isChangeFolderName(folders: ChangeFolders, candidate: string): boolean {
  return SEGMENT.test(candidate) && `${folders.source}/${candidate}` !== folders.archiveRoot;
}

/** The change folder names below `root`, sorted; one path segment each, never the archive folder. */
export async function changeFolderNames(root: string, folders: ChangeFolders): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(path.join(root, ...folders.source.split("/")), {
      withFileTypes: true,
    });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && isChangeFolderName(folders, entry.name))
    .map((entry) => entry.name)
    .toSorted();
}
