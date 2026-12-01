import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../../../framework";
import {
  companionGit,
  isTransientRemoteFailure,
  type NetworkGitResult,
} from "../../../../runtime/companion-git";

export interface RebaseResult {
  ok: boolean;
  conflictedPaths: string[];
}

export interface PushResult {
  ok: boolean;
  error: string;
  /** The failure may clear on its own (authentication rejection or network); retries are spent. */
  transient?: boolean;
}

/** A fetch failure; `transient` as on `PushResult`. */
export class RemoteFetchError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
    this.name = "RemoteFetchError";
  }
}

export type WorkingTreeChange = "new" | "modified" | "deleted";

/**
 * Git operations the finish engine needs, injectable for deterministic tests. All
 * operations run against the companion working tree.
 */
export interface GitOps {
  /** Checked-out branch name, or null in a detached HEAD. */
  currentBranch(): Promise<string | null>;
  /** Branch publication is allowed on: remote HEAD, then `init.defaultBranch`, then `main`. */
  defaultBranch(): Promise<string>;
  /** Paths with uncommitted changes (porcelain), for scope-aware guards. */
  changedPaths(): Promise<string[]>;
  /** Git change kind by path, for consumers that need new versus modified metadata. */
  changedPathKinds?(): Promise<Record<string, WorkingTreeChange>>;
  /** Paths already present in the index. */
  stagedPaths(): Promise<string[]>;
  /** Stage the given pathspecs. */
  add(paths: string[]): Promise<void>;
  /** True when the index has staged changes, optionally limited to pathspecs. */
  hasStagedChanges(paths?: string[]): Promise<boolean>;
  /**
   * Commit only the supplied pathspecs, leaving unrelated staged work untouched.
   * `removed`: cached removals (`git rm --cached`) committed as deletions although
   * their files stay on disk.
   */
  commit(
    message: string,
    paths?: string[],
    options?: { removed?: readonly string[] },
  ): Promise<void>;
  hasUpstream(): Promise<boolean>;
  /** Throws `RemoteFetchError` once transient failures have used up their retries. */
  fetch(): Promise<void>;
  rebaseOntoUpstream(): Promise<RebaseResult>;
  /** Push the branch, with any annotated tag an older Mate version created (`--follow-tags`). */
  push(): Promise<PushResult>;
  /** The commit `HEAD` names; null without one. */
  headCommit?(): Promise<string | null>;
}

export interface GitOpsOptions {
  /** Environment Git runs with. */
  env?: Record<string, string | undefined>;
  /** Waits between retries of a remote step; injectable so tests do not sleep. */
  sleep?: (ms: number) => Promise<void>;
}

/** Waits before the second and third attempt of a remote step. */
const REMOTE_RETRY_DELAYS_MS = [1_000, 3_000];

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withRemoteRetry(
  attempt: () => Promise<NetworkGitResult>,
  sleep: (ms: number) => Promise<void>,
): Promise<NetworkGitResult> {
  let result = await attempt();
  for (const delay of REMOTE_RETRY_DELAYS_MS) {
    if (!isTransientRemoteFailure(result)) break;
    // oxlint-disable-next-line no-await-in-loop -- retry with backoff
    await sleep(delay);
    // oxlint-disable-next-line no-await-in-loop -- retry with backoff
    result = await attempt();
  }
  return result;
}

function remoteFailureDetail(result: NetworkGitResult): string {
  return result.stderr.trim() || result.stdout.trim() || "unknown Git error";
}

function resolvedPath(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function assertSafeCompanionRoot(companionPath: string, workingRepoPath?: string): void {
  const companionRoot = resolvedPath(companionPath);
  const workingRoot = workingRepoPath ? resolvedPath(workingRepoPath) : undefined;

  if (workingRoot && companionRoot === workingRoot) {
    throw new Error(
      "mate: refusing finish Git operations because companion and working repo are identical",
    );
  }

  try {
    fs.statSync(path.join(companionRoot, ".git"));
  } catch {
    throw new Error(
      `mate: refusing finish Git operations because companion is not a Git root: ${companionRoot}`,
    );
  }
}

// `git status --porcelain` lines are `XY <path>`, or `XY <old> -> <new>` for renames.
function parsePorcelainPath(line: string): string {
  const body = line.slice(3);
  const arrow = body.indexOf(" -> ");
  return arrow === -1 ? body : body.slice(arrow + 4);
}

function parsePorcelainKind(line: string): WorkingTreeChange {
  const status = line.slice(0, 2);
  if (status.includes("D")) return "deleted";
  return /[?A]/.test(status) ? "new" : "modified";
}

/** `ls-files --stage -z` output (`<mode> <sha> <stage>\t<path>`) as `update-index` arguments. */
function cacheInfoArgs(stageOutput: string): string[] {
  return stageOutput
    .split("\0")
    .filter(Boolean)
    .flatMap((line) => {
      const tab = line.indexOf("\t");
      const [mode, sha] = line.slice(0, tab).split(" ");
      return ["--cacheinfo", `${mode},${sha},${line.slice(tab + 1)}`];
    });
}

/** Read-only index queries, so they may run concurrently; input order is kept. */
async function filterPaths(
  paths: string[],
  keep: (filePath: string) => Promise<boolean>,
): Promise<string[]> {
  const kept = await Promise.all(paths.map(keep));
  return paths.filter((_, index) => kept[index]);
}

export function defaultGitOps(
  companionPath: string,
  workingRepoPath = process.env.MATE_REPO_PATH,
  options: GitOpsOptions = {},
): GitOps {
  assertSafeCompanionRoot(companionPath, workingRepoPath);
  const git = companionGit(companionPath, { prompt: "never", env: options.env });
  const sleep = options.sleep ?? sleepFor;
  const exec = async (args: readonly string[]) => {
    const res = await git.run(args);
    return { status: res.status, out: res.stdout.trimEnd(), err: res.stderr.trim() };
  };
  const execOrThrow = async (args: string[]) => {
    const res = await exec(args);
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.err || res.out}`);
    }
    return res;
  };
  /**
   * `git commit -- <paths>` restages each path from the working tree, so it would
   * commit a cached removal's file again. This stages the other paths as that would,
   * then commits a temporary index: HEAD plus the real index's state of `paths`.
   * Other staged work stays staged.
   */
  const commitWithRemovals = async (message: string, paths: string[], removed: Set<string>) => {
    const unmerged = (await execOrThrow(["ls-files", "--unmerged", "--", ...paths])).out;
    if (unmerged.length > 0) {
      throw new Error("git commit failed: the index has unresolved conflicts");
    }
    // A path gone from disk and index is already staged; `git add` would reject it.
    const others = await filterPaths(
      paths.filter((filePath) => !removed.has(filePath)),
      async (filePath) =>
        fs.existsSync(path.join(companionPath, filePath)) ||
        (await exec(["ls-files", "--cached", "--", filePath])).out.length > 0,
    );
    if (others.length > 0) await execOrThrow(["add", "-A", "--", ...others]);
    const entries = cacheInfoArgs(
      (await execOrThrow(["ls-files", "--stage", "-z", "--", ...paths])).out,
    );
    const indexFile = path.resolve(
      companionPath,
      (
        await execOrThrow([
          "rev-parse",
          "--git-path",
          `${FRAMEWORK_NAME}-commit-index-${randomUUID()}`,
        ])
      ).out,
    );
    const indexGit = companionGit(companionPath, {
      prompt: "never",
      env: options.env,
      indexFile,
    });
    const runOrThrow = async (args: string[]) => {
      const res = await indexGit.run(args);
      if (res.status !== 0) {
        throw new Error(`git ${args[0]} failed: ${res.stderr.trim() || res.stdout.trim()}`);
      }
    };
    try {
      await runOrThrow(["read-tree", "HEAD"]);
      await runOrThrow(["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...paths]);
      if (entries.length > 0) await runOrThrow(["update-index", "--add", ...entries]);
      await runOrThrow(["commit", "-m", message]);
    } finally {
      fs.rmSync(indexFile, { force: true });
    }
  };
  return {
    async currentBranch() {
      const res = await exec(["symbolic-ref", "--quiet", "--short", "HEAD"]);
      return res.status === 0 && res.out.length > 0 ? res.out : null;
    },
    async defaultBranch() {
      // A configured remote HEAD is the only answer the remote itself asserts; the
      // rest are local conventions, narrowing to git's own default last.
      const remoteHead = await exec([
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
      ]);
      if (remoteHead.status === 0 && remoteHead.out.length > 0) {
        return remoteHead.out.replace(/^origin\//, "");
      }
      const configured = await exec(["config", "--get", "init.defaultBranch"]);
      if (configured.status === 0 && configured.out.length > 0) return configured.out;
      return "main";
    },
    async changedPaths() {
      const out = (await exec(["status", "--porcelain"])).out;
      if (out.length === 0) return [];
      return out.split("\n").map(parsePorcelainPath);
    },
    async changedPathKinds() {
      const out = (await exec(["status", "--porcelain"])).out;
      if (out.length === 0) return {};
      return Object.fromEntries(
        out.split("\n").map((line) => [parsePorcelainPath(line), parsePorcelainKind(line)]),
      );
    },
    async stagedPaths() {
      const out = (await exec(["diff", "--cached", "--name-only"])).out;
      return out.length === 0 ? [] : out.split("\n");
    },
    async add(paths) {
      const applicable = await filterPaths(
        paths,
        async (filePath) =>
          (await exec(["ls-files", "--cached", "--others", "--exclude-standard", "--", filePath]))
            .out.length > 0,
      );
      if (applicable.length > 0) {
        await execOrThrow(["add", "--", ...applicable]);
      }
    },
    async hasStagedChanges(paths) {
      // `diff --cached --quiet` exits 1 when there ARE staged changes.
      const pathspec = paths && paths.length > 0 ? ["--", ...paths] : [];
      return (await exec(["diff", "--cached", "--quiet", ...pathspec])).status !== 0;
    },
    async commit(message, paths, { removed = [] } = {}) {
      // A produced path can be unknown to git entirely — e.g. an active change dir that
      // was never committed and has just been moved into the archive. `git commit` rejects
      // such pathspecs ("did not match any file(s) known to git"), so keep only paths that
      // exist in the index or in HEAD (staged deletions match HEAD, new files the index).
      const known = await filterPaths(
        paths ?? [],
        async (filePath) =>
          (await exec(["ls-files", "--cached", "--", filePath])).out.length > 0 ||
          (await exec(["ls-tree", "--name-only", "HEAD", "--", filePath])).out.length > 0,
      );
      const pathspec = known.length > 0 ? ["--", ...known] : [];
      if (paths && paths.length > 0 && known.length === 0) return;
      if (known.length > 0 && removed.some((filePath) => known.includes(filePath))) {
        await commitWithRemovals(message, known, new Set(removed));
        return;
      }
      await execOrThrow(["commit", "-m", message, ...pathspec]);
    },
    async hasUpstream() {
      return (
        (await exec(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).status === 0
      );
    },
    async fetch() {
      const res = await withRemoteRetry(() => git.fetch(), sleep);
      if (res.status !== 0) {
        throw new RemoteFetchError(
          `git fetch failed: ${remoteFailureDetail(res)}`,
          isTransientRemoteFailure(res),
        );
      }
    },
    async rebaseOntoUpstream() {
      const res = await exec(["rebase", "--autostash", "@{u}"]);
      const conflicts = await exec(["diff", "--name-only", "--diff-filter=U"]);
      if (res.status === 0 && conflicts.out.length === 0) {
        return { ok: true, conflictedPaths: [] };
      }
      return {
        ok: false,
        conflictedPaths: conflicts.out.length > 0 ? conflicts.out.split("\n") : [],
      };
    },
    async headCommit() {
      const res = await exec(["rev-parse", "--verify", "-q", "HEAD"]);
      return res.out.length > 0 ? res.out : null;
    },
    async push() {
      const res = await withRemoteRetry(() => git.push(["--follow-tags"]), sleep);
      if (res.status === 0) return { ok: true, error: "" };
      return {
        ok: false,
        error: remoteFailureDetail(res),
        transient: isTransientRemoteFailure(res),
      };
    },
  };
}
