// oxlint-disable no-await-in-loop -- one Checkout at a time, the main worktree first
import { checkoutCommonDir, liveCheckouts, realPath } from "../../runtime/git-layout";
import { resolveProjection } from "../../runtime/projection";
import { readWrapState } from "../../runtime/wrap-state";
import { GlobalConfigStore } from "./global-config-store";
import { reconcileWorkingRepoClaudeCommandLinks } from "./projection-claude-commands";
import { reconcileWorkingRepoClaudeSkillLinks } from "./projection-claude-skills";
import { readCompanionRegistry } from "./repository-link";
import type { FrameworkConfig, LinkedRepository } from "./types";
import { errorMessage } from "../../runtime/error-message";

export interface LinkRefreshResult {
  /** Null when the companion's list of linked repositories could not be read. */
  repository: LinkedRepository | null;
  outcome: "written" | "current" | "failed";
  error?: string;
}

export interface LinkRefreshDeps {
  readRegistry: (companionPath: string) => Promise<LinkedRepository[]>;
  isWrappedForClaude: (repoPath: string) => Promise<boolean>;
  registeredCompanionPaths: () => Promise<string[]>;
  reconcileSkillLinks: typeof reconcileWorkingRepoClaudeSkillLinks;
  reconcileCommandLinks: typeof reconcileWorkingRepoClaudeCommandLinks;
}

const linkRefreshDeps: LinkRefreshDeps = {
  readRegistry: async (companionPath) => {
    try {
      return (await readCompanionRegistry(companionPath)).repos;
    } catch (error) {
      // No registry file means no linked repositories.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  },
  isWrappedForClaude: async (repoPath) => (await readWrapState(repoPath)).runtimes.has("claude"),
  registeredCompanionPaths: () => new GlobalConfigStore().list(),
  reconcileSkillLinks: reconcileWorkingRepoClaudeSkillLinks,
  reconcileCommandLinks: reconcileWorkingRepoClaudeCommandLinks,
};

function checkoutsOf(repository: LinkedRepository): string[] {
  const commonDir = repository.gitCommonDir ?? checkoutCommonDir(repository.path);
  const checkouts = commonDir ? [...liveCheckouts(commonDir)] : [];
  return checkouts.length > 0 ? checkouts : [repository.path];
}

function servedByOtherCompanion(checkout: string, companionPath: string): boolean {
  const served = resolveProjection(checkout)?.companionPath;
  return served !== undefined && realPath(served) !== realPath(companionPath);
}

/**
 * Re-links the companion's Claude skills and commands into every Claude-wrapped
 * Checkout of each linked Working Repository's clone. Links only; runtime documents
 * wait for the wrap pass. Failures are reported per Checkout, never thrown.
 */
export async function refreshWorkingClaudeLinks(
  companionPath: string,
  config: FrameworkConfig,
  deps: LinkRefreshDeps = linkRefreshDeps,
): Promise<LinkRefreshResult[]> {
  const enabled = config.allowedAgents?.includes("claude") ?? false;
  const results: LinkRefreshResult[] = [];
  const seen = new Set<string>();
  let registered: string[] | undefined;
  let repositories: LinkedRepository[];
  try {
    repositories = await deps.readRegistry(companionPath);
  } catch (error) {
    return [{ repository: null, outcome: "failed", error: errorMessage(error) }];
  }

  for (const entry of repositories) {
    for (const checkout of checkoutsOf(entry)) {
      const key = realPath(checkout);
      if (seen.has(key)) continue;
      seen.add(key);
      const repository = { ...entry, path: checkout };
      try {
        if (servedByOtherCompanion(checkout, companionPath)) continue;
        if (!(await deps.isWrappedForClaude(checkout))) continue;
        registered ??= await deps.registeredCompanionPaths();
        const skills = await deps.reconcileSkillLinks(
          checkout,
          companionPath,
          enabled,
          registered,
          { keepExistingFolder: true },
        );
        const commands = await deps.reconcileCommandLinks(
          checkout,
          companionPath,
          enabled,
          registered,
        );
        const written = [skills, commands].some(
          (result) => (typeof result === "string" ? result : result.state) === "written",
        );
        results.push({ repository, outcome: written ? "written" : "current" });
      } catch (error) {
        results.push({ repository, outcome: "failed", error: errorMessage(error) });
      }
    }
  }
  return results;
}
