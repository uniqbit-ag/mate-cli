import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  describeGitFailure,
  type GitResult,
  isAuthenticationFailure,
  isDirectory,
  isTransientRemoteFailure,
  mateHome,
  realPath,
  withPathLock,
} from "@uniqbit/mate-core/mcp-host";
import type { McpForgeConfig } from "./config";
import { forgeGitEnv } from "./forge-auth";
import type { Redactor } from "./redact";

export interface ForgeCloneSource {
  forge: McpForgeConfig;
  token: string;
  repository: string;
  /** Branch or tag; the remote's default branch when absent. */
  ref?: string;
  /**
   * Serve the bare clone itself, read from Git's objects. Otherwise the served
   * commit is checked out into a snapshot folder of this process beside the
   * clone, which never changes once written.
   */
  bare?: boolean;
}

export interface ForgeCloneOptions {
  /** Folder of the cache; `~/.mate/cache/mcp-serve` by default. */
  cacheRoot?: string;
  /** Environment the Git calls start from; the process environment by default. */
  env?: Record<string, string | undefined>;
  redact: Redactor;
  /** How long to wait for another process syncing the same clone; `busy` after it. */
  lockTimeoutMs?: number;
}

export type ForgeCloneResult =
  | {
      ok: true;
      /** The bare clone, or the snapshot folder of the served commit. */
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
      /** Another server held the clone past the wait; nothing was tried. */
      busy?: boolean;
      /** The forge answered, but a step on this machine failed; an earlier commit may be served. */
      local?: boolean;
    };

type ForgeCloneFailure = Extract<ForgeCloneResult, { ok: false }>;

const PARTIAL = ".partial-";
const MISSING_REMOTE_REF = /couldn't find remote ref/i;
/** Git's HTTP status text for 401 or 403; the URL in the same message may hold those digits too. */
const HTTP_REFUSED = /(?:returned error:|\bHTTP(?:\/[\d.]+)?) 40[13]\b/i;
/** HTTP failures of an unreachable or failing forge, beside Git's network failures. */
const UNREACHABLE = [
  /returned error: (?:5\d\d|408|429)\b/,
  /operation too slow/,
  /failed to connect/,
  /couldn't connect to server/,
  /rpc failed/,
];

/** TLS failures: an expired or intercepted certificate is no answer from the forge either. */
const TLS = /\bssl\b|ssl_|certificate|gnutls|schannel|\btls\b/;
/** Failures of this machine: a stale lock, a full or read-only disk, a broken clone. */
const LOCAL = [
  /unable to create '[^']*\.lock'/,
  /no space left on device/,
  /disk quota exceeded/,
  /read-only file system/,
  /unable to write|failed to write|write error/,
  /not a git repository/,
  /corrupt|bad object|missing object/,
  /permission denied(?! \(publickey\))/,
];

/**
 * Git's output with the URL, any other URL, the clone's path and the repository
 * replaced, lowercased, so a name such as `acme/tls-proxy` never reads as a
 * failure kind.
 */
function failureText(result: GitResult, names: readonly string[]): string {
  let output = `${result.stderr}\n${result.stdout}`;
  for (const name of names.toSorted((a, b) => b.length - a.length)) {
    if (!name) continue;
    output = output.replace(
      new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
      "<name>",
    );
  }
  return output.replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s'"]+/gi, "<url>").toLowerCase();
}

/** The forge did not answer, as opposed to answering with a refusal such as an unknown ref. */
function isUnreachable(cleaned: GitResult): boolean {
  const output = cleaned.stderr;
  return (
    isTransientRemoteFailure(cleaned) ||
    TLS.test(output) ||
    UNREACHABLE.some((pattern) => pattern.test(output))
  );
}

function isLocalFailure(output: string): boolean {
  return LOCAL.some((pattern) => pattern.test(output));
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

/**
 * `<cacheRoot>/<forge id>/<host>/<sub-path>/<repository>`; a port joins the
 * host with `_`, an IPv6 address drops its brackets and spells `:` as `-`. The forge id keeps forges of one URL but different tokens
 * apart, so none serves a commit only another's token could fetch.
 */
export function forgeCachePath(
  cacheRoot: string,
  forge: McpForgeConfig,
  repository: string,
): string {
  const url = new URL(forge.url);
  const subPath = url.pathname.split("/").filter(Boolean);
  const host = url.hostname.replace(/^\[|\]$/g, "").replaceAll(":", "-");
  return path.join(
    cacheRoot,
    forge.id,
    url.port ? `${host}_${url.port}` : host,
    ...subPath,
    ...repository.split("/"),
  );
}

/** `%`, `/` and uppercase letters as `%` and their hex code, so refs differing only in case never share a folder. */
function encodeRef(ref: string): string {
  return ref.replace(/[%/A-Z]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The clone of `source`, always bare, with its `ref` (`%` as `%25`, `/` as
 * `%2F`, an uppercase letter as `%` and its hex code) in the name, so servers
 * of different refs never share one, even on a case-insensitive file system. A Working
 * Repository's is `<repository>[~<ref>].git`, a companion's
 * `<repository>~~companion.git`: neither repository names nor refs hold `~`,
 * and a ref is never empty, so no two sources share a name. The config
 * refuses a segment ending in `.git`, so no other source's clone can lie inside one.
 */
export function forgeClonePath(cacheRoot: string, source: ForgeCloneSource): string {
  const target = forgeCachePath(cacheRoot, source.forge, source.repository);
  const ref = source.ref ? `~${encodeRef(source.ref)}` : "";
  return `${target}${ref}${source.bare ? "" : "~~companion"}.git`;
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

/** Removes the `<name>.partial-<pid>` folders a failed run left beside `target`. */
async function removeStalePartials(target: string): Promise<void> {
  const parent = path.dirname(target);
  const name = `${path.basename(target)}${PARTIAL}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const partial = new RegExp(`^${name}\\d+$`, "i");
  for (const entry of await fs.readdir(parent)) {
    if (partial.test(entry)) {
      await fs.rm(path.join(parent, entry), { recursive: true, force: true });
    }
  }
}

const SNAPSHOT = "@";
/** One ref per server run keeping the commit it serves from a bare clone, so Git's automatic gc never prunes it. */
const PIN = "refs/mate-serve/";
/**
 * This run's snapshots and pin: its pid and a random tag, so a later process
 * reusing the pid, as PID 1 in a container does, never takes them for its own.
 */
export const SERVE_OWNER = `${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
/** A pin's owner; one without a run tag is an earlier build's. */
const OWNER = /^(\d+)(?:\.[0-9a-f]{8})?$/;
/** A snapshot folder, its partial, its index or its tombstone, after `@`: owner and pid captured. */
const SNAPSHOT_NAME =
  /^((\d+)(?:\.[0-9a-f]{8})?)-(?:[0-9a-f]{40}|[0-9a-f]{64})(?:\.partial|\.index|\.retired-\d+)?$/;
/** A served snapshot folder itself, after `@`. */
const SERVED_NAME = /^(\d+\.[0-9a-f]{8})-(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A lock file Git left in a clone is taken as stale after this long; the clone lock keeps other servers out. */
const STALE_GIT_LOCK_MS = 10 * 60 * 1000;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when `owner`, a pid and run tag, is an earlier run of this pid or a process no longer running. */
function isOrphan(owner: string, pid: string): boolean {
  if (owner === SERVE_OWNER) return false;
  return Number(pid) === process.pid || !isRunning(Number(pid));
}

/** Removes the snapshot folders of `target` whose server is no longer running. */
async function removeOrphanSnapshots(target: string): Promise<void> {
  const parent = path.dirname(target);
  // Lowercased: a clone spelled in another case is this folder on a case-insensitive file system.
  const prefix = `${path.basename(target)}${SNAPSHOT}`.toLowerCase();
  for (const entry of await fs.readdir(parent)) {
    if (!entry.toLowerCase().startsWith(prefix)) continue;
    const match = SNAPSHOT_NAME.exec(entry.slice(prefix.length));
    if (match && isOrphan(match[1]!, match[2]!)) {
      await fs.rm(path.join(parent, entry), { recursive: true, force: true });
    }
  }
}

/** Removes the lock files a killed Git call left at the top of the clone `target`. */
async function removeStaleGitLocks(target: string): Promise<void> {
  for (const entry of await fs.readdir(target)) {
    if (!entry.endsWith(".lock")) continue;
    const file = path.join(target, entry);
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile() && Date.now() - stat.mtimeMs > STALE_GIT_LOCK_MS) {
      await fs.rm(file, { force: true });
    }
  }
}

/** Removes the pins of servers that no longer run. */
async function removeOrphanPins(
  target: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const listed = await runGit(target, ["for-each-ref", "--format=%(refname)", PIN], env);
  if (listed.status !== 0) return;
  for (const ref of listed.stdout.split("\n").filter(Boolean)) {
    const owner = ref.slice(PIN.length);
    const pid = OWNER.exec(owner)?.[1];
    if (pid && isOrphan(owner, pid)) {
      await runGit(target, ["update-ref", "-d", ref], env);
    }
  }
}

/** A snapshot's key: its real parent and its name, stable while it is renamed away. */
function snapshotKey(snapshot: string): string {
  return path.join(realPath(path.dirname(snapshot)), path.basename(snapshot));
}

/** How many served sources hold each snapshot folder of this process. */
const holds = new Map<string, number>();
/** Snapshot folders being moved aside for removal, until moved. */
const removing = new Map<string, Promise<void>>();
let tombstones = 0;

/**
 * The snapshot folder of `commit` for this process, checked out from the bare
 * clone `target` through a private index, and held once for the caller.
 * Written once under a partial name, then renamed, so a folder that exists is
 * complete.
 */
async function snapshotOf(
  target: string,
  commit: string,
  env: Record<string, string | undefined>,
): Promise<{ ok: true; root: string } | { ok: false; error: string; local: true }> {
  const snapshot = `${target}${SNAPSHOT}${SERVE_OWNER}-${commit}`;
  const key = snapshotKey(snapshot);
  // A removal already moving it away finishes first, so it is checked out again.
  while (removing.has(key)) await removing.get(key);
  if (isDirectory(snapshot)) {
    holds.set(key, (holds.get(key) ?? 0) + 1);
    return { ok: true, root: snapshot };
  }
  const partial = `${snapshot}.partial`;
  const index = `${snapshot}.index`;
  const cleanup = () =>
    Promise.all([fs.rm(partial, { recursive: true, force: true }), fs.rm(index, { force: true })]);
  await cleanup();
  await fs.mkdir(partial, { mode: 0o700 });
  const withIndex = { ...env, GIT_INDEX_FILE: index };
  const read = await runGit(target, ["read-tree", commit], withIndex);
  const written =
    read.status === 0
      ? await runGit(target, ["--work-tree", partial, "checkout-index", "-a", "-f"], withIndex)
      : read;
  if (written.status !== 0) {
    await cleanup();
    return {
      ok: false,
      error: `${target}: checking out ${commit} failed: ${describeGitFailure(written)}`,
      local: true,
    };
  }
  await fs.rm(index, { force: true });
  await fs.rename(partial, snapshot);
  holds.set(key, (holds.get(key) ?? 0) + 1);
  return { ok: true, root: snapshot };
}

/**
 * Drops one hold of a snapshot folder a sync returned; the last one removes
 * it. A path no sync holds, such as a bare clone, is left alone.
 */
export async function releaseSnapshot(root: string): Promise<void> {
  const key = snapshotKey(root);
  const held = holds.get(key);
  if (held === undefined) return;
  if (held > 1) {
    holds.set(key, held - 1);
    return;
  }
  holds.delete(key);
  await retireSnapshot(key);
}

/**
 * Removes a snapshot folder this process served; any other path is left
 * alone. It is first renamed aside, so a sync never serves it half removed.
 */
export async function retireSnapshot(root: string): Promise<void> {
  const name = path.basename(root);
  const at = name.lastIndexOf(SNAPSHOT);
  if (at < 0 || SERVED_NAME.exec(name.slice(at + 1))?.[1] !== SERVE_OWNER) return;
  const key = snapshotKey(root);
  tombstones += 1;
  const tombstone = `${key}.retired-${tombstones}`;
  const moved = fs.rename(key, tombstone).then(
    () => true,
    () => false,
  );
  const done = moved.then(() => undefined);
  removing.set(key, done);
  try {
    if (!(await moved)) return;
  } finally {
    if (removing.get(key) === done) removing.delete(key);
  }
  await fs.rm(tombstone, { recursive: true, force: true });
}

/** A folder created with mode 0700, parents included; an existing one is narrowed to it. */
async function privateFolder(folder: string): Promise<void> {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.chmod(folder, 0o700);
}

/**
 * Clones `source` bare into the cache, or fetches it there, keeping only the
 * served commit; a companion's commit is then checked out into a snapshot,
 * held for the caller until {@link releaseSnapshot}. Every Git call carries
 * the token only in its environment; Git's messages pass through the redactor
 * before they are returned.
 */
export async function syncForgeClone(
  source: ForgeCloneSource,
  options: ForgeCloneOptions,
): Promise<ForgeCloneResult> {
  const { forge, token, repository } = source;
  const cacheRoot = options.cacheRoot ?? defaultForgeCacheRoot();
  const target = forgeClonePath(cacheRoot, source);
  const url = cloneUrl(forge, repository);
  const env = forgeGitEnv(forge, token, options.env ?? process.env);
  const failed = (step: string, result: GitResult): ForgeCloneFailure => {
    const output = failureText(result, [url, forge.url, target, repository]);
    const cleaned: GitResult = { ...result, stderr: output, stdout: "" };
    const rejected = isAuthenticationFailure(cleaned) || HTTP_REFUSED.test(output);
    const hint = rejected
      ? `the forge rejected the token in ${forge.tokenEnv}`
      : `forge ${forge.id}, token from ${forge.tokenEnv}`;
    const kind = rejected
      ? { rejected }
      : isUnreachable(cleaned)
        ? { unreachable: true }
        : isLocalFailure(output)
          ? { local: true }
          : {};
    return {
      ok: false,
      error: options.redact(`${step} ${url} failed (${hint}): ${describeGitFailure(result)}`),
      ...kind,
    };
  };

  await privateFolder(cacheRoot);
  await privateFolder(path.dirname(target));
  const locked = await withPathLock(
    CLONE_LOCK,
    await cloneLockKey(target),
    { timeoutMs: options.lockTimeoutMs ?? CLONE_LOCK_TIMEOUT_MS },
    () => syncLocked(source, target, url, env, failed),
  );
  if (!locked.acquired) {
    return {
      ok: false,
      error: `${target}: another mate-mcp serve is still syncing it`,
      busy: true,
    };
  }
  return locked.value;
}

export const CLONE_LOCK = "mcp-serve-clone";

/**
 * The key of the lock of the clone `target`, whose parent exists: the real
 * parent, lowercased, as names differing only in case are one folder on a
 * case-insensitive file system, with a `~lock` suffix no folder ever has, so
 * the lock never resolves through the clone and every server names one lock
 * whether or not the clone exists yet.
 */
export async function cloneLockKey(target: string): Promise<string> {
  const real = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
  return `${real.toLowerCase()}~lock`;
}

/** The result serving `commit`: the clone itself, or this process's snapshot of it. */
async function served(
  source: ForgeCloneSource,
  target: string,
  commit: string,
  env: Record<string, string | undefined>,
  stale?: string,
): Promise<ForgeCloneResult> {
  const extra = stale ? { stale } : {};
  if (source.bare) {
    const pinned = await runGit(target, ["update-ref", `${PIN}${SERVE_OWNER}`, commit], env);
    if (pinned.status !== 0) {
      return {
        ok: false,
        error: `${target}: pinning ${commit} failed: ${describeGitFailure(pinned)}`,
        local: true,
      };
    }
    return { ok: true, root: target, commit, ...extra };
  }
  const snapshot = await snapshotOf(target, commit, env);
  if (!snapshot.ok) return snapshot;
  return { ok: true, root: snapshot.root, commit, ...extra };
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
  source: ForgeCloneSource,
  target: string,
  url: string,
  env: Record<string, string | undefined>,
  failed: (step: string, result: GitResult) => ForgeCloneFailure,
): Promise<ForgeCloneResult> {
  const { ref } = source;
  await removeStalePartials(target);
  await removeOrphanSnapshots(target);

  if (isDirectory(path.join(target, "objects"))) {
    await removeStaleGitLocks(target);
    await removeOrphanPins(target, env);
    // gc in the foreground: no Git call outlives the clone lock and holds a lock file past it.
    const fetchRef = (spec: string) =>
      runGit(
        target,
        ["-c", "gc.autoDetach=false", "fetch", "--quiet", "--depth=1", url, spec],
        env,
      );
    // `git clone --branch` prefers a branch to a same-named tag, while a short name in `git fetch` prefers the tag.
    let fetched = await fetchRef(ref ? `refs/heads/${ref}` : "HEAD");
    if (ref && fetched.status !== 0 && MISSING_REMOTE_REF.test(fetched.stderr)) {
      const tag = await fetchRef(`refs/tags/${ref}`);
      if (tag.status === 0 || !MISSING_REMOTE_REF.test(tag.stderr)) fetched = tag;
    }
    const head = await commitOf(target, "HEAD", env);
    const fetchedCommit = fetched.status === 0 ? await commitOf(target, "FETCH_HEAD", env) : null;
    if (!fetchedCommit) {
      const failure = failed("fetching", fetched);
      // An unreachable forge or a failure on this machine serves the commit fetched last; a rejected token or an unknown ref serves nothing.
      if (!(failure.unreachable || failure.local) || !head) return failure;
      return served(source, target, head, env, failure.error);
    }
    if (head !== fetchedCommit) {
      const moved = await runGit(target, ["update-ref", "--no-deref", "HEAD", fetchedCommit], env);
      if (moved.status !== 0) {
        return {
          ok: false,
          error: `${target}: updating HEAD failed: ${describeGitFailure(moved)}`,
          local: true,
        };
      }
    }
    return served(source, target, fetchedCommit, env);
  }

  // Not a clone: whatever is there is Mate's own leftover, never served.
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
  const commit = await commitOf(target, "HEAD", env);
  if (!commit) return { ok: false, error: `${target}: the clone has no commit` };
  return served(source, target, commit, env);
}
