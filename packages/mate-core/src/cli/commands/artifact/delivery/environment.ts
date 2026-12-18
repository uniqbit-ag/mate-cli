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
import { loadSubmitPaths } from "../../../../lib/delivery/staging/registry";
import { errorMessage } from "../../../../runtime/error-message";
import { ensureUnambiguousCompanion } from "../../shared/companion-selection";

export interface DeliveryEnvironmentDeps {
  ensureUnambiguousCompanion?: (cwd: string) => Promise<string | undefined>;
  resolveContext?: (cwd: string) => Promise<LaunchContext>;
  loadCapabilities?: (context: LaunchContext) => Promise<CapabilityConfig[]>;
  workingRepoGit?: (repoPath: string) => WorkingRepoGit;
  loadLinkedRepositories?: (context: LaunchContext) => Promise<LinkedRepository[]>;
  readChildOrigin?: OriginReader;
  loadGitAutoMode?: (context: LaunchContext) => Promise<boolean>;
}

async function defaultLoadCapabilities(context: LaunchContext): Promise<CapabilityConfig[]> {
  const config = await context.configStore.load();
  return config.capabilities ?? [];
}

export interface NoWorkflow {
  none: true;
}

const NO_WORKFLOW: NoWorkflow = { none: true };

export function reportNoWorkflow(json: boolean, emitOut: (line: string) => void): void {
  if (json) emitOut(JSON.stringify({ ok: true, workflow: null }));
}

export function reportCapabilityDisabled(
  json: boolean,
  emitOut: (line: string) => void,
  capability: string,
): void {
  if (json) emitOut(JSON.stringify({ ok: true, capability, enabled: false }));
}

export async function resolveDeliveryEnvironment(
  deps: DeliveryEnvironmentDeps,
): Promise<DeliveryEnvironment | { error: string } | NoWorkflow> {
  const ensureCompanion = deps.ensureUnambiguousCompanion ?? ensureUnambiguousCompanion;
  const unresolved = await ensureCompanion(process.cwd());
  if (unresolved) return { error: unresolved };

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

  let declared: Awaited<ReturnType<typeof loadSubmitPaths>>;
  try {
    declared = await loadSubmitPaths(context.companionPath);
  } catch (err) {
    return { error: `mate: ${errorMessage(err)}` };
  }
  const { paths, types } = declared;
  if (paths === null) return NO_WORKFLOW;
  const [artifactType] = types;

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
  return { ...environment, paths, artifactTypes: types, ...(artifactType ? { artifactType } : {}) };
}
