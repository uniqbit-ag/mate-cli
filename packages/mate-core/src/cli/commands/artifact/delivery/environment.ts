import type { WorkingRepoGit } from "../../../../lib/delivery/branches";
import {
  linkedDeliveryEnvironment,
  type DeliveryEnvironment,
} from "../../../../lib/delivery/environment";
import {
  resolveForCapability,
  type LaunchContext,
} from "../../../../lib/orchestrator/framework-context";
import type { CapabilityConfig, LinkedRepository } from "../../../../lib/orchestrator/types";
import type { OriginReader } from "../../../../lib/orchestrator/umbrella-checkouts";
import { WorkingRepoRequiredError } from "../../../../lib/orchestrator/types";
import type { ArtifactType } from "../../../../lib/delivery/staging/artifact-type";
import { loadSubmitWorkflow } from "../../../../lib/delivery/staging/registry";
import type { Workflow } from "../../../../lib/workflow/declaration";
import { errorMessage } from "../../../../runtime/error-message";
import { ensureUnambiguousCompanion } from "../../shared/companion-selection";

export interface DeliveryEnvironmentDeps {
  ensureUnambiguousCompanion?: (cwd: string) => Promise<boolean>;
  resolveContext?: (cwd: string) => Promise<LaunchContext>;
  loadCapabilities?: (context: LaunchContext) => Promise<CapabilityConfig[]>;
  workingRepoGit?: (repoPath: string) => WorkingRepoGit;
  loadLinkedRepositories?: (context: LaunchContext) => Promise<LinkedRepository[]>;
  /** Reads an Umbrella Repository child's `origin`; raw config by default, as worktree planning reads it. */
  readChildOrigin?: OriginReader;
  /** True when the companion's Git mode is `auto`. */
  loadGitAutoMode?: (context: LaunchContext) => Promise<boolean>;
}

async function defaultLoadCapabilities(context: LaunchContext): Promise<CapabilityConfig[]> {
  const config = await context.configStore.load();
  return config.capabilities ?? [];
}

/** A companion without a workflow: a delivery command does nothing, silently, and exits 0. */
export interface NoWorkflow {
  none: true;
}

const NO_WORKFLOW: NoWorkflow = { none: true };

/**
 * A delivery command's answer for a companion without a workflow: nothing, or with `--json`
 * `{"ok":true,"workflow":null}`, so a skill parsing the output never reads silence as success.
 */
export function reportNoWorkflow(json: boolean, emitOut: (line: string) => void): void {
  if (json) emitOut(JSON.stringify({ ok: true, workflow: null }));
}

/**
 * A command's answer when the capability it reads is not enabled: nothing, or with `--json`
 * `{"ok":true,"capability":"<name>","enabled":false}`, so silence never reads as success.
 */
export function reportCapabilityDisabled(
  json: boolean,
  emitOut: (line: string) => void,
  capability: string,
): void {
  if (json) emitOut(JSON.stringify({ ok: true, capability, enabled: false }));
}

/**
 * The companion, the Working Repository with its remote identity, and the configured
 * protected-branch patterns. `error` explains why the command cannot run; it is null
 * when the companion check has already reported the problem. {@link NoWorkflow} for a companion
 * without a workflow.
 */
export async function resolveDeliveryEnvironment(
  deps: DeliveryEnvironmentDeps,
): Promise<DeliveryEnvironment | { error: string | null } | NoWorkflow> {
  const ensureCompanion = deps.ensureUnambiguousCompanion ?? ensureUnambiguousCompanion;
  if (!(await ensureCompanion(process.cwd()))) return { error: null };

  let context: LaunchContext;
  try {
    context = await (deps.resolveContext ?? ((cwd: string) => resolveForCapability(cwd)))(
      process.cwd(),
    );
  } catch (err) {
    if (err instanceof WorkingRepoRequiredError) return { error: err.message };
    throw err;
  }

  const capabilities = await (deps.loadCapabilities ?? defaultLoadCapabilities)(context);

  // An invalid declaration stops here: the built-in type would work on the wrong folders.
  let declared: { workflow: Workflow | null; artifactType?: ArtifactType };
  try {
    declared = await loadSubmitWorkflow(context.companionPath);
  } catch (err) {
    return { error: `mate: ${errorMessage(err)}` };
  }
  const { workflow, artifactType } = declared;
  if (workflow === null) return NO_WORKFLOW;

  const { loadLinkedRepositories, loadGitAutoMode } = deps;
  const environment = await linkedDeliveryEnvironment(
    context,
    capabilities,
    context.repository?.path ?? process.env.MATE_REPO_PATH,
    {
      ...(deps.workingRepoGit ? { workingRepoGit: deps.workingRepoGit } : {}),
      ...(deps.readChildOrigin ? { readChildOrigin: deps.readChildOrigin } : {}),
      ...(loadLinkedRepositories
        ? { loadLinkedRepositories: () => loadLinkedRepositories(context) }
        : {}),
      ...(loadGitAutoMode ? { loadGitAutoMode: () => loadGitAutoMode(context) } : {}),
    },
  );
  return { ...environment, workflow, ...(artifactType ? { artifactType } : {}) };
}
