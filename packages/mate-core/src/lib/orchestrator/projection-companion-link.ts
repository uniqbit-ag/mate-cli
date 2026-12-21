import fs from "node:fs/promises";
import path from "node:path";

import { companionLinkPath } from "../../runtime/repo-local";
import { errnoCode } from "../../runtime/errno";

/**
 * A Windows symbolic link needs Developer Mode or elevation; a directory
 * junction needs neither, and Node creates one through the same call.
 */
async function createLink(target: string, link: string): Promise<void> {
  await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

async function currentTarget(link: string): Promise<string | null> {
  const target = await fs.readlink(link).catch(() => null);
  return target === null ? null : path.resolve(path.dirname(link), target);
}

export async function linkCompanion(
  repoPath: string,
  companionPath: string,
): Promise<"written" | "current"> {
  const link = companionLinkPath(repoPath);
  const target = path.resolve(companionPath);

  const existing = await currentTarget(link);
  if (existing === target) return "current";

  await fs.mkdir(path.dirname(link), { recursive: true });
  if (existing !== null) await fs.unlink(link);
  try {
    await createLink(target, link);
  } catch (error) {
    if (errnoCode(error) === "EEXIST" && (await currentTarget(link)) === target) {
      return "current";
    }
    throw error;
  }
  return "written";
}

/**
 * `unlink` acts on the link itself. Nothing here may recurse: a recursive
 * removal at this path would walk into the Companion Repository and delete the
 * Artifacts the link exists to expose.
 */
export async function unlinkCompanion(repoPath: string): Promise<"removed" | "absent"> {
  const link = companionLinkPath(repoPath);
  if (!(await fs.lstat(link).catch(() => null))) return "absent";
  await fs.unlink(link);
  return "removed";
}

/** `lstat`, not `access`: a link whose target is gone is still Mate's to remove. */
export async function companionLinkPresent(repoPath: string): Promise<boolean> {
  return fs
    .lstat(companionLinkPath(repoPath))
    .then(() => true)
    .catch(() => false);
}
