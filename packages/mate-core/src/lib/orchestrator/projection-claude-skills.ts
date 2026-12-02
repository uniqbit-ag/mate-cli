import fs from "node:fs/promises";
import path from "node:path";

import { otherServingClaudeWrapRoot } from "../../runtime/serving-claude-wrap";
import {
  carriesClaudeLinks,
  holdsOnlyMateLinks,
  reconcileClaudeLinks,
  removeClaudeLinks,
  type ClaudeLinkRoot,
} from "./projection-claude-links";

/** A companion skill is a directory holding `SKILL.md`. */
const SKILLS: ClaudeLinkRoot = {
  dir: "skills",
  eligible: (entryPath) =>
    fs
      .stat(path.join(entryPath, "SKILL.md"))
      .then(() => true)
      .catch(() => false),
};

/**
 * A linked worktree served by the main worktree's Claude wrap reads the main
 * worktree's skills unless it has a `.claude/skills` of its own (design
 * Decision 13). While the main worktree carries the links and the worktree's
 * folder is missing or holds only Mate's links, a folder there would hide the
 * main worktree's skills, the operator's untracked ones included.
 */
async function servedByMainWorktree(
  repoPath: string,
  companionPath: string | null,
  registeredCompanionPaths: string[],
): Promise<boolean> {
  const serving = otherServingClaudeWrapRoot(repoPath);
  if (!serving) return false;
  return (
    (await carriesClaudeLinks(SKILLS, serving)) &&
    (await holdsOnlyMateLinks(SKILLS, repoPath, companionPath, registeredCompanionPaths))
  );
}

export interface SkillLinkOptions {
  /**
   * Where the main worktree serves the skills, keep an existing folder current
   * instead of withdrawing it: a session there may be reading it.
   */
  keepFolder?: boolean;
}

/**
 * Places none, and withdraws earlier ones, where the main worktree serves them,
 * unless `keepFolder` keeps an existing folder.
 */
export async function reconcileWorkingRepoClaudeSkillLinks(
  repoPath: string,
  companionPath: string | null,
  enabled: boolean,
  registeredCompanionPaths: string[] = [],
  options: SkillLinkOptions = {},
): ReturnType<typeof reconcileClaudeLinks> {
  const placed =
    enabled &&
    (!(await servedByMainWorktree(repoPath, companionPath, registeredCompanionPaths)) ||
      (options.keepFolder === true && (await hasSkillsFolder(repoPath))));
  return reconcileClaudeLinks(SKILLS, repoPath, companionPath, placed, registeredCompanionPaths);
}

function hasSkillsFolder(repoPath: string): Promise<boolean> {
  return fs
    .stat(path.join(repoPath, ".claude", SKILLS.dir))
    .then((stat) => stat.isDirectory())
    .catch(() => false);
}

export function removeWorkingRepoClaudeSkillLinks(
  repoPath: string,
  registeredCompanionPaths: string[] = [],
): ReturnType<typeof removeClaudeLinks> {
  return removeClaudeLinks(SKILLS, repoPath, registeredCompanionPaths);
}
