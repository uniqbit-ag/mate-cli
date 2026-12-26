import fs from "node:fs";
import path from "node:path";

import { managedRuntimes, type ManagedRuntimeId } from "./agent-runtimes";
import {
  COMPANION_SYNC_TTL_MS,
  FORK_VERDICT_TTL_MS,
  isCompanionSyncDue,
  readCachedForkRecord,
  readCompanionGitRecord,
  recordCompanionSync,
  recordCompanionSyncUnfinished,
  recordForkVerdict,
} from "./companion-git-state";
import {
  companionForkState,
  companionGit,
  describeGitFailure,
  GIT_QUERY_TIMEOUT_MS,
  isAuthenticationFailure,
  outputLines,
  type CompanionForkState,
  type CompanionGit,
} from "./companion-git";
import { withCompanionLock } from "./companion-lock";
import { hasLaunchEnvironment } from "./env";
import { errorMessage } from "./error-message";
import { FRAMEWORK_NAME } from "./framework";
import { inboxRefspec } from "./pending-records";
import { readCompanionPolicy } from "./policy";
import { discardSubmittedArrivals, planArrivals, type SubmittedLayout } from "./submitted-arrivals";
import { submittedLayouts } from "./submitted-layouts";

export const COMPANION_SYNC_COMMAND = `${FRAMEWORK_NAME} companion sync`;

export function launchCommand(runtime: ManagedRuntimeId): string {
  return `${FRAMEWORK_NAME} ${runtime}`;
}

export type StalenessAudience = ManagedRuntimeId;

const LAUNCH_NAMED_WHEN_NOTHING_WRAPPED: ManagedRuntimeId = "opencode";

export const COMPANION_SYNC_TIMEOUT_MS = 20_000;

/** `busy`: another operation held the companion lock; nothing ran and nothing is owed. */
export type UnattendedSyncStatus = "not-applicable" | "fresh" | "busy" | "complete" | "unfinished";

export interface UnattendedSyncOutcome {
  status: UnattendedSyncStatus;
  changed: boolean;
  companionPath: string;
  /** Set for `unfinished`: what a human must resolve. */
  reason?: string;
}

export interface UnattendedSyncOptions {
  ttlMs?: number;
  /** The operation's time budget, fallbacks included. */
  timeoutMs?: number;
  now?: Date;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  /**
   * `wait` (the default) queues behind another holder of the companion lock,
   * within the time budget; `try` skips at once, for a hook that must not
   * stall a session start.
   */
  lock?: "wait" | "try";
}

const UNFINISHED_GIT_PATHS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

async function hasGitPath(
  git: CompanionGit,
  companionPath: string,
  name: string,
): Promise<boolean> {
  const gitPath = await git.run(["rev-parse", "--git-path", name]);
  if (gitPath.status !== 0) return false;
  return fs.existsSync(path.resolve(companionPath, gitPath.stdout.trim()));
}

async function unfinishedGitPaths(git: CompanionGit, companionPath: string): Promise<string[]> {
  const present = await Promise.all(
    UNFINISHED_GIT_PATHS.map((name) => hasGitPath(git, companionPath, name)),
  );
  return UNFINISHED_GIT_PATHS.filter((_, index) => present[index]);
}

function notApplicable(companionPath: string): UnattendedSyncOutcome {
  return { status: "not-applicable", changed: false, companionPath };
}

function unfinished(
  companionPath: string,
  reason: string,
  homeDir: string | undefined,
): UnattendedSyncOutcome {
  recordCompanionSyncUnfinished(companionPath, reason, homeDir);
  return { status: "unfinished", changed: false, companionPath, reason };
}

export async function syncCompanionUnattended(
  companionPath: string,
  options: UnattendedSyncOptions = {},
): Promise<UnattendedSyncOutcome> {
  const {
    ttlMs = COMPANION_SYNC_TTL_MS,
    timeoutMs = COMPANION_SYNC_TIMEOUT_MS,
    now = new Date(),
    homeDir,
    env,
  } = options;

  if (!companionPath) return notApplicable(companionPath);
  if (!readCompanionPolicy(companionPath).gitAutoMode) return notApplicable(companionPath);
  if (!isCompanionSyncDue(companionPath, ttlMs, now, homeDir)) {
    return { status: "fresh", changed: false, companionPath };
  }

  const locked = await withCompanionLock(
    companionPath,
    { homeDir, wait: options.lock !== "try", timeoutMs },
    () => syncHoldingLock(companionPath, { timeoutMs, now, homeDir, env }),
  );
  return locked.acquired ? locked.value : { status: "busy", changed: false, companionPath };
}

async function syncHoldingLock(
  companionPath: string,
  options: {
    timeoutMs: number;
    now: Date;
    homeDir?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<UnattendedSyncOutcome> {
  const { timeoutMs, now, homeDir, env } = options;
  const git = companionGit(companionPath, {
    prompt: "never",
    budgetMs: timeoutMs,
    commandCapMs: GIT_QUERY_TIMEOUT_MS,
    env,
  });

  const target = await git.upstreamTarget();
  if (!target) return notApplicable(companionPath);

  const inProgress = await unfinishedGitPaths(git, companionPath);
  if (inProgress.length > 0) {
    return unfinished(
      companionPath,
      `an unfinished Git operation is in progress (${inProgress.join(", ")})`,
      homeDir,
    );
  }

  const fetch = await git.fetch([
    "--no-progress",
    target.remote,
    target.branch,
    inboxRefspec(target.remote),
  ]);
  if (fetch.status !== 0) {
    if (isAuthenticationFailure(fetch)) {
      return unfinished(companionPath, `fetching ${target.ref} needs Git authentication`, homeDir);
    }
    return unfinished(
      companionPath,
      `unable to fetch ${target.ref}: ${describeGitFailure(fetch)}`,
      homeDir,
    );
  }

  const fork = await git.forkState(target.ref);
  if (!fork) return notApplicable(companionPath);

  if (fork.behind === 0) {
    recordCompanionSync(companionPath, now, homeDir);
    return { status: "complete", changed: false, companionPath };
  }
  if (fork.ahead > 0) {
    return unfinished(
      companionPath,
      `history has diverged from ${target.ref} (${fork.ahead} ahead, ${fork.behind} behind)`,
      homeDir,
    );
  }

  const forwarded = await fastForward(git, companionPath, target.ref, homeDir);
  if (!forwarded.ok) return unfinished(companionPath, forwarded.reason, homeDir);
  recordCompanionSync(companionPath, now, homeDir);
  return { status: "complete", changed: true, companionPath };
}

type FastForwardResult = { ok: true } | { ok: false; reason: string };

function fastForwardBlocked(reason: string): FastForwardResult {
  return { ok: false, reason };
}

async function fastForward(
  git: CompanionGit,
  companionPath: string,
  ref: string,
  homeDir: string | undefined,
  layouts?: readonly SubmittedLayout[],
): Promise<FastForwardResult> {
  let discarded: Awaited<ReturnType<typeof discardSubmittedArrivals>>;
  try {
    const arrivals = await planArrivals(
      git,
      companionPath,
      ref,
      layouts ?? (await submittedLayouts(companionPath)),
      homeDir,
    );
    discarded = await discardSubmittedArrivals(git, companionPath, arrivals, homeDir);
  } catch (error) {
    return fastForwardBlocked(
      `submitted folders could not give way to their archives: ${errorMessage(error)}`,
    );
  }

  const merge = await git.run(["merge", "--ff-only", "--no-stat", "--no-progress", ref]);
  if (merge.status === 0) {
    await discarded.commit().catch(() => {});
    return { ok: true };
  }
  const lost = await discarded.restore().then(
    () => "",
    (error: unknown) => `; putting back discarded submitted folders failed: ${errorMessage(error)}`,
  );
  const dirty = await git.run([
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (dirty.status === 0 && outputLines(dirty.stdout).length > 0) {
    return fastForwardBlocked(`local changes block the fast-forward to ${ref}${lost}`);
  }
  return fastForwardBlocked(
    `unable to fast-forward to ${ref}: ${describeGitFailure(merge)}${lost}`,
  );
}

const ADOPT_LOCK_WAIT_MS = 5_000;

export interface AdoptOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  /** Layouts whose submitted folders give way to their arriving archives; the companion's by default. */
  layouts?: readonly SubmittedLayout[];
}

async function adoptHoldingLock(
  companionPath: string,
  branch: string,
  { homeDir, env, layouts }: AdoptOptions,
): Promise<boolean> {
  const git = companionGit(companionPath, {
    prompt: "never",
    budgetMs: COMPANION_SYNC_TIMEOUT_MS,
    commandCapMs: GIT_QUERY_TIMEOUT_MS,
    env,
  });
  const target = await git.upstreamTarget();
  if (!target || target.branch !== branch) return false;
  const fork = await git.forkState(target.ref);
  if (!fork || fork.ahead > 0 || fork.behind === 0) return false;
  if ((await unfinishedGitPaths(git, companionPath)).length > 0) return false;
  return (await fastForward(git, companionPath, target.ref, homeDir, layouts)).ok;
}

/**
 * Fast-forwards the checkout to `branch` of its upstream as last fetched or pushed, without a
 * fetch, so a commit Mate just pushed from a temporary worktree becomes the checkout's own and
 * plain Git keeps working there. Best effort, never throws: nothing happens when the checkout
 * tracks another branch, has commits of its own, is mid-operation or stays locked, or when local
 * changes block the fast-forward; the next synchronization then does it.
 */
export async function adoptUpstream(
  companionPath: string,
  branch: string,
  options: AdoptOptions = {},
): Promise<boolean> {
  try {
    const locked = await withCompanionLock(
      companionPath,
      { homeDir: options.homeDir, timeoutMs: ADOPT_LOCK_WAIT_MS },
      () => adoptHoldingLock(companionPath, branch, options),
    );
    return locked.acquired && locked.value;
  } catch {
    return false;
  }
}

/**
 * Operator-facing only. This text must never reach a model-visible channel: a
 * model told to run the command will run it unattended, with no terminal to
 * answer a credential prompt and no way to tell a fast-forward from a
 * conflicted rebase.
 */
export function unattendedSyncStalenessLines(
  outcome: UnattendedSyncOutcome,
  audience: StalenessAudience = "claude",
): string[] {
  if (outcome.status !== "unfinished") return [];
  const reason = outcome.reason ?? "unknown reason";
  if (audience === "opencode") return launchRecoveryStalenessLines(outcome, ["opencode"]);
  return [
    `companion Git synchronization unfinished: ${reason} — run \`${COMPANION_SYNC_COMMAND}\``,
  ];
}

export function launchRecoveryStalenessLines(
  outcome: UnattendedSyncOutcome,
  runtimes: readonly StalenessAudience[],
): string[] {
  if (outcome.status !== "unfinished") return [];
  const reason = outcome.reason ?? "unknown reason";
  const audience = new Set<ManagedRuntimeId>(
    runtimes.length > 0 ? runtimes : [LAUNCH_NAMED_WHEN_NOTHING_WRAPPED],
  );
  const launches = managedRuntimes().flatMap((runtime) =>
    audience.has(runtime) ? [`\`${launchCommand(runtime)}\``] : [],
  );
  return [`Companion not updated: ${reason}. Restart with ${launches.join(" or ")} to fix it.`];
}

export function persistedCompanionGitStalenessLines(
  companionPath: string,
  homeDir?: string,
  audience: StalenessAudience = "claude",
): string[] {
  if (!companionPath) return [];
  const reason = readCompanionGitRecord(companionPath, homeDir).unfinishedReason;
  if (!reason) return [];
  return unattendedSyncStalenessLines(
    { status: "unfinished", changed: false, companionPath, reason },
    audience,
  );
}

export interface ForkGuardOptions {
  ttlMs?: number;
  timeoutMs?: number;
  now?: Date;
  homeDir?: string;
}

export interface ForkRefusalOptions extends ForkGuardOptions {
  /** Absolute path being written; an ignored one is never refused. */
  target?: string;
}

/**
 * The verdict both runtimes' artifact guards share. Only the fork state is
 * cached per interval; once the companion has forked, the ignore check runs Git
 * per target, uncached. `null` means "no refusal" — including
 * every case in which the check could not be completed, because the guard must
 * never fail closed.
 */
export async function companionForkRefusal(
  env: Record<string, string | undefined>,
  companionPath: string,
  options: ForkRefusalOptions = {},
): Promise<string | null> {
  if (!companionPath) return null;
  if (hasLaunchEnvironment(env)) return null;
  if (!readCompanionPolicy(companionPath).gitAutoMode) return null;

  const fork = await cachedCompanionForkState(companionPath, options);
  if (!fork?.forked) return null;
  if (options.target && (await isIgnoredByCompanion(companionPath, options.target, options))) {
    return null;
  }
  return forkRefusalMessage(companionPath, fork);
}

// `icase`: a case-insensitive disk lands `kept.md` on a tracked `Kept.md`.
async function isIgnoredByCompanion(
  companionPath: string,
  target: string,
  { timeoutMs = GIT_QUERY_TIMEOUT_MS }: ForkGuardOptions,
): Promise<boolean> {
  const git = companionGit(companionPath, { prompt: "never", commandCapMs: timeoutMs });
  if ((await git.run(["check-ignore", "-q", "--", target])).status !== 0) return false;
  const tracked = await git.run(["ls-files", "-z", "--", `:(icase,literal)${target}`]);
  return tracked.status === 0 && tracked.stdout === "";
}

export async function cachedCompanionForkState(
  companionPath: string,
  options: ForkGuardOptions = {},
): Promise<CompanionForkState | null> {
  const {
    ttlMs = FORK_VERDICT_TTL_MS,
    timeoutMs = GIT_QUERY_TIMEOUT_MS,
    now = new Date(),
    homeDir,
  } = options;

  const cached = readCachedForkRecord(companionPath, ttlMs, now, homeDir);
  if (cached) {
    return {
      ahead: cached.ahead,
      behind: cached.behind,
      forked: cached.ahead > 0 && cached.behind > 0,
    };
  }

  const fork = await companionForkState(companionPath, timeoutMs);
  if (!fork) return null;
  recordForkVerdict(companionPath, { ahead: fork.ahead, behind: fork.behind }, now, homeDir);
  return fork;
}

export function forkRefusalMessage(companionPath: string, fork: CompanionForkState): string {
  return [
    `${FRAMEWORK_NAME} guardrail: the companion's history has forked from its upstream.`,
    ` companion: ${companionPath}`,
    ` ${fork.ahead} local commit(s) ahead, ${fork.behind} upstream commit(s) behind`,
    `Writing artifacts now risks losing work in the reconciliation. Run \`${COMPANION_SYNC_COMMAND}\` first.`,
  ].join("\n");
}
