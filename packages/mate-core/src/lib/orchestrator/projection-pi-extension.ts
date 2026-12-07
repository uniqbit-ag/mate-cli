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
import { repoDestination } from "../../runtime/repo-destination";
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

/**
 * Inside the repository with no symlinked parent, or the warning that refuses
 * it: a `.pi` that is a link leads out of the repository, and Mate writes and
 * deletes only inside.
 */
function shimDestination(repoPath: string): ReturnType<typeof repoDestination> {
  return repoDestination(repoPath, PI_EXTENSION_SHIM_PATH);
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
 * Creates the shim or brings it up to date. The first write records before the
 * file, so an interrupted pass leaves no shim Mate does not know it owns; a
 * later rewrite writes the file first, so a failed write cannot mark Mate's own
 * stale shim as edited locally.
 */
export async function writePiExtensionShim(
  repoPath: string,
  runtimeEntry: string,
): Promise<ProjectionWriteReport> {
  const destination = shimDestination(repoPath);
  if ("warning" in destination) {
    return { state: "current", warnings: [destination.warning] };
  }
  const target = destination.path;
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

  if (owned) {
    /**
     * A record already claims this path: write first, so a failed write leaves
     * the old record matching the old file and the next pass retries, instead of
     * marking Mate's own stale shim as edited locally.
     */
    await fs.mkdir(path.dirname(target), { recursive: true });
    await writeAtomic(target, wanted);
    await record(repoPath, { runtime: "pi", sha256: wantedSha });
  } else {
    /**
     * The first write: record first, so an interrupted pass leaves a record whose
     * file is missing — which the next pass rewrites — rather than a shim Mate
     * does not own, which it would leave as foreign.
     */
    await record(repoPath, { runtime: "pi", sha256: wantedSha });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await writeAtomic(target, wanted);
  }
  return { state: "written", changed: { written: [PI_EXTENSION_SHIM_PATH], removed: [] } };
}

/** Deletes the shim when it is still what Mate wrote, and always drops the record. */
async function withdraw(
  repoPath: string,
): Promise<{ owned: boolean; deleted: boolean; edited: boolean; warning?: string }> {
  const owned = await recordedShim(repoPath);
  if (!owned) return { owned: false, deleted: false, edited: false };
  const destination = shimDestination(repoPath);
  if ("warning" in destination) {
    /**
     * The path leads out of the repository through a link: Mate will not delete
     * through it, and stops claiming the file so a later pass does not either.
     */
    await record(repoPath, undefined);
    return { owned: true, deleted: false, edited: false, warning: destination.warning };
  }
  const current = await readShim(destination.path);
  const deleted = typeof current === "string" && sha256(current) === owned.sha256;
  if (deleted) {
    await fs.rm(destination.path, { force: true });
    await pruneEmptyAncestors(path.dirname(destination.path), destination.root);
  }
  await record(repoPath, undefined);
  return { owned: true, deleted, edited: typeof current === "string" && !deleted };
}

/** A companion that does not allow pi: whatever an earlier wrap wrote is taken back. */
export async function withdrawPiExtensionShim(repoPath: string): Promise<ProjectionWriteReport> {
  const { owned, deleted, warning } = await withdraw(repoPath);
  if (!owned) return { state: "current" };
  return {
    state: "written",
    changed: { written: [], removed: deleted ? [PI_EXTENSION_SHIM_PATH] : [] },
    ...(warning ? { warnings: [warning] } : {}),
  };
}

export async function removePiExtensionShim(repoPath: string): Promise<ProjectionSelfRemoval> {
  const { deleted, edited, warning } = await withdraw(repoPath);
  const removed = deleted ? "removed" : "absent";
  // The record is dropped either way, so the file would otherwise stay with no word of it.
  return removalWithWarnings(removed, [
    ...(edited ? [`${PI_EXTENSION_SHIM_PATH} was edited locally; left in place`] : []),
    ...(warning ? [warning] : []),
  ]);
}

export async function piExtensionShimPresent(repoPath: string): Promise<boolean> {
  return (await recordedShim(repoPath)) !== undefined;
}
