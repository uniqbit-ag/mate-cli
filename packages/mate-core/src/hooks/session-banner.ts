import { errorMessage } from "../runtime/error-message";
import { unmanagedClaudeDelivery } from "../runtime/claude-delivery-plan";
import {
  syncCompanionUnattended,
  unattendedSyncStalenessLines,
  type UnattendedSyncOptions,
} from "../runtime/companion-sync";
import { hasLaunchEnvironment, resolveCompanionRuntime } from "../runtime/env";
import { FRAMEWORK_NAME } from "../runtime/framework";
import { projectionFreshness, projectionStalenessLines } from "../runtime/freshness";
import { mateVersion } from "../runtime/install";
import { PROJECTED_FLAG } from "../runtime/projected-flag";
import { pendingSubmittedLine } from "../runtime/pending-records";
import { projectionCheckout, type ResolvedProjection } from "../runtime/projection";
import { readWorkflow } from "../runtime/workflow/declaration";
import { hookFolder, hookOutcome, runHook, type HookEnv, type HookOutcome } from "./hook-io";

const WORKFLOW_PROBLEMS_SHOWN = 5;

/** An invalid workflow declaration, by problem. Empty for a valid or absent one. */
export function workflowProblemLines(companionPath: string): string[] {
  const verdict = readWorkflow(companionPath);
  if (verdict.ok) return [];
  const shown = verdict.problems.slice(0, WORKFLOW_PROBLEMS_SHOWN);
  const more = verdict.problems.length - shown.length;
  return [
    `workflow: ${verdict.file} is invalid; its stages do not run until it is fixed`,
    ...shown.map((problem) => `  ${problem.path ? `${problem.path}: ` : ""}${problem.message}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
  ];
}

function ownsGitSync(env: HookEnv, projection: ResolvedProjection | null): boolean {
  if (hasLaunchEnvironment(env)) return false;
  const checkout = projection ? projectionCheckout(projection) : undefined;
  return unmanagedClaudeDelivery(checkout).gitSync === "banner";
}

export async function buildBanner(
  env: HookEnv,
  cwd: string = process.cwd(),
  argv: readonly string[] = [],
  syncOptions: UnattendedSyncOptions = {},
): Promise<HookOutcome> {
  if (argv.includes(PROJECTED_FLAG) && hasLaunchEnvironment(env)) return hookOutcome(null);

  const { context, projection } = resolveCompanionRuntime(env, cwd);
  if (!context.repositoryPath || !context.companionPath) return hookOutcome(null);

  const gitNotes = ownsGitSync(env, projection)
    ? unattendedSyncStalenessLines(
        await syncCompanionUnattended(context.companionPath, { lock: "try", ...syncOptions }),
      )
    : [];

  const lines = [
    `mate v${env.MATE_VERSION || mateVersion()}`,
    `  repo:     ${context.repositoryPath}`,
    `  mate: ${context.companionPath}`,
  ];
  if (projection) {
    for (const note of projectionStalenessLines(projection, projectionFreshness(projection))) {
      lines.push(`  ${note}`);
    }
  }
  for (const note of gitNotes) lines.push(`  ${note}`);
  const pending = await pendingSubmittedLine(context.companionPath, syncOptions.homeDir);
  if (pending) lines.push(`  ${pending}`);
  for (const note of workflowProblemLines(context.companionPath)) lines.push(`  ${note}`);

  return hookOutcome({ systemMessage: lines.join("\n") });
}

/** Plugin-shim entry; exits zero even when the banner fails. */
export function run(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runHook(
    (input) => buildBanner(process.env, hookFolder(input, process.env, process.cwd()), argv),
    (error) =>
      hookOutcome({
        systemMessage: `${FRAMEWORK_NAME}: session banner failed: ${errorMessage(error)}`,
      }),
  );
}
