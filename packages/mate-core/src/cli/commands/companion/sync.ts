import { FRAMEWORK_NAME } from "../../../framework";
import { createStartupProgress } from "../../../lib/components/startup-progress";
import { settleLinkedAt } from "../../../lib/delivery/staging/settle-linked";
import { syncCompanionGit } from "../../../lib/orchestrator/companion-git-sync";
import { readCompanionConfig } from "../../../lib/orchestrator/config-store";
import { refreshWorkingClaudeLinks } from "../../../lib/orchestrator/refresh-working-claude-links";
import { type FrameworkConfig, LaunchPreflightError } from "../../../lib/orchestrator/types";
import { resolveCompanionRuntime } from "../../../runtime/env";
import { errorMessage } from "../../../runtime/error-message";
import { readCompanionPolicy } from "../../../runtime/policy";
import { failure, success, warning } from "../../output";
import { reportLinkRefresh } from "./link-refresh-report";
import { resolveCompanionPath, resolveRepoPath } from "./tui";

export interface CompanionSyncDeps {
  resolveCompanionPath: typeof resolveCompanionPath;
  resolveProjectedCompanionPath: (cwd: string) => string | undefined;
  resolveRepoPath: typeof resolveRepoPath;
  readCompanionPolicy: typeof readCompanionPolicy;
  syncCompanionGit: typeof syncCompanionGit;
  /** Records merges this machine's linked checkouts settle on the pending branch. */
  settleLinked: typeof settleLinkedAt;
  loadConfig: (companionPath: string) => Promise<FrameworkConfig>;
  refreshWorkingClaudeLinks: (
    companionPath: string,
    config: FrameworkConfig,
  ) => ReturnType<typeof refreshWorkingClaudeLinks>;
  createProgress: typeof createStartupProgress;
}

export const companionSyncDeps: CompanionSyncDeps = {
  resolveCompanionPath,
  resolveProjectedCompanionPath: (cwd) =>
    resolveCompanionRuntime(process.env, cwd).context.companionPath || undefined,
  resolveRepoPath,
  readCompanionPolicy,
  syncCompanionGit,
  settleLinked: settleLinkedAt,
  loadConfig: readCompanionConfig,
  refreshWorkingClaudeLinks,
  createProgress: createStartupProgress,
};

async function refreshClaudeLinks(companionPath: string): Promise<void> {
  try {
    const config = await companionSyncDeps.loadConfig(companionPath);
    const results = await companionSyncDeps.refreshWorkingClaudeLinks(companionPath, config);
    reportLinkRefresh(results.filter((result) => result.outcome !== "current"));
  } catch (error) {
    process.stderr.write(`${warning(`could not refresh Claude links: ${errorMessage(error)}`)}\n`);
  }
}

/**
 * The Projection Root answers for a Wrapped Repository, which can never take
 * the launch path — so the command must resolve there too, not only through the
 * repo-local registry the launch uses.
 */
async function resolveCompanion(cwd: string): Promise<string | undefined> {
  const resolved = await companionSyncDeps.resolveCompanionPath(cwd);
  if (resolved) return resolved;
  return companionSyncDeps.resolveProjectedCompanionPath(cwd);
}

/**
 * @command mate companion sync
 * @description Runs the companion Git synchronization a launch preflight
 * performs, against the companion resolved for the current directory. Runs Git
 * interactively so credentials and conflicts can be answered.
 */
export async function runCompanionSyncCommand(): Promise<void> {
  const cwd = process.cwd();
  const companionPath = await resolveCompanion(cwd);
  if (!companionPath) {
    process.stderr.write(
      `${failure(`${FRAMEWORK_NAME}: no companion resolves for this directory. Run \`${FRAMEWORK_NAME} companion link\` first.`)}\n`,
    );
    process.exitCode = 1;
    return;
  }

  /** An explicit request does not override a companion configured not to have one. */
  if (!companionSyncDeps.readCompanionPolicy(companionPath).gitAutoMode) {
    process.stderr.write(
      [
        failure(`${FRAMEWORK_NAME}: the companion's Git policy disables synchronization.`),
        `  companion: ${companionPath}`,
        `  Set \`git: auto\` in the companion's framework configuration to enable it.`,
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  const repoPath = await companionSyncDeps.resolveRepoPath(cwd);

  const progress = companionSyncDeps.createProgress("Syncing companion");
  try {
    // Git may ask for credentials: a labelled hand-over, never a spinner.
    progress.handOver("git", "Syncing companion Git");
    const result = await companionSyncDeps.syncCompanionGit(
      companionPath,
      repoPath === companionPath ? undefined : repoPath,
      true,
    );
    progress.succeed("git");
    if (result.skipped) {
      process.stdout.write(
        `${FRAMEWORK_NAME}: ${companionPath} is not a Git working tree; nothing to synchronize.\n`,
      );
      return;
    }
    process.stdout.write(
      `${success(`Synchronized ${companionPath} (${result.changed ? "updated" : "no changes"})`)}\n`,
    );
    for (const folder of result.discarded ?? []) {
      process.stdout.write(`${success(`Discarded ${folder}: its submitted copy arrived`)}\n`);
    }
    for (const message of result.warnings ?? []) {
      process.stderr.write(`${warning(message)}\n`);
    }
    const settled = await companionSyncDeps.settleLinked(
      companionPath,
      repoPath === companionPath ? undefined : repoPath,
    );
    for (const change of settled.recorded) {
      process.stdout.write(`${success(`Recorded the merge of ${change}`)}\n`);
    }
    if (settled.warning) process.stderr.write(`${warning(settled.warning)}\n`);
    await refreshClaudeLinks(companionPath);
  } catch (error) {
    progress.fail("git");
    if (error instanceof LaunchPreflightError) {
      process.stderr.write(`${failure(error.message)}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    progress.stop();
  }
}
