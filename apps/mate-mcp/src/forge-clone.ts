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
const HTTP_REFUSED = /(?:returned error:|\bHTTP(?:\/[\d.]+)?) 40[13]\b/i;
const UNREACHABLE = [
  /returned error: (?:5\d\d|408|429)\b/,
  /operation too slow/,
  /failed to connect/,
  /couldn't connect to server/,
  /rpc failed/,
];

const TLS = /\bssl\b|ssl_|certificate|gnutls|schannel|\btls\b/;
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
const CLONE_LOCK_TIMEOUT_MS = 10 * 60 * 1000;

export function defaultForgeCacheRoot(): string {
  return path.join(mateHome(), "cache", "mcp-serve");
}

export function cloneUrl(forge: McpForgeConfig, repository: string): string {
  return `${forge.url}/${repository}.git`;
}

/**
 * `<cacheRoot>/<forge id>/<host>/<sub-path>/<repository>`; a port joins the
 * host with `_`, an IPv6 address drops its brackets, and a `:` in the host or sub-path becomes `-`.
 */
export function forgeCachePath(
  cacheRoot: string,
  forge: McpForgeConfig,
  repository: string,
): string {
  const url = new URL(forge.url);
  const subPath = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.replaceAll(":", "-"));
  const host = url.hostname.replace(/^\[|\]$/g, "").replaceAll(":", "-");
  return path.join(
    cacheRoot,
    forge.id,
    url.port ? `${host}_${url.port}` : host,
    ...subPath,
    ...repository.split("/"),
  );
}

function encodeRef(ref: string): string {
  return ref.replace(/[%/A-Z]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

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
const RUN_TAG = String.raw`\.[0-9a-f]{8}`;
const RUN_TAG_OR_LEGACY_UNTAGGED = `(?:${RUN_TAG})?`;
const COMMIT = "(?:[0-9a-f]{40}|[0-9a-f]{64})";
const OWNER = new RegExp(String.raw`^(\d+)${RUN_TAG_OR_LEGACY_UNTAGGED}$`);
const SNAPSHOT_NAME = new RegExp(
  String.raw`^((\d+)${RUN_TAG_OR_LEGACY_UNTAGGED})-${COMMIT}(?:\.partial|\.index|\.retired-\d+)?$`,
);
const SERVED_NAME = new RegExp(String.raw`^(\d+${RUN_TAG})-${COMMIT}$`);
const STALE_GIT_LOCK_MS = 10 * 60 * 1000;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isOrphan(owner: string, pid: string): boolean {
  if (owner === SERVE_OWNER) return false;
  return Number(pid) === process.pid || !isRunning(Number(pid));
}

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

function snapshotKey(snapshot: string): string {
  return path.join(realPath(path.dirname(snapshot)), path.basename(snapshot));
}

const holds = new Map<string, number>();
const removing = new Map<string, Promise<void>>();
let tombstones = 0;

async function snapshotOf(
  target: string,
  commit: string,
  env: Record<string, string | undefined>,
): Promise<{ ok: true; root: string } | { ok: false; error: string; local: true }> {
  const snapshot = `${target}${SNAPSHOT}${SERVE_OWNER}-${commit}`;
  const key = snapshotKey(snapshot);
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
      ? // Git cannot enter a work tree whose path passes Windows' 260 characters, but it writes there.
        await runGit(
          target,
          [
            "--work-tree",
            target,
            "checkout-index",
            "-a",
            "-f",
            `--prefix=${partial.replaceAll(path.sep, "/")}/`,
          ],
          withIndex,
        )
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

/** Removes a snapshot folder this process served; any other path is left alone. */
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
