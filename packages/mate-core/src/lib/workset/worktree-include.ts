import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { errorMessage } from "../../runtime/error-message";
import type { GitRunner } from "./worktree";

/** Shared with tools that read the same file (Claude Code, Conductor). */
const INCLUDE_FILE = ".worktreeinclude";
const LOCAL_INCLUDE_FILE = ".worktreeinclude.local";

export interface IncludeOutcome {
  /** The include files used, in pattern order. */
  sources: string[];
  /** Paths copied into the worktree, relative to the repository root. */
  copied: string[];
  /** Selected paths that were not copied; `reason` never holds file contents. */
  failed: { path: string; reason: string }[];
}

export interface IncludeSelection {
  sources: string[];
  paths: string[];
  warnings: string[];
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function entries(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean);
}

export function isUnderNodeModules(entry: string): boolean {
  return entry.split("/").includes("node_modules");
}

/**
 * Untracked files of `checkout` that match its include files and its standard ignore
 * rules. Git matches, so gitignore semantics, `**`, directories and non-ASCII paths
 * behave as Git defines them.
 */
export async function selectIncludedFiles(
  git: GitRunner,
  checkout: string,
): Promise<IncludeSelection> {
  const sources: string[] = [];
  const warnings: string[] = [];
  if (await isFile(path.join(checkout, INCLUDE_FILE))) sources.push(INCLUDE_FILE);
  if (await isFile(path.join(checkout, LOCAL_INCLUDE_FILE))) {
    // Tracked files never count as ignored, so this also refuses a committed one.
    const ignored = await git(checkout, ["check-ignore", "-q", "--", LOCAL_INCLUDE_FILE]);
    if (ignored.code === 0) sources.push(LOCAL_INCLUDE_FILE);
    else warnings.push(`${LOCAL_INCLUDE_FILE} skipped: Git does not ignore it`);
  }
  if (sources.length === 0) return { sources, paths: [], warnings };
  const listed = await git(checkout, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    ...sources.map((source) => `--exclude-from=${path.join(checkout, source)}`),
  ]);
  if (listed.code !== 0) {
    warnings.push(`listing include files failed: ${listed.stderr.trim()}`);
    return { sources, paths: [], warnings };
  }
  const candidates = entries(listed.stdout).filter((entry) => !isUnderNodeModules(entry));
  if (candidates.length === 0) return { sources, paths: [], warnings };
  // Exit 1 means none is ignored.
  const checked = await git(checkout, ["check-ignore", "-z", "--stdin"], {
    input: `${candidates.join("\0")}\0`,
  });
  if (checked.code > 1) {
    warnings.push(`checking ignored include files failed: ${checked.stderr.trim()}`);
    return { sources, paths: [], warnings };
  }
  return { sources, paths: entries(checked.stdout).toSorted(), warnings };
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function realpathExisting(candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch (error) {
    const parent = path.dirname(candidate);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === candidate) throw error;
    return path.join(await realpathExisting(parent), path.basename(candidate));
  }
}

type CopyResult = "copied" | "skipped" | { reason: string };

async function resolveTargetInside(
  worktree: string,
  realWorktree: string,
  entry: string,
): Promise<string | null> {
  const target = path.join(worktree, entry);
  const realTarget = path.join(await realpathExisting(path.dirname(target)), path.basename(target));
  return inside(worktree, target) && inside(realWorktree, realTarget) ? target : null;
}

async function copyOne(
  checkout: string,
  worktree: string,
  realWorktree: string,
  entry: string,
): Promise<CopyResult> {
  const source = path.join(checkout, entry);
  if (!(await fs.lstat(source)).isFile()) return "skipped";
  const target = await resolveTargetInside(worktree, realWorktree, entry);
  if (target === null) return { reason: "outside the worktree" };
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.copyFile(source, target, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "skipped";
    throw error;
  }
  return "copied";
}

/**
 * Copies the selected regular files from `checkout` to `worktree`, never overwriting an
 * existing path; a failure is recorded and the rest still run.
 */
export async function copyIncludedFiles(
  checkout: string,
  worktree: string,
  selection: IncludeSelection,
): Promise<IncludeOutcome> {
  const outcome: IncludeOutcome = { sources: selection.sources, copied: [], failed: [] };
  if (selection.paths.length === 0) return outcome;
  const realWorktree = await fs.realpath(worktree);
  for (const entry of selection.paths) {
    let result: CopyResult;
    try {
      result = await copyOne(checkout, worktree, realWorktree, entry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      result = { reason: code ?? errorMessage(error) };
    }
    if (result === "copied") outcome.copied.push(entry);
    else if (result !== "skipped") outcome.failed.push({ path: entry, reason: result.reason });
  }
  return outcome;
}
