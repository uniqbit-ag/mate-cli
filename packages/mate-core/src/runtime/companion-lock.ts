import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { mateHome } from "./runtime-directory";
import { errnoCode } from "./errno";
import { isLockContention } from "./lock-contention";
import { realpathSync } from "./real-path";

export interface CompanionLockOptions {
  homeDir?: string;
  /** `false` tries once and returns `acquired: false` at once when the lock is held. */
  wait?: boolean;
  timeoutMs?: number;
  pollMs?: number;
  /** Called once, when the lock is found held and the caller starts waiting. */
  onWait?: () => void;
}

export type CompanionLockResult<T> = { acquired: true; value: T } | { acquired: false };

function pathKey(keyPath: string): string {
  let resolved = path.resolve(keyPath);
  try {
    resolved = realpathSync(resolved);
  } catch {}
  return crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 32);
}

export function companionLockPath(companionPath: string, homeDir?: string): string {
  return path.join(mateHome(homeDir), "locks", `${pathKey(companionPath)}.lock`);
}

function pathLockPath(namespace: string, keyPath: string, homeDir?: string): string {
  return path.join(mateHome(homeDir), "locks", namespace, `${pathKey(keyPath)}.lock`);
}

const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();

const UNREADABLE_LOCK_GRACE_MS = 10_000;

/**
 * The holder id this process writes: its pid, then a tag of this run, so a
 * later process reusing the pid, as PID 1 in a container does, takes a lock
 * an earlier run left behind as stale. Earlier builds read only the pid.
 */
const LOCK_HOLDER = `${process.pid} ${crypto.randomBytes(8).toString("hex")}`;

async function holderAlive(lockPath: string, raw: string): Promise<boolean> {
  const [pidText = "", tag] = raw.trim().split(/\s+/);
  const pid = Number.parseInt(pidText, 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    const stat = await fs.stat(lockPath).catch(() => null);
    return stat !== null && Date.now() - stat.mtimeMs < UNREADABLE_LOCK_GRACE_MS;
  }
  if (pid === process.pid && tag !== undefined) return raw.trim() === LOCK_HOLDER;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

const LINK_ATTEMPTS = 20;
const LINK_RETRY_MS = 25;

/**
 * The holder's id is written to a private file first and hard-linked into
 * place, so the lock never exists without its holder: a contender reading an
 * empty file in between would otherwise take it as stale and remove it.
 */
async function tryAcquire(lockPath: string): Promise<boolean> {
  const tempPath = `${lockPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempPath, LOCK_HOLDER);
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fs.link(tempPath, lockPath);
        return true;
      } catch (error) {
        if (errnoCode(error) === "EEXIST") break;
        if (!isLockContention(error) || attempt >= LINK_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, LINK_RETRY_MS));
      }
    }
  } finally {
    await fs.rm(tempPath, { force: true });
  }
  const raw = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (raw === null || (await holderAlive(lockPath, raw))) return false;
  if ((await fs.readFile(lockPath, "utf8").catch(() => null)) === raw) {
    await fs.rm(lockPath, { force: true });
  }
  return false;
}

/**
 * Runs `task` while holding the companion's lock; `acquired: false` after the
 * bounded wait, or at once with `wait: false`. A caller already holding it in
 * this call chain runs `task` directly.
 */
export function withCompanionLock<T>(
  companionPath: string,
  options: CompanionLockOptions,
  task: () => Promise<T>,
): Promise<CompanionLockResult<T>> {
  return withLockFile(companionLockPath(companionPath, options.homeDir), options, task);
}

/** As {@link withCompanionLock}, for the lock file {@link pathLockPath} names. */
export function withPathLock<T>(
  namespace: string,
  keyPath: string,
  options: CompanionLockOptions,
  task: () => Promise<T>,
): Promise<CompanionLockResult<T>> {
  return withLockFile(pathLockPath(namespace, keyPath, options.homeDir), options, task);
}

async function withLockFile<T>(
  lockPath: string,
  options: CompanionLockOptions,
  task: () => Promise<T>,
): Promise<CompanionLockResult<T>> {
  const held = heldLocks.getStore() ?? new Set<string>();
  if (held.has(lockPath)) return { acquired: true, value: await task() };

  const timeoutMs = options.wait === false ? 0 : (options.timeoutMs ?? 30_000);
  const pollMs = options.pollMs ?? 200;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let waiting = false;
  while (!(await tryAcquire(lockPath))) {
    if (Date.now() >= deadline) return { acquired: false };
    if (!waiting) {
      waiting = true;
      options.onWait?.();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  try {
    return { acquired: true, value: await heldLocks.run(new Set([...held, lockPath]), task) };
  } finally {
    await fs.rm(lockPath, { force: true });
  }
}
