import fs from "node:fs/promises";
import path from "node:path";

import { isGraphFolder } from "../config";
import { leavesRoot } from "../guards";
import type { RepositorySource } from "../sources";
import type { GraphKind } from "./model";

export const GRAPHIFY_FOLDER = ".graphify";

export const GRAPH_FILES: Readonly<Record<GraphKind, string>> = {
  scip: "scip-out/graph.json",
  ast: "graphify-out/graph.json",
};

export interface GraphFile {
  /** Names the graph across snapshots: the owning companion, the store and the kind. */
  key: string;
  kind: GraphKind;
  /** Real path, for reading. */
  path: string;
  /** `.graphify/<id>/<kind folder>/graph.json`, for answers: it names no companion path. */
  display: string;
  size: number;
  mtimeMs: number;
}

export interface GraphStore {
  /** `.graphify/<id>`. */
  display: string;
  files: Partial<Record<GraphKind, GraphFile>>;
  /** Files present but left out, such as one that resolves outside the companion. */
  problems: string[];
}

export function graphFolderOf(source: RepositorySource): string | undefined {
  const folder = source.graph ?? source.registryId;
  return folder !== undefined && isGraphFolder(folder) ? folder : undefined;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !leavesRoot(relative);
}

/**
 * The store of `source` in the companion at `companionRoot` (a real path), or
 * null when the repository names no store folder or the folder does not
 * exist. A graph file that resolves outside the companion is left out and
 * named as a problem.
 */
export async function locateGraphStore(
  companionRoot: string,
  source: RepositorySource,
): Promise<GraphStore | null> {
  const folder = graphFolderOf(source);
  if (!folder) return null;
  const display = `${GRAPHIFY_FOLDER}/${folder}`;
  const storeRoot = path.join(companionRoot, GRAPHIFY_FOLDER, folder);
  try {
    if (!(await fs.stat(storeRoot)).isDirectory()) return null;
  } catch {
    return null;
  }

  const store: GraphStore = { display, files: {}, problems: [] };
  for (const kind of ["scip", "ast"] as const) {
    const relative = GRAPH_FILES[kind];
    const fileDisplay = `${display}/${relative}`;
    let real: string;
    let size: number;
    let mtimeMs: number;
    try {
      real = await fs.realpath(path.join(storeRoot, relative));
      const stat = await fs.stat(real);
      if (!stat.isFile()) continue;
      size = stat.size;
      mtimeMs = stat.mtimeMs;
    } catch {
      continue;
    }
    if (!inside(companionRoot, real)) {
      store.problems.push(`${fileDisplay}: left out, it resolves outside the companion`);
      continue;
    }
    store.files[kind] = {
      key: `${source.companionId}\0${fileDisplay}`,
      kind,
      path: real,
      display: fileDisplay,
      size,
      mtimeMs,
    };
  }
  return store;
}
