import path from "node:path";

export interface Worktree {
  path: string;
  /** Short branch name; absent when detached. */
  branch?: string;
  workset: boolean;
}

/** Tells a Workset's branch from any other. */
export type IsWorksetBranch = (branch: string) => boolean;

/** `ids` are the known Workset ids; the first group of each of `patterns` holds a branch's. */
export interface WorksetBranchNames {
  patterns: readonly string[];
  ids: readonly string[];
}

export const NO_WORKSET_BRANCH_NAMES: WorksetBranchNames = { patterns: [], ids: [] };

/**
 * A Workset's branch is a Delivery Branch an open change records, one that matches a pattern of
 * `mate workflow list --json` with a known id, or one under `workset/`, which also covers a mate that reports none.
 */
export function worksetBranchTest(
  recorded: ReadonlySet<string> = new Set(),
  { patterns, ids }: WorksetBranchNames = NO_WORKSET_BRANCH_NAMES,
): IsWorksetBranch {
  const known = new Set(ids);
  const expressions = patterns.map((pattern) => new RegExp(pattern));
  return (branch) =>
    recorded.has(branch) ||
    branch.startsWith("workset/") ||
    expressions.some((expression) => known.has(expression.exec(branch)?.[1] ?? ""));
}

/** Parses `git worktree list --porcelain`; bare entries are skipped. */
export function parseWorktrees(
  porcelain: string,
  isWorksetBranch: IsWorksetBranch = worksetBranchTest(),
): Worktree[] {
  const worktrees: Worktree[] = [];
  for (const block of porcelain.split(/\n\s*\n/)) {
    const lines = block.split("\n").map((line) => line.trim());
    const pathLine = lines.find((line) => line.startsWith("worktree "));
    if (!pathLine || lines.includes("bare")) continue;
    const ref = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
    const branch = ref?.replace(/^refs\/heads\//, "");
    worktrees.push({
      // Git for Windows prints worktree paths with forward slashes.
      path: path.normalize(pathLine.slice("worktree ".length)),
      ...(branch ? { branch } : {}),
      workset: branch !== undefined && isWorksetBranch(branch),
    });
  }
  return worktrees;
}
