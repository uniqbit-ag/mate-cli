import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { errnoCode } from "./errno";

/**
 * Writes via a sibling temp file + `fs.rename()` so an interrupted write cannot
 * leave a half-written document behind. A reader racing this one — a Claude
 * Code session holding `~/.claude.json` open — observes the old file or the new
 * one, never a truncated one. The exception is a file a program on Windows keeps
 * locked, which `replaceTarget` writes in place.
 */
export async function writeAtomic(
  target: string,
  contents: string | Uint8Array,
  mode?: number,
): Promise<void> {
  await replaceViaTemp(target, contents, mode, false);
}

/** `exactMode`: chmod past the umask, so a replaced file keeps the mode it had. */
async function replaceViaTemp(
  target: string,
  contents: string | Uint8Array,
  mode: number | undefined,
  exactMode: boolean,
): Promise<void> {
  const tempPath = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(
      tempPath,
      contents,
      mode === undefined ? "utf8" : { encoding: "utf8", mode },
    );
    if (exactMode && mode !== undefined) await fs.chmod(tempPath, mode);
    await replaceTarget(tempPath, target);
  } catch (error) {
    if (!(error instanceof DamagedTargetError)) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

/** An in-place write failed midway: `target` is damaged, and `completeCopy` holds the new contents. */
export class DamagedTargetError extends Error {
  constructor(target: string, completeCopy: string, cause: unknown) {
    super(
      `${target} was only partly written, as another program keeps it open. Its complete new contents are in ${completeCopy}; copy them over it.`,
      { cause },
    );
    this.name = "DamagedTargetError";
  }
}

const LOCKED_TARGET = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_ATTEMPTS = 5;

export interface ReplaceTargetDeps {
  platform: NodeJS.Platform;
  rename: (from: string, to: string) => Promise<void>;
  copyFile: (from: string, to: string) => Promise<void>;
  wait: (ms: number) => Promise<void>;
}

/** Read per call: Studio's browser build holds this module, and a browser has no `process`. */
const defaultReplaceTargetDeps = (): ReplaceTargetDeps => ({
  platform: process.platform,
  rename: (from, to) => fs.rename(from, to),
  copyFile: (from, to) => fs.copyFile(from, to),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * Moves the written temp file `tempPath` over `target`. On Windows, where another program holding
 * `target` open makes the rename fail, it retries briefly and then writes `target` in place, so the
 * update lands while a reader there sees the new contents rather than keeping the old ones. When
 * that write fails midway, `tempPath` stays and the `DamagedTargetError` names it.
 */
export async function replaceTarget(
  tempPath: string,
  target: string,
  deps: ReplaceTargetDeps = defaultReplaceTargetDeps(),
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.rename(tempPath, target);
      return;
    } catch (error) {
      if (deps.platform !== "win32" || !LOCKED_TARGET.has(errnoCode(error) ?? "")) throw error;
      if (attempt < RENAME_ATTEMPTS) {
        await deps.wait(20 * attempt);
        continue;
      }
      const before = await fs.readFile(target).catch(() => null);
      try {
        await deps.copyFile(tempPath, target);
      } catch (copyError) {
        const after = await fs.readFile(target).catch(() => null);
        const untouched = before === null ? after === null : after !== null && before.equals(after);
        throw untouched ? error : new DamagedTargetError(target, tempPath, copyError);
      }
      await fs.rm(tempPath, { force: true }).catch(() => {});
      return;
    }
  }
}

const MAX_LINK_HOPS = 40;

/**
 * Follows a symlink chain to its end, which may not exist yet: a dangling link names where to create.
 * Link text is never normalized lexically: `..` after a directory symlink means the real parent.
 */
async function resolveLinkEnd(filePath: string): Promise<string> {
  let current = filePath;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    const parent = await fs.realpath(path.dirname(current));
    const entry = path.join(parent, path.basename(current));
    const link = await fs.readlink(entry).catch((error: unknown) => {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "EINVAL") return null;
      throw error;
    });
    if (link === null) return entry;
    current = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
  }
  throw Object.assign(new Error(`too many levels of symbolic links: ${filePath}`), {
    code: "ELOOP",
  });
}

/**
 * As `writeAtomic`, through a symlink: the link stays and its target is
 * replaced, or created when the link dangles. An existing file keeps its mode.
 * A read-only file is refused, as a plain write would refuse it. A hardlinked
 * file is written in place: replacing it would split it from its other links.
 */
export async function writeAtomicThroughLink(
  filePath: string,
  contents: string | Buffer,
): Promise<void> {
  const target = await resolveLinkEnd(filePath);
  const existing = await fs.stat(target).catch(() => null);
  if (existing && existing.nlink > 1) return fs.writeFile(target, contents, "utf8");
  if (existing) await fs.access(target, fs.constants.W_OK);
  await replaceViaTemp(target, contents, existing ? existing.mode & 0o7777 : undefined, true);
}

/**
 * Deletes a file its writer left without content. A symlink stays: deleting it
 * would leave the old text in its target, so the target is emptied instead.
 */
export async function removeEmptiedFile(filePath: string): Promise<void> {
  const entry = await fs.lstat(filePath);
  if (entry.isSymbolicLink()) await writeAtomicThroughLink(filePath, "");
  else await fs.unlink(filePath);
}
