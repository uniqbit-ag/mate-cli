import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import {
  describeGitFailure,
  type GitResult,
  isAuthenticationFailure,
  isDirectory,
  isTransientRemoteFailure,
  mateHome,
  withPathLock,
} from "@uniqbit/mate-core/mcp-host";
import type { McpForgeConfig } from "./config";
import { forgeGitEnv } from "./forge-auth";
import type { Redactor } from "./redact";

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

export type ForgeCloneResult =
  | {
      ok: true;
      root: string;
      /** The commit served. */
      commit: string;
      /** Why the fetch failed when the clone's earlier commit is served instead. */
      stale?: string;
    }
  | {
      ok: false;
      error: string;
      /** The forge refused the token; no earlier commit is served then. */
      rejected?: boolean;
      /** The forge could not be reached: an earlier commit may be served. */
      unreachable?: boolean;
    };

type ForgeCloneFailure = Extract<ForgeCloneResult, { ok: false }>;

const PARTIAL = ".partial-";
/** HTTP failures of an unreachable or failing forge, beside Git's network failures. */
const UNREACHABLE = [
  /returned error: 5\d\d/,
  /operation too slow/,
  /failed to connect/,
  /couldn't connect to server/,
  /rpc failed/,
];

/** The forge did not answer, as opposed to answering with a refusal such as an unknown ref. */
function isUnreachable(result: GitResult): boolean {
  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return isTransientRemoteFailure(result) || UNREACHABLE.some((pattern) => pattern.test(output));
}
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
  const failed = (step: string, result: GitResult): ForgeCloneFailure => {
    const rejected = isAuthenticationFailure(result) || /\b(?:401|403)\b/.test(result.stderr);
    const hint = rejected
      ? `the forge rejected the token in ${forge.tokenEnv}`
      : `forge ${forge.id}, token from ${forge.tokenEnv}`;
    return {
      ok: false,
      error: options.redact(`${step} ${url} failed (${hint}): ${describeGitFailure(result)}`),
      ...(rejected ? { rejected } : isUnreachable(result) ? { unreachable: true } : {}),
    };
  };

  await privateFolder(cacheRoot);
  await privateFolder(path.dirname(target));
  // Keyed by the real parent, which exists now, so every server names one lock
  // whether or not the clone exists yet.
  const lockKey = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
  const locked = await withPathLock(
    "mcp-serve-clone",
    lockKey,
    { timeoutMs: options.lockTimeoutMs ?? CLONE_LOCK_TIMEOUT_MS },
    () => syncLocked(source, target, url, env, failed),
  );
  if (!locked.acquired) {
    const busy = `${target}: another mate-mcp serve is still syncing it`;
    const commit = isDirectory(path.join(target, source.bare ? "objects" : ".git"))
      ? await commitOf(target, "HEAD", env)
      : null;
    return commit ? { ok: true, root: target, commit, stale: busy } : { ok: false, error: busy };
  }
  return locked.value;
}

async function commitOf(
  repository: string,
  rev: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  const result = await runGit(repository, ["rev-parse", "--verify", "-q", `${rev}^{commit}`], env);
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The sync itself; the caller holds the clone's lock, so no partial beside it is live. */
async function syncLocked(
  source: ForgeSource,
  target: string,
  url: string,
  env: Record<string, string | undefined>,
  failed: (step: string, result: GitResult) => ForgeCloneFailure,
): Promise<ForgeCloneResult> {
  const { ref, bare } = source;
  const history = bare ? "--depth=1" : "--filter=blob:none";
  await removeStalePartials(target);

  if (isDirectory(path.join(target, bare ? "objects" : ".git"))) {
    const fetched = await runGit(
      target,
      ["fetch", "--quiet", history, "origin", ref ?? "HEAD"],
      env,
    );
    const served = await commitOf(target, "HEAD", env);
    const fetchedCommit = fetched.status === 0 ? await commitOf(target, "FETCH_HEAD", env) : null;
    if (!fetchedCommit) {
      const failure = failed("fetching", fetched);
      // Only an unreachable forge serves the commit fetched last; a rejected token or an unknown ref serves nothing.
      if (!failure.unreachable || !served) return failure;
      return { ok: true, root: target, commit: served, stale: failure.error };
    }
    // Unchanged: nothing moves, so a server already serving this commit sees no change.
    if (served !== fetchedCommit) {
      const moved = await runGit(
        target,
        bare
          ? ["update-ref", "--no-deref", "HEAD", fetchedCommit]
          : ["checkout", "--quiet", "--force", "--detach", fetchedCommit],
        env,
      );
      if (moved.status !== 0) return failed(bare ? "updating" : "checking out", moved);
    }
    return { ok: true, root: target, commit: fetchedCommit };
  }

  // Not a clone: whatever is there is Mate's own leftover, never served.
  await fs.rm(target, { recursive: true, force: true });
  const partial = `${target}${PARTIAL}${process.pid}`;
  const cloned = await runGit(
    path.dirname(target),
    [
      "clone",
      "--quiet",
      ...(bare ? ["--bare"] : []),
      history,
      "--single-branch",
      ...(ref ? [`--branch=${ref}`] : []),
      "--",
      url,
      partial,
    ],
    env,
  );
  const ready =
    cloned.status === 0 && !bare
      ? await runGit(partial, ["checkout", "--quiet", "--detach"], env)
      : cloned;
  if (ready.status !== 0) {
    await fs.rm(partial, { recursive: true, force: true });
    return failed(cloned.status !== 0 ? "cloning" : "checking out", ready);
  }
  await fs.rename(partial, target);
  const commit = await commitOf(target, "HEAD", env);
  if (!commit) return { ok: false, error: `${target}: the clone has no commit` };
  return { ok: true, root: target, commit };
}
