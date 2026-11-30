import path from "node:path";

import { companionGit, type CompanionGit, outputLines } from "../../runtime/companion-git";
import { isOperatorId } from "./claims";

const WORK_NETWORK_BUDGET_MS = 30_000;
const WORK_COMMAND_CAP_MS = 10_000;

export interface GitFailure {
  message: string;
}

export function workGit(companionPath: string): CompanionGit {
  return companionGit(companionPath, {
    prompt: "never",
    budgetMs: WORK_NETWORK_BUDGET_MS,
    commandCapMs: WORK_COMMAND_CAP_MS,
  });
}

async function firstLine(git: CompanionGit, args: string[]): Promise<string | null> {
  const result = await git.run(args);
  return result.status === 0 ? (outputLines(result.stdout)[0] ?? null) : null;
}

export async function isGitBacked(git: CompanionGit): Promise<boolean> {
  return (await git.run(["rev-parse", "--git-dir"])).status === 0;
}

export async function refCommit(git: CompanionGit, ref: string): Promise<string | null> {
  return firstLine(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

export async function fetchedAt(git: CompanionGit, ref: string): Promise<string | undefined> {
  const line = await firstLine(git, [
    "reflog",
    "show",
    "-n",
    "1",
    "--date=iso-strict",
    "--format=%gd",
    ref,
  ]);
  const date = line ? /@\{(.+)\}$/.exec(line)?.[1] : undefined;
  return date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : undefined;
}

export async function hashFiles(
  git: CompanionGit,
  companionPath: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  if (paths.length === 0) return hashes;
  const result = await git.run([
    "hash-object",
    "--",
    ...paths.map((relative) => path.join(companionPath, ...relative.split("/"))),
  ]);
  if (result.status !== 0) return hashes;
  outputLines(result.stdout).forEach((blob, index) => hashes.set(paths[index]!, blob));
  return hashes;
}

export async function configuredOperator(
  git: CompanionGit,
): Promise<{ id: string; label: string } | null> {
  const [label, id] = await Promise.all([
    firstLine(git, ["config", "--get", "user.name"]),
    firstLine(git, ["config", "--get", "user.email"]),
  ]);
  if (!label?.trim() || !id || !isOperatorId(id.trim())) return null;
  return { id: id.trim().toLowerCase(), label: label.trim() };
}
