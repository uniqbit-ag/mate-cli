import fs from "node:fs/promises";
import path from "node:path";

import { changeNameOf, parseAnchor } from "../../change-layout";
import { pathIsDirectory } from "../../fs-utils";
import { isWithin, physicalPath } from "../../../runtime/physical-path";
import {
  declaredChangeFolders,
  isChangeFolderName,
} from "../../../runtime/workflow/change-folders";
import type { BuiltinWorkspaceArtifact } from "../../../runtime/workflow/workflow";
import { DELIVERY_FILE } from "../record";
import type { ArtifactType } from "./artifact-type";
import { today, withoutLinks } from "./declared-type";

/** Why companion-relative `relative` cannot be moved: it leaves `dir` or passes a link. */
async function placementProblem(dir: string, relative: string): Promise<string | null> {
  const target = path.join(dir, ...relative.split("/"));
  if (!isWithin(physicalPath(target), physicalPath(dir))) {
    return `${relative} resolves outside the companion`;
  }
  if (!(await withoutLinks(dir, relative))) {
    return `${relative} passes a symbolic link; Mate moves no folder through one`;
  }
  return null;
}

/**
 * Pure TypeScript {@link ArtifactType} for built-in `mode: workspace` artifact packs
 * (`case-dossier`, `decision-record`, `document`): zero shell hooks and zero OpenSpec dependency.
 */
export function workspaceArtifactType(spec: BuiltinWorkspaceArtifact): ArtifactType {
  const folders = declaredChangeFolders({
    name: spec.name,
    change: spec.change,
    archive: spec.archive,
    published: [...spec.published],
    reviews: [...spec.reviews],
    hooks: {},
  });

  return {
    name: spec.name,
    source: folders.source,
    ...(folders.archiveRoot === undefined ? {} : { archiveRoot: folders.archiveRoot }),
    deliveryFile: DELIVERY_FILE,
    isRecordId: (id) => parseAnchor(id) !== null,
    recordName: changeNameOf,
    check: async (dir, name) => {
      if (!isChangeFolderName(folders, name)) return `${name} is no change folder name`;
      const change = `${folders.source}/${name}`;
      const problem = await placementProblem(dir, change);
      if (problem) return problem;
      return (await pathIsDirectory(path.join(dir, ...change.split("/"))))
        ? null
        : `${change} does not exist`;
    },
    apply: async (dir, name) => {
      if (!isChangeFolderName(folders, name)) {
        return { ok: false, detail: `${name} is no change folder name` };
      }
      const id = `${today()}-${name}`;
      const change = `${folders.source}/${name}`;
      const archive =
        folders.archiveRoot === undefined ? undefined : `${folders.archiveRoot}/${id}`;
      for (const relative of archive === undefined ? [change] : [change, archive]) {
        const problem = await placementProblem(dir, relative);
        if (problem) return { ok: false, detail: problem };
      }
      const src = path.join(dir, ...change.split("/"));
      if (!(await pathIsDirectory(src))) {
        return { ok: false, detail: `${change} does not exist` };
      }
      if (archive !== undefined) {
        const dest = path.join(dir, ...archive.split("/"));
        if (await fs.lstat(dest).catch(() => null)) {
          return { ok: false, detail: `${archive} already exists; archive under a new name` };
        }
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.rename(src, dest);
      }
      return { ok: true, record: id };
    },
    reviews: async (changeDir) => {
      const existing: Array<{ id: string; file: string }> = [];
      for (const review of spec.reviews) {
        const target = path.join(changeDir, ...review.file.split("/"));
        try {
          await fs.access(target);
          existing.push({ id: review.id, file: review.file });
        } catch {
          // Optional until written
        }
      }
      return existing;
    },
  };
}
