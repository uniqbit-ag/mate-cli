import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import semver from "semver";

import { readOptions } from "../../options";
import { FRAMEWORK_NAME } from "../../../framework";
import {
  createStartupProgress,
  type StartupProgressController,
} from "../../../lib/components/startup-progress";
import { ConfigStore } from "../../../lib/orchestrator/config-store";
import { readEngineRange, writeEngineFloor } from "../../../lib/orchestrator/engine-floor";
import {
  refreshWorkingClaudeLinks,
  type LinkRefreshResult,
} from "../../../lib/orchestrator/refresh-working-claude-links";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { runSkillsCli } from "../../../lib/skills-cli";
import {
  fetchLatestVersion,
  getCurrentVersion,
  isCanaryVersion,
  isNewer,
} from "../../../lib/update-checker";
import { resolveCompanionRuntime } from "../../../runtime/env";
import {
  syncCompanionFiles,
  untrackManagedSkillCopies,
  type CompanionSyncOptions,
} from "../../../tools/setup";
import type { ManagedOutputOwner, ManagedOutputReport } from "../../../tools/setup/plugin";
import { reportLinkRefresh } from "./link-refresh-report";
import { success } from "../../output";
import { print } from "../../print";
import { confirm } from "../../confirm";
import { defaultGitOps, type GitOps } from "../artifact/finish/git";
import { resolveCompanionPath } from "./tui";
import { errorMessage } from "../../../runtime/error-message";
import { frameworkConfigPath } from "../../../runtime/framework";
import { errnoCode } from "../../../runtime/errno";

/** Snapshot marker for a changed path that no longer exists on disk. */
export const DELETED = "<deleted>";

const SKILLS_LOCKFILE = "skills-lock.json";

/**
 * The side the sync reported owning `changedPath`: the path itself or an ancestor
 * was reported. A collapsed `dir/` that only contains a reported entry stays
 * unowned, since porcelain hides what else changed inside it.
 */
export function ownerOf(
  changedPath: string,
  report: ManagedOutputReport,
): ManagedOutputOwner | undefined {
  const target = changedPath.replace(/\/+$/, "");
  return report.find((entry) => target === entry.path || target.startsWith(`${entry.path}/`))
    ?.owner;
}

async function hashTree(absolute: string, hash: crypto.Hash, relative: string): Promise<void> {
  const stat = await fs.lstat(absolute);
  if (stat.isDirectory()) {
    const entries = (await fs.readdir(absolute)).toSorted();
    for (const entry of entries) {
      await hashTree(path.join(absolute, entry), hash, path.posix.join(relative, entry));
    }
    return;
  }
  hash.update(`${relative}\0`);
  hash.update(stat.isSymbolicLink() ? await fs.readlink(absolute) : await fs.readFile(absolute));
  hash.update("\0");
}

/** Porcelain collapses an untracked directory into one `dir/` entry, so directories hash their whole tree. */
async function snapshotPath(companionPath: string, relativePath: string): Promise<string> {
  const absolute = path.join(companionPath, relativePath);
  try {
    const hash = crypto.createHash("sha256");
    await hashTree(absolute, hash, ".");
    return hash.digest("hex");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return DELETED;
    throw error;
  }
}

export interface SyncedCompanion {
  companionPath: string;
  config: FrameworkConfig;
  report: ManagedOutputReport;
}

export interface CompanionUpdateDeps {
  resolveCompanionPath: typeof resolveCompanionPath;
  resolveProjectedCompanionPath: (cwd: string) => string | undefined;
  getCurrentVersion: () => string;
  fetchLatestVersion: () => Promise<string>;
  readEngineRange: (companionPath: string) => Promise<string | undefined>;
  loadConfig: (companionPath: string) => Promise<FrameworkConfig>;
  syncCompanionFiles: (
    companionPath: string,
    config: FrameworkConfig,
    options: CompanionSyncOptions,
  ) => Promise<SyncedCompanion>;
  /** Removes the Mate skill copies the managed `.gitignore` lists from the index; returns their paths. */
  untrackSkillCopies: (synced: SyncedCompanion) => Promise<string[]>;
  /** Returns true when the file was rewritten. */
  writeEngineFloor: (companionPath: string, range: string) => Promise<boolean>;
  /** Re-links the companion's Claude skills and commands into its wrapped Working Repositories. */
  refreshWorkingClaudeLinks: (
    companionPath: string,
    config: FrameworkConfig,
  ) => Promise<LinkRefreshResult[]>;
  hasSkillsLock: (companionPath: string) => Promise<boolean>;
  runSkillsUpdate: (companionPath: string) => Promise<void>;
  createGitOps: (companionPath: string) => GitOps;
  snapshotPath: (companionPath: string, relativePath: string) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
  isInteractive: () => boolean;
  createProgress: typeof createStartupProgress;
}

export const companionUpdateDeps: CompanionUpdateDeps = {
  resolveCompanionPath,
  resolveProjectedCompanionPath: (cwd) =>
    resolveCompanionRuntime(process.env, cwd).context.companionPath || undefined,
  getCurrentVersion,
  fetchLatestVersion,
  readEngineRange,
  loadConfig: (companionPath) => new ConfigStore(frameworkConfigPath(companionPath)).load(),
  async syncCompanionFiles(companionPath, config, options) {
    const { managedOutput } = await syncCompanionFiles(companionPath, config, undefined, options);
    return { companionPath, config, report: managedOutput };
  },
  untrackSkillCopies: ({ companionPath, config }) =>
    untrackManagedSkillCopies(companionPath, config),
  writeEngineFloor,
  refreshWorkingClaudeLinks,
  hasSkillsLock: (companionPath) =>
    fs
      .access(path.join(companionPath, SKILLS_LOCKFILE))
      .then(() => true)
      .catch(() => false),
  runSkillsUpdate: (companionPath) => runSkillsCli(["update", "-p", "-y"], companionPath),
  createGitOps: (companionPath) => defaultGitOps(companionPath, undefined),
  snapshotPath,
  confirm,
  isInteractive: () => !!(process.stdin.isTTY && process.stdout.isTTY),
  createProgress: createStartupProgress,
};

export interface UpdateChanges {
  written: string[];
  conflict: string[];
  /** Mate-managed skills whose uncommitted edits the update replaced. */
  overwritten: string[];
}

/** Content snapshot of every uncommitted path, taken before the update writes. */
export async function snapshotChangedPaths(
  companionPath: string,
  git: GitOps,
): Promise<Map<string, string>> {
  const before = new Map<string, string>();
  for (const changed of await git.changedPaths()) {
    before.set(changed, await companionUpdateDeps.snapshotPath(companionPath, changed));
  }
  return before;
}

type PreexistingPathOutcome = "kept" | "written" | "overwritten" | "conflict";

function preexistingPathOutcome(
  owner: ManagedOutputOwner | undefined,
  unchanged: boolean,
  isUntrackedSkillCopy: boolean,
): PreexistingPathOutcome {
  if (owner === "mate") return unchanged ? "written" : "overwritten";
  if (owner === "openspec" || isUntrackedSkillCopy) return "written";
  return unchanged ? "kept" : "conflict";
}

/**
 * Paths the update wrote, and the subset that already carried local edits.
 * `untracked` skill copies are Mate output: committed as deletions, never a conflict.
 */
export async function diffChangedPaths(
  companionPath: string,
  git: GitOps,
  before: Map<string, string>,
  report: ManagedOutputReport,
  untracked: readonly string[] = [],
): Promise<UpdateChanges> {
  const removals = new Set(untracked);
  const written: string[] = [];
  const conflict: string[] = [];
  const overwritten: string[] = [];
  for (const changed of await git.changedPaths()) {
    if (!before.has(changed)) written.push(changed);
  }
  const preexisting = await Promise.all(
    [...before].map(async ([changed, hash]) => {
      const after = await companionUpdateDeps.snapshotPath(companionPath, changed);
      return { changed, owner: ownerOf(changed, report), unchanged: after === hash };
    }),
  );
  for (const { changed, owner, unchanged } of preexisting) {
    const outcome = preexistingPathOutcome(owner, unchanged, removals.has(changed));
    if (outcome === "kept") continue;
    written.push(changed);
    if (outcome === "overwritten") overwritten.push(changed);
    if (outcome === "conflict") conflict.push(changed);
  }
  return {
    written: written.toSorted(),
    conflict: conflict.toSorted(),
    overwritten: overwritten.toSorted(),
  };
}

async function resolveCompanion(cwd: string): Promise<string | undefined> {
  const resolved = await companionUpdateDeps.resolveCompanionPath(cwd);
  if (resolved) return resolved;
  return companionUpdateDeps.resolveProjectedCompanionPath(cwd);
}

function listPaths(paths: string[]): string {
  return paths.map((changed) => `  ${changed}`).join("\n");
}

async function checkVersion(progress: StartupProgressController): Promise<string | undefined> {
  const current = companionUpdateDeps.getCurrentVersion();
  if (isCanaryVersion(current)) {
    progress.stop();
    print.error(
      `\`${FRAMEWORK_NAME} companion update\` requires a stable ${FRAMEWORK_NAME}; ${current} is a prerelease.`,
    );
    process.exitCode = 1;
    return undefined;
  }
  let latest: string;
  try {
    latest = await progress.step("registry", "Checking registry", () =>
      companionUpdateDeps.fetchLatestVersion(),
    );
  } catch (error) {
    progress.stop();
    print.error(`could not check the registry for the newest version: ${errorMessage(error)}`);
    process.exitCode = 1;
    return undefined;
  }
  if (isNewer(latest, current)) {
    progress.stop();
    print.error(
      [
        `${current} is installed, but the newest stable version is ${latest}.`,
        `  Run \`${FRAMEWORK_NAME} update\` first.`,
      ].join("\n"),
    );
    process.exitCode = 1;
    return undefined;
  }
  return current;
}

/** Whether `range` excludes `version` and admits a newer one. */
function requiresNewer(range: string, version: string): boolean {
  return (
    semver.validRange(range) !== null &&
    !semver.satisfies(version, range) &&
    !semver.gtr(version, range)
  );
}

/** `part` without the versions below `version`, which it admits. */
function raisedPart(part: string, version: string): string {
  const comparators = new semver.Range(part).set.find((set) =>
    set.every((comparator) => comparator.test(version)),
  )!;
  const pinned = comparators.some(({ operator, value }) => operator === "" && value !== "");
  if (pinned) return version;
  const upper = comparators.filter(({ operator }) => operator.startsWith("<"));
  return [`>=${version}`, ...upper.map(({ value }) => value)].join(" ");
}

/** The range that replaces `range`: `>=version`, except that a gap before a later `||` part stays excluded. */
function updatedEngineRange(range: string | undefined, version: string): string {
  const floor = `>=${version}`;
  if (range === undefined || semver.validRange(range) === null) return floor;
  const parts = range
    .split("||")
    .map((part) => part.trim())
    .filter((part) => !semver.gtr(version, part));
  if (parts.every((part) => semver.satisfies(version, part))) return floor;
  const raised = parts.map((part) =>
    semver.satisfies(version, part) ? raisedPart(part, version) : part,
  );
  return raised.includes(floor) ? floor : raised.join(" || ");
}

async function commitAndPush(
  git: GitOps,
  written: string[],
  removed: readonly string[],
  version: string,
  yes: boolean,
): Promise<void> {
  if (!yes && !companionUpdateDeps.isInteractive()) {
    print.info(
      `${FRAMEWORK_NAME}: not an interactive shell; changes left uncommitted. Re-run with --yes to commit and push.`,
    );
    return;
  }

  const message = `chore(${FRAMEWORK_NAME}): update companion to ${FRAMEWORK_NAME} ${version}`;
  if (!yes && !(await companionUpdateDeps.confirm(`Commit as "${message}"?`))) {
    print.info(`${FRAMEWORK_NAME}: changes left uncommitted.`);
    return;
  }
  try {
    await git.add(written);
    await git.commit(message, written, { removed });
  } catch (error) {
    print.error(`commit failed: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  print.info(success(`Committed "${message}"`));

  if (!yes && !(await companionUpdateDeps.confirm("Push the commit?"))) return;
  if (!(await git.hasUpstream())) {
    print.warning("the current branch has no upstream; the commit stays local.");
    return;
  }
  const pushed = await git.push();
  if (!pushed.ok) {
    print.error(`push failed; the commit stays local.\n  ${pushed.error}`);
    process.exitCode = 1;
    return;
  }
  print.info(success("Pushed"));
}

/**
 * @command mate companion update
 * @description Regenerates the companion's Mate-managed files and skills with
 * the newest stable Mate, raises `engines.mate` to match, and offers to commit
 * and push exactly the files the update wrote.
 * @remarks Exits 1 and writes nothing when `engines.mate` excludes the running version and admits a newer one.
 */
export async function runCompanionUpdateCommand(argv: string[]): Promise<void> {
  const yes = readOptions("companion update", argv).has("--yes");

  const companionPath = await resolveCompanion(process.cwd());
  if (!companionPath) {
    print.error(
      `no companion resolves for this directory. Run \`${FRAMEWORK_NAME} companion link\` first.`,
    );
    process.exitCode = 1;
    return;
  }

  const progress = companionUpdateDeps.createProgress("Updating companion");
  try {
    await updateCompanion(companionPath, yes, progress);
  } finally {
    progress.stop();
  }
}

async function updateCompanion(
  companionPath: string,
  yes: boolean,
  progress: StartupProgressController,
): Promise<void> {
  const version = await checkVersion(progress);
  if (!version) return;

  let git: GitOps;
  let before: Map<string, string>;
  try {
    git = companionUpdateDeps.createGitOps(companionPath);
    before = await snapshotChangedPaths(companionPath, git);
  } catch (error) {
    progress.stop();
    print.error(errorMessage(error));
    process.exitCode = 1;
    return;
  }

  let config: FrameworkConfig;
  try {
    const loaded = await progress.step("config", "Reading companion config", async () => {
      const range = await companionUpdateDeps.readEngineRange(companionPath);
      if (range !== undefined && requiresNewer(range, version)) return { required: range };
      return { config: await companionUpdateDeps.loadConfig(companionPath) };
    });
    if (loaded.config === undefined) {
      progress.stop();
      print.error(
        [
          `this companion requires ${FRAMEWORK_NAME} ${loaded.required}, but the newest stable version is ${version}.`,
          `  Update the companion once a stable ${FRAMEWORK_NAME} meets or passes that range; nothing was changed.`,
        ].join("\n"),
      );
      process.exitCode = 1;
      return;
    }
    config = loaded.config;
  } catch (error) {
    progress.stop();
    print.error(`could not read the companion config: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }

  let report: ManagedOutputReport;
  let untracked: string[];
  try {
    ({ report, untracked } = await progress.step("sync", "Syncing companion files", async () => {
      const synced = await companionUpdateDeps.syncCompanionFiles(companionPath, config, {
        regenerateOpenSpec: true,
      });
      const removed = await companionUpdateDeps.untrackSkillCopies(synced);
      return { report: synced.report, untracked: removed };
    }));
  } catch (error) {
    progress.stop();
    print.error(`companion file synchronization failed: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }
  progress.stop();

  if (await companionUpdateDeps.hasSkillsLock(companionPath)) {
    try {
      await companionUpdateDeps.runSkillsUpdate(companionPath);
    } catch (error) {
      print.warning(`third-party skill refresh failed: ${errorMessage(error)}`);
    }
  }

  reportLinkRefresh(await companionUpdateDeps.refreshWorkingClaudeLinks(companionPath, config));

  try {
    const range = await companionUpdateDeps.readEngineRange(companionPath);
    await companionUpdateDeps.writeEngineFloor(companionPath, updatedEngineRange(range, version));
  } catch (error) {
    print.error(`could not set engines.${FRAMEWORK_NAME}: ${errorMessage(error)}`);
    process.exitCode = 1;
    return;
  }

  const { written, conflict, overwritten } = await diffChangedPaths(
    companionPath,
    git,
    before,
    report,
    untracked,
  );
  if (written.length === 0) {
    print.info(success(`${companionPath} is already up to date with ${FRAMEWORK_NAME} ${version}`));
    return;
  }
  if (conflict.length > 0) {
    print.error(
      [
        "the update rewrote files that already had uncommitted changes; local edits and update output can no longer be separated, so nothing is committed:",
        listPaths(conflict),
        ...(untracked.length > 0
          ? [
              "mate skill copies were removed from the Git index and stay staged as deletions; the files are still on disk.",
            ]
          : []),
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  if (overwritten.length > 0) {
    print.warning(
      ["the update overwrote local edits to mate-managed skills:", listPaths(overwritten)].join(
        "\n",
      ),
    );
  }
  print.info(success([`The update changed ${companionPath}:`, listPaths(written)].join("\n")));
  await commitAndPush(git, written, untracked, version, yes);
}
