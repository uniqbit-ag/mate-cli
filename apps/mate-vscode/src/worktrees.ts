import path from "node:path";

export interface Worktree {
  path: string;
  /** Short branch name; absent when detached. */
  branch?: string;
  workset: boolean;
}

/**
 * Parses `git worktree list --porcelain`; bare entries are skipped. A worktree is a Workset's
 * when its branch is one of `worksetBranches`, the open changes' Delivery Branches, or follows
 * the default template, as a branch not yet recorded does.
 */
export function parseWorktrees(
  porcelain: string,
  worksetBranches: ReadonlySet<string> = new Set(),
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
      workset: isWorksetBranch(branch, worksetBranches),
    });
  }
  return worktrees;
}

export function isWorksetBranch(
  branch: string | undefined,
  worksetBranches: ReadonlySet<string> = new Set(),
): boolean {
  return branch !== undefined && (worksetBranches.has(branch) || branch.startsWith("workset/"));
}
