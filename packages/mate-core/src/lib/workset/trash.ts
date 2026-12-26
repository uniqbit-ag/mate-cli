import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { mateEntrypoint } from "../../runtime/mate-entrypoint";

/** The hidden command a detached Mate process deletes a trash area with. */
export const DELETE_TRASH_COMMAND = "__delete-trash";

const TRASH_FOLDER = "mate-trash";

/** Starts the deletion of everything in `area` without waiting for it. */
export type TrashDeleter = (area: string) => void;

/** The deletion area inside a repository's Git directory, on the same volume as its worktrees. */
export function trashArea(gitCommonDir: string): string {
  return path.join(gitCommonDir, TRASH_FOLDER);
}

/** Moves `target` into `area` and returns where; null when it cannot be renamed there (another volume, a lock). */
export async function moveToTrash(
  area: string,
  target: string,
  rename: typeof fs.rename = fs.rename,
): Promise<string | null> {
  const moved = path.join(area, randomUUID());
  try {
    await fs.mkdir(area, { recursive: true });
    await rename(target, moved);
    return moved;
  } catch {
    return null;
  }
}

export async function trashIsEmpty(area: string): Promise<boolean> {
  const entries = await fs.readdir(area).catch(() => []);
  return entries.length === 0;
}

/** Deletes the entries of `area`; refuses a folder that is no trash area of a Git directory. */
export async function deleteTrash(area: string): Promise<void> {
  if (!path.isAbsolute(area) || path.basename(area) !== TRASH_FOLDER) return;
  const [self, head] = await Promise.all([
    fs.lstat(area).catch(() => null),
    fs.stat(path.join(path.dirname(area), "HEAD")).catch(() => null),
  ]);
  if (!self?.isDirectory() || !head?.isFile()) return;
  const entries = await fs.readdir(area).catch(() => []);
  await Promise.all(
    entries.map((name) =>
      fs.rm(path.join(area, name), { recursive: true, force: true }).catch(() => undefined),
    ),
  );
}

/**
 * Runs {@link deleteTrash} in a detached Mate process that outlives this one; outside the CLI
 * (no Mate entrypoint to start) it deletes in this process without being awaited.
 */
export const deleteInBackground: TrashDeleter = (area) => {
  const entry = mateEntrypoint();
  if (!entry) {
    void deleteTrash(area);
    return;
  }
  try {
    const child = spawn(process.execPath, [entry, DELETE_TRASH_COMMAND, area], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    void deleteTrash(area);
  }
};
