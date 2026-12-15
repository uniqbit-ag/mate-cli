import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import {
  describeGitFailure,
  type GitResult,
  isAuthenticationFailure,
  isDirectory,
  mateHome,
  withPathLock,
} from "@uniqbit/mate-core/mcp-host";
import type { McpForgeConfig } from "./config";
import { forgeGitEnv } from "./forge-auth";
import type { Redactor } from "./redact";

/**
 * The clone cache of `mate-mcp serve`. A companion is cloned blobless and
 * single-branch, with a checkout, into
 * `~/.mate/cache/mcp-serve/<host>/<sub-path>/<repository>`; a Working
 * Repository is cloned bare with only the served commit, into the same path
 * plus `.git`, and read from Git's objects. Each is fetched there at every
 * later start. A clone is made beside its final place and moved there only
 * once it succeeded, so a failed run leaves nothing a later start would serve.
 * Each clone is synced under a lock, since every stdio client starts its own
 * server on the same cache.
 */

export interface ForgeSource {
  forge: McpForgeConfig;
  token: string;
  repository: string;
  /** Branch or tag; the remote's default branch when absent. */
  ref?: string;
  /** Clone bare with only the served commit, as `HEAD`, and no checkout. */
  bare?: boolean;
}

export interface ForgeCloneOptions {
  /** Folder of the cache; `~/.mate/cache/mcp-serve` by default. */
  cacheRoot?: string;
  /** Environment the Git calls start from; the process environment by default. */
  env?: Record<string, string | undefined>;
  redact: Redactor;
  /** How long to wait for another process syncing the same clone. */
  lockTimeoutMs?: number;
}

export type ForgeCloneResult = { ok: true; root: string } | { ok: false; error: string };

const PARTIAL = ".partial-";
/** How long a start waits for another server syncing the same clone; a first clone can be slow. */
const CLONE_LOCK_TIMEOUT_MS = 10 * 60 * 1000;

export function defaultForgeCacheRoot(): string {
  return path.join(mateHome(), "cache", "mcp-serve");
}

/** `<url>/<repository>.git`, the forge's sub-path kept. */
export function cloneUrl(forge: McpForgeConfig, repository: string): string {
  return `${forge.url}/${repository}.git`;
}

/** `<cacheRoot>/<host>/<sub-path>/<repository>`; a port joins the host with `_`. */
export function forgeCachePath(
  cacheRoot: string,
  forge: McpForgeConfig,
  repository: string,
): string {
  const url = new URL(forge.url);
  const subPath = url.pathname.split("/").filter(Boolean);
  return path.join(cacheRoot, url.host.replace(":", "_"), ...subPath, ...repository.split("/"));
}

/** Where `source` is cloned: a bare clone's folder ends in `.git`. */
export function forgeClonePath(cacheRoot: string, source: ForgeSource): string {
  const target = forgeCachePath(cacheRoot, source.forge, source.repository);
  return source.bare ? `${target}.git` : target;
}

function runGit(
  cwd: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): Promise<GitResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let child;
    try {
      // No stdin: nothing can be typed into a prompt, and none waits for input.
      child = spawn("git", [...args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ status: 1, stdout: "", stderr: (error as Error).message });
      return;
    }
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => resolve({ status: 1, stdout: "", stderr: error.message }));
    child.once("close", (status) =>
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

/** Removes the `<name>.partial-*` folders a failed run left beside `target`. */
async function removeStalePartials(target: string): Promise<void> {
  const parent = path.dirname(target);
  const prefix = `${path.basename(target)}${PARTIAL}`;
  for (const entry of await fs.readdir(parent)) {
    if (entry.startsWith(prefix)) {
      await fs.rm(path.join(parent, entry), { recursive: true, force: true });
    }
  }
}

/** A folder created with mode 0700, parents included; an existing one is narrowed to it. */
async function privateFolder(folder: string): Promise<void> {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.chmod(folder, 0o700);
}

/**
 * Clones `source` into the cache, or fetches it there and checks out the
 * fetched commit detached. Every Git call carries the token only in its
 * environment; Git's messages pass through the redactor before they are
 * returned.
 */
export async function syncForgeClone(
  source: ForgeSource,
  options: ForgeCloneOptions,
): Promise<ForgeCloneResult> {
  const { forge, token, repository } = source;
  const cacheRoot = options.cacheRoot ?? defaultForgeCacheRoot();
  const target = forgeClonePath(cacheRoot, source);
  const url = cloneUrl(forge, repository);
  const env = forgeGitEnv(forge, token, options.env ?? process.env);
  const failed = (step: string, result: GitResult): ForgeCloneResult => {
    const rejected = isAuthenticationFailure(result) || /\b(?:401|403)\b/.test(result.stderr);
    const hint = rejected
      ? `the forge rejected the token in ${forge.tokenEnv}`
      : `forge ${forge.id}, token from ${forge.tokenEnv}`;
    return {
      ok: false,
      error: options.redact(`${step} ${url} failed (${hint}): ${describeGitFailure(result)}`),
    };
  };

  await privateFolder(cacheRoot);
  await privateFolder(path.dirname(target));
  const locked = await withPathLock(
    "mcp-serve-clone",
    target,
    { timeoutMs: options.lockTimeoutMs ?? CLONE_LOCK_TIMEOUT_MS },
    () => (source.bare ? syncBareLocked : syncLocked)(source, target, url, env, failed),
  );
  if (!locked.acquired) {
    return {
      ok: false,
      error: `${target}: another mate-mcp serve is still syncing it`,
    };
  }
  return locked.value;
}

/** The sync itself; the caller holds the clone's lock, so no partial beside it is live. */
async function syncLocked(
  source: ForgeSource,
  target: string,
  url: string,
  env: Record<string, string | undefined>,
  failed: (step: string, result: GitResult) => ForgeCloneResult,
): Promise<ForgeCloneResult> {
  const { ref } = source;
  await removeStalePartials(target);

  if (isDirectory(path.join(target, ".git"))) {
    const fetched = await runGit(
      target,
      ["fetch", "--quiet", "--filter=blob:none", "origin", ref ?? "HEAD"],
      env,
    );
    if (fetched.status !== 0) return failed("fetching", fetched);
    // Unchanged: no checkout, so a server already serving this tree sees no files move.
    const [head, fetchHead] = await Promise.all(
      ["HEAD", "FETCH_HEAD"].map((rev) =>
        runGit(target, ["rev-parse", "--verify", "-q", rev], env),
      ),
    );
    if (head!.status === 0 && head!.stdout === fetchHead!.stdout) return { ok: true, root: target };
    const checkout = await runGit(
      target,
      ["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"],
      env,
    );
    if (checkout.status !== 0) return failed("checking out", checkout);
    return { ok: true, root: target };
  }

  // Not a clone: whatever is there is Mate's own leftover, never served.
  await fs.rm(target, { recursive: true, force: true });
  const partial = `${target}${PARTIAL}${process.pid}`;
  const cloned = await runGit(
    path.dirname(target),
    [
      "clone",
      "--quiet",
      "--filter=blob:none",
      "--single-branch",
      ...(ref ? [`--branch=${ref}`] : []),
      "--",
      url,
      partial,
    ],
    env,
  );
  if (cloned.status !== 0) {
    await fs.rm(partial, { recursive: true, force: true });
    return failed("cloning", cloned);
  }
  const detached = await runGit(partial, ["checkout", "--quiet", "--detach"], env);
  if (detached.status !== 0) {
    await fs.rm(partial, { recursive: true, force: true });
    return failed("checking out", detached);
  }
  await fs.rename(partial, target);
  return { ok: true, root: target };
}

/** The commit `rev` names, tags peeled; null when it names none. */
async function commitOf(
  repository: string,
  rev: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  const result = await runGit(repository, ["rev-parse", "--verify", "-q", `${rev}^{commit}`], env);
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * The bare sync; the caller holds the clone's lock. Only the served commit's
 * objects are fetched, so every file is local and no read needs the token.
 */
async function syncBareLocked(
  source: ForgeSource,
  target: string,
  url: string,
  env: Record<string, string | undefined>,
  failed: (step: string, result: GitResult) => ForgeCloneResult,
): Promise<ForgeCloneResult> {
  const { ref } = source;
  await removeStalePartials(target);

  if (isDirectory(path.join(target, "objects"))) {
    const fetched = await runGit(
      target,
      ["fetch", "--quiet", "--depth=1", "origin", ref ?? "HEAD"],
      env,
    );
    if (fetched.status !== 0) return failed("fetching", fetched);
    const fetchedCommit = await commitOf(target, "FETCH_HEAD", env);
    if (!fetchedCommit) return failed("fetching", fetched);
    if ((await commitOf(target, "HEAD", env)) === fetchedCommit) return { ok: true, root: target };
    const moved = await runGit(target, ["update-ref", "--no-deref", "HEAD", fetchedCommit], env);
    if (moved.status !== 0) return failed("updating", moved);
    return { ok: true, root: target };
  }

  await fs.rm(target, { recursive: true, force: true });
  const partial = `${target}${PARTIAL}${process.pid}`;
  const cloned = await runGit(
    path.dirname(target),
    [
      "clone",
      "--quiet",
      "--bare",
      "--depth=1",
      "--single-branch",
      ...(ref ? [`--branch=${ref}`] : []),
      "--",
      url,
      partial,
    ],
    env,
  );
  if (cloned.status !== 0) {
    await fs.rm(partial, { recursive: true, force: true });
    return failed("cloning", cloned);
  }
  await fs.rename(partial, target);
  return { ok: true, root: target };
}
