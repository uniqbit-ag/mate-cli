import path from "node:path";

import { FRAMEWORK_NAME } from "../framework";
import { ConfigStore, defaultConfig, mergeWithDefaults } from "../lib/orchestrator/config-store";
import { GlobalConfigStore } from "../lib/orchestrator/global-config-store";
import {
  dedupeCapabilities,
  getSetupSelectionsFromConfig,
} from "../lib/orchestrator/setup-compatibilities";
import {
  formatSetupGuardrailError,
  inspectSetupPreflight,
} from "../lib/orchestrator/setup-preflight";
import type { FrameworkTool } from "../lib/orchestrator/tool";
import {
  ConfigError,
  type CapabilityConfig,
  type FrameworkConfig,
} from "../lib/orchestrator/types";
import { getClaudePluginRoot } from "../lib/package-paths";
import type { RenderedRuntimeDocuments } from "../runtime/runtime-document-manifest";
import {
  collectManagedGitignoreEntries,
  writeManagedGitignoreBlock,
} from "./setup/plugins/gitignore";
import { untrackSkillCopies } from "./setup/mate-skill-copies";
import { MATE_OWNED_SKILL_NAMES } from "./setup/mate";
import { OPENSPEC_OWNED_ENTRIES } from "./setup/capabilities/openspec";
import { createManagedOutputCollector } from "./setup/managed-output";
import type {
  ManagedOutputReport,
  PluginRegistration,
  SetupContext,
  SetupScope,
} from "./setup/plugin";
import {
  inspectClaudePluginFolders,
  type ClaudePluginContributionFailure,
  type ClaudePluginDirectoryReport,
  type ClaudePluginFolders,
} from "./setup/providers/claude-plugin-folders";
import { getActiveDistribution } from "../distribution";
import { applyRequiredSelectionsToConfig } from "./setup/policy";
import {
  detectGlobalTokensaveIntegrations,
  formatGlobalTokensaveWarning,
  RETIRED_CAPABILITY_NAMES,
  RETIRED_PACKAGE_MANAGER_NAMES,
} from "./setup/retired-capabilities";
import { normalizeRegistration, type PluginRegistry } from "./setup/registry";
import { resolveMcpServers } from "../lib/mcp-manager/resolve";
import { MCP_MANAGER_PLUGIN_ID, toMcpServerDescriptor } from "./setup/capabilities/mcp-manager";
import {
  getCompanionClaudeMcpConfigPath,
  renderManagedClaudeMcpServers,
} from "./setup/providers/claude";
import { readClaudeMcpConfig } from "./setup/providers/claude-format";
import { invalidateInstallState } from "../lib/install";
import type { StartupProgressController } from "../lib/components/startup-progress";
import { emitWarning } from "../lib/live-progress";
import {
  activeAudience,
  describeUnknownAudience,
  pluginInstallTargets,
  readAudienceSelection,
  resolveAudience,
} from "./setup/dynamic-plugins/audiences";
import { hydrateDynamicPlugins } from "./setup/dynamic-plugins/hydrate";
import {
  describeRemovedAudience,
  installPluginWorkspaces,
} from "./setup/dynamic-plugins/workspaces";
import {
  buildSetupInstallationPlan,
  collectRuntimeContributionInputs,
  executeSetupInstallationPlan,
  publishRuntimeClaudePluginMarketplaces,
  renderRuntimeDocuments,
  type SetupInstallationOutcome,
  type SetupInstallationPlan,
} from "./setup/engine";

export interface SetupInput {
  allowedAgents?: string[];
  packageManagers?: string[];
  capabilities?: CapabilityConfig[];
  git?: "auto" | "default";
}

/** Reports setup's phases; `mate companion setup` passes its progress screen. */
export type SetupProgress = Pick<StartupProgressController, "step">;

const silentProgress: SetupProgress = {
  async step(_id, _label, fn) {
    return fn();
  },
};

export interface SetupDependencies {
  cwd?: string;
  configStore?: ConfigStore;
  globalConfigStore?: GlobalConfigStore;
  progress?: SetupProgress;
}

export interface CompanionSyncOptions {
  /** Regenerates OpenSpec CLI output; set only by `mate companion update`. */
  regenerateOpenSpec?: boolean;
  /** The saved config before this run's input; set only by `executeSetup`. */
  previousConfig?: FrameworkConfig;
  /** The active audience's registrations; defaults to the registry's for `MATE_AUDIENCE`. */
  audiencePlugins?: PluginRegistration[];
}

export interface CompanionSyncOutcome extends SetupInstallationOutcome {
  /** The managed output this pass wrote or removed. */
  managedOutput: ManagedOutputReport;
}

export async function applySetupCompatibilities(
  companionPath: string,
  config: FrameworkConfig,
  mode: "setup" | "sync",
  plugins: PluginRegistration[] = getActiveDistribution().registry.baseEntries(),
  repoPath?: string,
  scope: SetupScope = config.type === "hub" ? "hub" : "companion",
  options: CompanionSyncOptions = {},
): Promise<CompanionSyncOutcome> {
  const plan = buildSetupInstallationPlan(config, plugins);
  const activeProviders = plan.activeProviders;
  const managedOutput = createManagedOutputCollector(companionPath);
  const ctx: SetupContext = {
    companionPath,
    config,
    mode,
    activeProviders,
    repoPath,
    scope,
    ...(options.regenerateOpenSpec ? { regenerateOpenSpec: true } : {}),
    previousSetup: options.previousConfig && {
      config: options.previousConfig,
      // Without policies: a required provider the saved config omits was not in use.
      activeProviders: buildSetupInstallationPlan(
        options.previousConfig,
        plugins.map((entry) => normalizeRegistration(entry).plugin),
      ).activeProviders,
    },
    managedOutput: managedOutput.recorder,
  };
  const outcome = await executeSetupInstallationPlan(
    ctx,
    plugins,
    plan,
    options.audiencePlugins ?? activeAudienceEntries(config),
  );
  if (
    scope !== "hub" &&
    (config.capabilities ?? []).some((capability) => capability.name === "tokensave")
  ) {
    const warning = formatGlobalTokensaveWarning(await detectGlobalTokensaveIntegrations(), {
      companionStillConfigured: true,
    });
    if (warning) {
      outcome.warnings.push(warning);
      emitWarning(warning);
    }
  }
  return { ...outcome, managedOutput: managedOutput.report() };
}

function activeAudienceEntries(config: FrameworkConfig): PluginRegistration[] {
  const audience = activeAudience(config);
  return audience === null ? [] : getActiveDistribution().registry.audienceEntries(audience);
}

/**
 * The active Agent Runtimes' documents for a Working Repository, rendered
 * without a write. Runs no plugin phase: the working target reconciles
 * declarations only, so nothing is written to the companion on its behalf.
 */
export async function renderWorkingRuntimeDocuments(
  companionPath: string,
  config: FrameworkConfig,
  repoPath: string,
  plugins: PluginRegistration[] = getActiveDistribution().registry.baseEntries(),
): Promise<RenderedRuntimeDocuments> {
  const { plan, ctx } = planSyncPass(companionPath, config, plugins, {
    repoPath,
    target: "working",
  });
  return renderRuntimeDocuments(ctx, plugins, plan);
}

/**
 * Publishes the enabled Claude plugin folders for a Working Repository's wrap
 * pass, before it renders; see {@link publishRuntimeClaudePluginMarketplaces}.
 */
export async function publishWorkingClaudePluginMarketplaces(
  companionPath: string,
  config: FrameworkConfig,
  repoPath: string,
  plugins: PluginRegistration[] = getActiveDistribution().registry.baseEntries(),
): Promise<ClaudePluginFolders> {
  const { plan, ctx } = planSyncPass(companionPath, config, plugins, {
    repoPath,
    target: "working",
  });
  return publishRuntimeClaudePluginMarketplaces(ctx, plugins, plan);
}

/** A sync pass's plan and context, for a caller that runs no plugin phase. */
function planSyncPass(
  companionPath: string,
  config: FrameworkConfig,
  plugins: PluginRegistration[],
  extra: Pick<SetupContext, "repoPath" | "target"> = {},
): { plan: SetupInstallationPlan; ctx: SetupContext } {
  const plan = buildSetupInstallationPlan(config, plugins);
  const ctx: SetupContext = {
    companionPath,
    config,
    mode: "sync",
    activeProviders: plan.activeProviders,
    ...extra,
  };
  return { plan, ctx };
}

/**
 * The Claude MCP servers `audience` adds to one managed launch: those its
 * enabled plugins declare, plus the `mcpManager` servers it adds to the base
 * set. Runs no plugin phase, so an audience plugin's `apply` never runs. A
 * name the companion's `.mcp.json` already delivers stays base and is listed
 * in `shadowed`.
 */
export async function renderAudienceClaudeMcpServers(
  companionPath: string,
  config: FrameworkConfig,
  audience: string,
  registry: PluginRegistry = getActiveDistribution().registry,
): Promise<{ servers: Record<string, unknown>; shadowed: string[] }> {
  const audienceEntries = registry.audienceEntries(audience);
  const { plan, ctx } = planSyncPass(companionPath, config, [
    ...registry.baseEntries(),
    ...audienceEntries,
  ]);
  const inputs =
    (await collectRuntimeContributionInputs(ctx, audienceEntries, plan)).get("claude") ?? [];
  const catalog = new Set(Object.keys(config.mcpManager?.servers ?? {}));
  const clashes = inputs.flatMap(({ pluginId, enabled, contributions }) =>
    enabled
      ? (contributions.mcpServers ?? [])
          .filter(({ name }) => catalog.has(name))
          .map(({ name }) => `"${name}" (also declared by the "${pluginId}" Capability)`)
      : [],
  );
  if (clashes.length > 0) {
    throw new Error(
      `${MCP_MANAGER_PLUGIN_ID}: mcpManager declares MCP server ${clashes.join(", ")}; rename it in mcpManager.servers.`,
    );
  }
  const base = new Set(resolveMcpServers(config, null).map(({ name }) => name));
  const added = resolveMcpServers(config, audience).filter(({ name }) => !base.has(name));
  const rendered = renderManagedClaudeMcpServers([
    ...inputs,
    {
      pluginId: MCP_MANAGER_PLUGIN_ID,
      enabled: true,
      contributions: { mcpServers: added.map(toMcpServerDescriptor) },
    },
  ]);
  const delivered = (await readClaudeMcpConfig(getCompanionClaudeMcpConfigPath(companionPath)))
    .config.mcpServers;
  const baseNames = new Set(Object.keys(delivered ?? {}));
  return {
    servers: Object.fromEntries(Object.entries(rendered).filter(([name]) => !baseNames.has(name))),
    shadowed: Object.keys(rendered).filter((name) => baseNames.has(name)),
  };
}

/** What an operator sees of the enabled Capabilities' Claude plugin folders. */
export interface ClaudePluginDirectoryInspection {
  plugins: ClaudePluginDirectoryReport[];
  /** Capabilities whose contributions rejected; the other Capabilities are still listed. */
  failures: ClaudePluginContributionFailure[];
}

/**
 * Enabled Capabilities' declared Claude plugin folders and whether `mate claude`
 * passes each, checked against the running install's bundled plugin. Read-only:
 * runs no plugin phase and reconciles nothing.
 */
export async function inspectClaudePluginDirectories(
  companionPath: string,
  config: FrameworkConfig,
  plugins: PluginRegistration[] = getActiveDistribution().registry.baseEntries(),
): Promise<ClaudePluginDirectoryInspection> {
  const { plan, ctx } = planSyncPass(companionPath, config, plugins);
  const failures: ClaudePluginContributionFailure[] = [];
  const inputs = await collectRuntimeContributionInputs(ctx, plugins, plan, (capability, error) =>
    failures.push({
      capability,
      reason: error instanceof Error ? error.message : String(error),
    }),
  );
  return {
    plugins: [
      ...(
        await inspectClaudePluginFolders(inputs.get("claude") ?? [], {
          bundledPluginRoot: getClaudePluginRoot(),
        })
      ).report,
    ],
    failures,
  };
}

/**
 * Skill-root entry names Mate writes or removes by name; any other entry is the companion's own
 * skill. Takes every Capability, enabled or not. One whose contributions throw adds no name.
 */
export async function mateManagedSkillNames(
  companionPath: string,
  plugins: PluginRegistration[] = getActiveDistribution().registry.getEntries(),
): Promise<Set<string>> {
  const names = new Set<string>([...MATE_OWNED_SKILL_NAMES, ...OPENSPEC_OWNED_ENTRIES]);
  try {
    const { plan, ctx } = planSyncPass(companionPath, defaultConfig(), plugins);
    const inputs = await collectRuntimeContributionInputs(ctx, plugins, plan, () => {});
    for (const input of [...inputs.values()].flat()) {
      for (const tree of input.contributions.skillTrees ?? []) names.add(tree.name);
    }
  } catch {}
  return names;
}

function managedGitignoreEntries(companionPath: string, config: FrameworkConfig): string[] {
  const ctx: SetupContext = { companionPath, config, mode: "sync", activeProviders: [] };
  return collectManagedGitignoreEntries(ctx, getActiveDistribution().registry.basePlugins());
}

export async function updateProjectGitignore(
  companionPath: string,
  config: FrameworkConfig,
): Promise<void> {
  const entries = managedGitignoreEntries(companionPath, config);
  await writeManagedGitignoreBlock(path.join(companionPath, ".gitignore"), FRAMEWORK_NAME, entries);
}

/**
 * Stops tracking the Mate skill copies the managed `.gitignore` block lists; the
 * files stay on disk. Only setup and `mate companion update` call it, never a
 * launch or prepare. Returns the paths removed from the index.
 */
export async function untrackManagedSkillCopies(
  companionPath: string,
  config: FrameworkConfig,
): Promise<string[]> {
  return untrackSkillCopies(companionPath, managedGitignoreEntries(companionPath, config));
}

export interface CompanionSyncResult {
  /** For a launch to pass and report; every other caller ignores them. */
  claudePluginFolders: ClaudePluginFolders;
  /** For `mate companion update` to sort changed paths; a launch ignores it. */
  managedOutput: ManagedOutputReport;
}

export async function syncCompanionFiles(
  companionPath: string,
  config: FrameworkConfig,
  repoPath?: string,
  options: Pick<CompanionSyncOptions, "regenerateOpenSpec"> = {},
): Promise<CompanionSyncResult> {
  const outcome = await applySetupCompatibilities(
    companionPath,
    config,
    "sync",
    getActiveDistribution().registry.baseEntries(),
    repoPath,
    undefined,
    options,
  );
  return { claudePluginFolders: outcome.claudePluginFolders, managedOutput: outcome.managedOutput };
}

export const setupToolDeps = {
  executeSetup: (input: SetupInput) => executeSetup(input),
};

const setup: FrameworkTool<SetupInput, { config: FrameworkConfig }> = {
  name: "setup",
  description: "Initialize framework runtime, agent policy, and configure .opencode.",
  async execute(input) {
    return setupToolDeps.executeSetup(input);
  },
};

export async function executeSetup(
  input: SetupInput,
  deps: SetupDependencies = {},
): Promise<{ config: FrameworkConfig }> {
  const cwd = path.resolve(deps.cwd ?? process.cwd());
  const globalConfigStore = deps.globalConfigStore ?? new GlobalConfigStore();
  const preflight = await inspectSetupPreflight(cwd, globalConfigStore);
  if (preflight.kind === "linked-working-repo") {
    throw new ConfigError(formatSetupGuardrailError(cwd, preflight.match));
  }

  const configStore =
    deps.configStore ??
    new ConfigStore(path.join(cwd, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"));
  const config = mergeWithDefaults(await configStore.loadForSetup());
  const previousConfig = structuredClone(config);
  const audience = resolveAudience(config, readAudienceSelection(process.env));
  if (!audience.ok) throw new ConfigError(describeUnknownAudience(audience));
  if (input.allowedAgents !== undefined) {
    config.allowedAgents = [...new Set(input.allowedAgents)];
  }
  if (input.packageManagers !== undefined) {
    config.packageManagers = getSetupSelectionsFromConfig({
      ...config,
      packageManagers: input.packageManagers,
    }).packageManagers;
  } else if (config.packageManagers !== undefined) {
    config.packageManagers = config.packageManagers.filter(
      (name) => !RETIRED_PACKAGE_MANAGER_NAMES.has(name),
    );
  }
  if (input.capabilities !== undefined) {
    config.capabilities = dedupeCapabilities(input.capabilities).filter(
      (capability) => !RETIRED_CAPABILITY_NAMES.has(capability.name),
    );
  } else if (config.capabilities !== undefined) {
    config.capabilities = config.capabilities.filter(
      (capability) => !RETIRED_CAPABILITY_NAMES.has(capability.name),
    );
  }
  if (input.git === "auto") config.git = "auto";
  if (input.git === "default") delete config.git;
  // Required plugins are part of the persisted selection even when explicit
  // flags omit them; the wizard locks them, and doctor reports drift.
  applyRequiredSelectionsToConfig(config);
  await configStore.save(config);

  const companionPath = path.resolve(cwd);
  const progress = deps.progress ?? silentProgress;
  // Declared plugin packages install and hydrate before the setup plan runs,
  // so a fresh clone reaches a fully applied state from one setup run
  // (install → load → plan).
  const installPlugins = async () => {
    const outcome = await installPluginWorkspaces(companionPath, config, audience.active);
    for (const removed of outcome.removed) {
      emitWarning(`${FRAMEWORK_NAME}: ${describeRemovedAudience(removed)}`);
    }
    for (const result of outcome.results) {
      if (result.status === "failed") {
        emitWarning(
          `${FRAMEWORK_NAME}: plugin "${result.package}" failed to install: ${result.error ?? "unknown error"}`,
        );
      }
    }
    if (outcome.declared) await hydrateDynamicPlugins({ companionPath });
  };
  // Without a declaration the run still removes unselected audiences' trees
  // and prunes a stale shared workspace, but shows no step.
  const declaresPlugins = pluginInstallTargets(config, audience.active).some(
    (target) => target.declarations.length > 0,
  );
  if (declaresPlugins) await progress.step("plugins", "Installing plugins", installPlugins);
  else await installPlugins();
  await progress.step("capabilities", "Applying capabilities", () =>
    applySetupCompatibilities(companionPath, config, "setup", undefined, undefined, undefined, {
      previousConfig,
    }),
  );
  await progress.step("register", "Registering companion", async () => {
    const untracked = await untrackManagedSkillCopies(companionPath, config);
    if (untracked.length > 0) {
      emitWarning(
        `${FRAMEWORK_NAME}: ${untracked.length} Mate skill copies are staged as deletions; the files stay on disk. Commit them with .gitignore.`,
      );
    }
    await invalidateInstallState({
      kind: config.type === "hub" ? "hub" : "companion",
      companionPath,
    });

    await globalConfigStore.register(companionPath);
  });

  // Setup no longer fans out to linked repos: capabilities that touch a working repo
  // are applied in that repo's own context, not eagerly from here.
  return { config };
}

export default setup;
