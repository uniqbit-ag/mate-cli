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

/** Repo-relative, POSIX separators. */
export const PI_EXTENSION_SHIM_PATH = PI_EXTENSION_SHIM_COPY;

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

async function readShim(target: string): Promise<string | "foreign" | null> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return null;
  return stat.isFile() ? fs.readFile(target, "utf8") : "foreign";
}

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
        `${PI_EXTENSION_SHIM_PATH} in the working repository is not mate's, so mate leaves it as it is; pi will not load the companion from this repository until it is removed.`,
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
          `${PI_EXTENSION_SHIM_PATH} was edited locally; mate keeps the edit. Remove the file to have mate write it again.`,
        ],
      };
    }
  }

  if (owned) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await writeAtomic(target, wanted);
    await record(repoPath, { runtime: "pi", sha256: wantedSha });
  } else {
    await record(repoPath, { runtime: "pi", sha256: wantedSha });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await writeAtomic(target, wanted);
  }
  return { state: "written", changed: { written: [PI_EXTENSION_SHIM_PATH], removed: [] } };
}

async function withdraw(
  repoPath: string,
): Promise<{ owned: boolean; deleted: boolean; edited: boolean; warning?: string }> {
  const owned = await recordedShim(repoPath);
  if (!owned) return { owned: false, deleted: false, edited: false };
  const destination = shimDestination(repoPath);
  if ("warning" in destination) {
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
  return removalWithWarnings(removed, [
    ...(edited ? [`${PI_EXTENSION_SHIM_PATH} was edited locally; left in place`] : []),
    ...(warning ? [warning] : []),
  ]);
}

export async function piExtensionShimPresent(repoPath: string): Promise<boolean> {
  return (await recordedShim(repoPath)) !== undefined;
}
