import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  PI_EXTENSION_SHIM_COPY,
  copies,
  readManifest,
  updateManifest,
  withCopies,
  type CopyRecord,
} from "../../runtime/runtime-document-manifest";
import { writeAtomic } from "../../runtime/write-atomic";
import { pruneEmptyAncestors } from "../../tools/setup/utils";
import {
  removalWithWarnings,
  type ProjectionSelfRemoval,
  type ProjectionWriteReport,
} from "./projection-types";

/**
 * The one file Mate places in a Working Repository for pi: `.pi/extensions/mate.ts`,
 * which pi discovers by itself (after project trust) and which re-exports the
 * extension in the runtime directory. A recorded copy, so Mate touches only the
 * bytes it wrote: a file it did not write, or one the user edited, stays as it is.
 */

/** Repo-relative, POSIX separators. */
export const PI_EXTENSION_SHIM_PATH = PI_EXTENSION_SHIM_COPY;

function destination(repoPath: string): string {
  return path.join(path.resolve(repoPath), ...PI_EXTENSION_SHIM_PATH.split("/"));
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function shimContent(runtimeEntry: string): string {
  return `export { default } from ${JSON.stringify(runtimeEntry)};\n`;
}

async function recordedShim(repoPath: string): Promise<CopyRecord | undefined> {
  return copies(await readManifest(repoPath), "pi")[PI_EXTENSION_SHIM_PATH];
}

function record(repoPath: string, next: CopyRecord | undefined): Promise<unknown> {
  return updateManifest(repoPath, (manifest) =>
    withCopies(manifest, "pi", next ? { [PI_EXTENSION_SHIM_PATH]: next } : {}),
  );
}

/** `null` when absent; anything but a regular file reads as foreign. */
async function readShim(target: string): Promise<string | "foreign" | null> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return null;
  return stat.isFile() ? fs.readFile(target, "utf8") : "foreign";
}

/**
 * Creates the shim or brings it up to date. The record is written before the
 * file, so an interrupted pass leaves no shim Mate does not know it owns.
 */
export async function writePiExtensionShim(
  repoPath: string,
  runtimeEntry: string,
): Promise<ProjectionWriteReport> {
  const target = destination(repoPath);
  const wanted = shimContent(runtimeEntry);
  const wantedSha = sha256(wanted);
  const owned = await recordedShim(repoPath);
  const current = await readShim(target);

  if (current === "foreign" || (current !== null && !owned)) {
    return {
      state: "current",
      warnings: [
        `${PI_EXTENSION_SHIM_PATH} in the working repository is not Mate's, so Mate leaves it as it is; pi will not load the companion from this repository until it is removed.`,
      ],
    };
  }

  if (current !== null && owned) {
    const currentSha = sha256(current);
    if (currentSha === wantedSha) {
      if (owned.sha256 === wantedSha) return { state: "current" };
      await record(repoPath, { runtime: "pi", sha256: wantedSha });
      return { state: "written" };
    }
    if (currentSha !== owned.sha256) {
      return {
        state: "current",
        warnings: [
          `${PI_EXTENSION_SHIM_PATH} was edited locally; Mate keeps the edit. Remove the file to have Mate write it again.`,
        ],
      };
    }
  }

  await record(repoPath, { runtime: "pi", sha256: wantedSha });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeAtomic(target, wanted);
  return { state: "written", changed: { written: [PI_EXTENSION_SHIM_PATH], removed: [] } };
}

/** Deletes the shim when it is still what Mate wrote, and always drops the record. */
async function withdraw(
  repoPath: string,
): Promise<{ owned: boolean; deleted: boolean; edited: boolean }> {
  const owned = await recordedShim(repoPath);
  if (!owned) return { owned: false, deleted: false, edited: false };
  const target = destination(repoPath);
  const current = await readShim(target);
  const deleted = typeof current === "string" && sha256(current) === owned.sha256;
  if (deleted) {
    await fs.rm(target, { force: true });
    await pruneEmptyAncestors(path.dirname(target), path.resolve(repoPath));
  }
  await record(repoPath, undefined);
  return { owned: true, deleted, edited: typeof current === "string" && !deleted };
}

/** A companion that does not allow pi: whatever an earlier wrap wrote is taken back. */
export async function withdrawPiExtensionShim(repoPath: string): Promise<ProjectionWriteReport> {
  const { owned, deleted } = await withdraw(repoPath);
  if (!owned) return { state: "current" };
  return {
    state: "written",
    changed: { written: [], removed: deleted ? [PI_EXTENSION_SHIM_PATH] : [] },
  };
}

export async function removePiExtensionShim(repoPath: string): Promise<ProjectionSelfRemoval> {
  const { deleted, edited } = await withdraw(repoPath);
  const removed = deleted ? "removed" : "absent";
  // The record is dropped either way, so the file would otherwise stay with no word of it.
  return edited
    ? removalWithWarnings(removed, [`${PI_EXTENSION_SHIM_PATH} was edited locally; left in place`])
    : removed;
}

export async function piExtensionShimPresent(repoPath: string): Promise<boolean> {
  return (await recordedShim(repoPath)) !== undefined;
}
