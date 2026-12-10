import path from "node:path";

import { getActiveDistribution } from "../../distribution";
import { FRAMEWORK_NAME } from "../../framework";
import type { FrameworkConfig } from "../../lib/orchestrator/types";
import {
  runtimeSurfaces,
  type RuntimeSurfaceBinding,
  type RuntimeSurfaceWithdrawer,
} from "../../lib/orchestrator/agent-runtime-bindings";
import { getClaudePluginRoot } from "../../lib/package-paths";
import type { RenderedRuntimeDocuments } from "../../runtime/runtime-document-manifest";
import { MCP_MANAGER_PLUGIN_ID } from "./capabilities/mcp-manager";
import {
  collectHostingProviders,
  ContextServiceMediator,
  describeWithdrawn,
  removeManagedBlocksForPlugin,
  type WithdrawnOwner,
} from "./context-services";
import type {
  CapabilityContributionInput,
  CapabilityPlugin,
  Plugin,
  PluginRegistration,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "./plugin";
import { declaredHookMarkers } from "./providers/claude";
import {
  inspectClaudePluginFolders,
  publishClaudePluginFolders,
  type ClaudePluginFolders,
} from "./providers/claude-plugin-folders";
import { audienceCapabilityIds } from "./dynamic-plugins/audiences";
import { normalizeRegistration, type NormalizedRegistration } from "./registry";
import { projectionRepoRoot, surfaceRoot } from "./surface-target";
import { emitWarning } from "../../lib/live-progress";
import { errorMessage } from "../../runtime/error-message";

export interface SetupInstallationPlanAction {
  phase: Plugin["kind"];
  pluginId: string;
  action: "apply" | "teardown";
  providerId?: string;
  skipReason?: string;
}

export interface SetupInstallationPlan {
  activeProviders: string[];
  actions: SetupInstallationPlanAction[];
}

export interface SetupInstallationOutcome {
  executedActions: SetupInstallationPlanAction[];
  skippedActions: SetupInstallationPlanAction[];
  warnings: string[];
  /**
   * Enabled Capabilities' Claude plugin folders, published outside a hub (a hub
   * has no wrap for plain sessions to load them through); never printed here.
   */
  claudePluginFolders: ClaudePluginFolders;
}

/**
 * A phase's entries in registration order, except that `mcp-manager` applies
 * after every other Capability, including hydrated ones, so its clash check
 * sees the servers they register.
 */
function phaseEntries(entries: NormalizedRegistration[], phase: Plugin["kind"]) {
  const inPhase = entries.filter((candidate) => candidate.plugin.kind === phase);
  return [
    ...inPhase.filter((entry) => entry.plugin.id !== MCP_MANAGER_PLUGIN_ID),
    ...inPhase.filter((entry) => entry.plugin.id === MCP_MANAGER_PLUGIN_ID),
  ];
}

export function buildSetupInstallationPlan(
  config: FrameworkConfig,
  registrations: PluginRegistration[],
): SetupInstallationPlan {
  const entries = registrations.map(normalizeRegistration);
  // Required plugins are always treated as enabled: saved selections cannot
  // deselect them and deselection never produces a teardown action.
  const isEntryEnabled = (entry: NormalizedRegistration) =>
    entry.policy === "required" || entry.plugin.isEnabled(config);

  const activeProviders = entries
    .filter((entry) => entry.plugin.kind === "provider" && isEntryEnabled(entry))
    .map((entry) => entry.plugin.id);
  const activePackageManagers = config.packageManagers ?? ["bun"];
  const actions: SetupInstallationPlanAction[] = [];

  for (const phase of [
    "provider",
    "packageManager",
    "capability",
    "integration",
    "root",
  ] as const) {
    for (const entry of phaseEntries(entries, phase)) {
      const plugin = entry.plugin;
      if (phase === "root") {
        actions.push({ phase, pluginId: plugin.id, action: "apply" });
        continue;
      }

      if (phase !== "capability") {
        actions.push({
          phase,
          pluginId: plugin.id,
          action: isEntryEnabled(entry) ? "apply" : "teardown",
        });
        continue;
      }

      const capability = plugin as CapabilityPlugin;
      const missingRequirement = capability.requires?.packageManagers.find(
        (packageManager) => !activePackageManagers.includes(packageManager),
      );
      const enabled = isEntryEnabled(entry) && missingRequirement === undefined;

      actions.push({
        phase,
        pluginId: plugin.id,
        action: enabled ? "apply" : "teardown",
        skipReason:
          missingRequirement === undefined
            ? undefined
            : `requires ${missingRequirement} package manager`,
      });

      for (const providerId of Object.keys(capability.forProvider ?? {})) {
        actions.push({
          phase,
          pluginId: plugin.id,
          providerId,
          action: enabled && activeProviders.includes(providerId) ? "apply" : "teardown",
        });
      }
    }
  }

  return { activeProviders, actions };
}

export async function executeSetupInstallationPlan(
  ctx: SetupContext,
  registrations: PluginRegistration[],
  plan: SetupInstallationPlan,
  /** The active audience's registrations; only their declarations are read. */
  audienceRegistrations: PluginRegistration[] = [],
): Promise<SetupInstallationOutcome> {
  const plugins = registrations.map((entry) => normalizeRegistration(entry).plugin);
  const pluginById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  const executedActions: SetupInstallationPlanAction[] = [];
  const skippedActions: SetupInstallationPlanAction[] = [];
  const warnings: string[] = [];

  const distribution = getActiveDistribution();
  const warn = (message: string): void => {
    warnings.push(message);
    emitWarning(message);
  };
  const withdrawnOwners = audienceCapabilityIds(ctx.config);
  const mediator = new ContextServiceMediator({
    ctx,
    frameworkName: FRAMEWORK_NAME,
    hostingProviders: collectHostingProviders(plugins, plan.activeProviders),
    assetOverrideRoots: distribution.config.assetRoots,
    withdrawnOwners,
    warn,
    declaredMcpOwners: async () => {
      const owners = new Map<string, string>();
      /** A rejecting Capability fails the reconcile below, which reports it. */
      const inputs = await collectContributionInputs(ctx, plugins, plan, () => {});
      for (const input of [...inputs.values()].flat()) {
        if (!input.capabilityEnabled) continue;
        for (const server of input.contributions.mcpServers ?? []) {
          owners.set(server.name, input.pluginId);
        }
      }
      return owners;
    },
  });

  for (const action of plan.actions) {
    const plugin = pluginById.get(action.pluginId);
    if (!plugin) {
      continue;
    }

    if (ctx.scope === "hub" && action.phase !== "provider") {
      if (action.phase === "capability" && !action.providerId) {
        const capability = plugin as CapabilityPlugin;
        const hubHandler = action.action === "apply" ? capability.applyHub : capability.teardownHub;
        if (hubHandler) {
          mediator.track(action.pluginId);
          const actionCtx: SetupContext = { ...ctx, ...mediator.servicesFor(action.pluginId) };
          await hubHandler(actionCtx);
          executedActions.push(action);
        }
      }
      continue;
    }

    if (action.skipReason) {
      skippedActions.push(action);
      const warning = `${action.pluginId} capability disabled: ${action.skipReason}`;
      warnings.push(warning);
      emitWarning(warning);
    }

    // Track every planned plugin so bookkeeping reconciles entries the plugin
    // no longer registers (including all of them on teardown).
    mediator.track(action.pluginId);
    const actionCtx: SetupContext = { ...ctx, ...mediator.servicesFor(action.pluginId) };

    if (action.providerId) {
      const capability = plugin as CapabilityPlugin;
      const handler = capability.forProvider?.[action.providerId];
      if (!handler) {
        continue;
      }
      await handler[action.action](actionCtx);
      executedActions.push(action);
      continue;
    }

    await plugin[action.action](actionCtx);
    executedActions.push(action);
  }

  const { withdrawn, recordedMcpServers } = await mediator.finalize();

  const inputsByRuntime = await reconcileCapabilityContributions(
    ctx,
    plugins,
    plan,
    mediator.registeredMcpServers(),
  );
  if (ctx.scope !== "hub") {
    const owners = new Set([...withdrawnOwners].filter((id) => !pluginById.has(id)));
    const audiencePlugins = audienceRegistrations
      .map((entry) => normalizeRegistration(entry).plugin)
      .filter((plugin) => owners.has(plugin.id));
    const message = describeWithdrawn(FRAMEWORK_NAME, [
      ...withoutNamesWrittenBack(withdrawn, inputsByRuntime, plan.activeProviders),
      ...(await withdrawAudienceDeclarations(
        ctx,
        plan,
        owners,
        audiencePlugins,
        inputsByRuntime,
        recordedMcpServers,
        withdrawn,
      )),
    ]);
    if (message) warn(message);
  }
  const claudeInputs = inputsByRuntime.get("claude") ?? [];
  const folderOptions = { bundledPluginRoot: getClaudePluginRoot() };
  const claudePluginFolders =
    ctx.scope === "hub"
      ? await inspectClaudePluginFolders(claudeInputs, folderOptions)
      : await publishClaudePluginFolders(claudeInputs, folderOptions);

  return { executedActions, skippedActions, warnings, claudePluginFolders };
}

/** The withdrawer of each Runtime Surface that can take back a withdrawn Capability's entries. */
function runtimeSurfaceWithdrawers(): [string, RuntimeSurfaceWithdrawer][] {
  return runtimeSurfaces().flatMap(([runtimeId, surface]) =>
    surface.withdraw ? [[runtimeId, surface.withdraw]] : [],
  );
}

async function withdrawAudienceDeclarations(
  ctx: SetupContext,
  plan: SetupInstallationPlan,
  owners: ReadonlySet<string>,
  audiencePlugins: Plugin[],
  baseInputsByRuntime: ReadonlyMap<string, CapabilityContributionInput[]>,
  recordedMcpServers: ReadonlySet<string>,
  recordedWithdrawn: readonly WithdrawnOwner[],
): Promise<WithdrawnOwner[]> {
  if (owners.size === 0) return [];
  const audienceInputs = await collectContributionInputs(
    ctx,
    audiencePlugins,
    plan,
    leaveDeclarationFailuresToTheLaunch,
  );
  const root = surfaceRoot(ctx);
  const withdrawn: WithdrawnOwner[] = [];
  for (const [runtimeId, surface] of runtimeSurfaceWithdrawers()) {
    const kept = new Set([
      ...recordedMcpServers,
      ...declaredServerNames(baseInputsByRuntime.get(runtimeId)),
    ]);
    for (const pluginId of owners) {
      const candidates = new Set([
        ...declaredServerNames(
          audienceInputs.get(runtimeId)?.filter((input) => input.pluginId === pluginId),
        ),
        ...recordedWithdrawn
          .filter((owner) => owner.pluginId === pluginId)
          .flatMap((owner) => owner.mcpServers),
      ]);
      const mcpServers: string[] = [];
      for (const name of candidates) {
        const removed = !kept.has(name) && (await removeWithdrawnServer(surface, root, name));
        if (removed && !surface.localMcpConfig) mcpServers.push(name);
      }
      const guidanceBlocks = await removeManagedBlocksForPlugin(
        path.join(root, surface.guidanceFile),
        FRAMEWORK_NAME,
        pluginId,
      );
      if (mcpServers.length > 0 || guidanceBlocks.length > 0) {
        withdrawn.push({ pluginId, mcpServers, guidanceBlocks });
      }
    }
  }
  return withdrawn;
}

/** A gitignored local MCP config the user broke warns instead of failing the whole pass. */
async function removeWithdrawnServer(
  surface: RuntimeSurfaceWithdrawer,
  root: string,
  name: string,
): Promise<boolean> {
  if (!surface.localMcpConfig) return surface.removeMcpServer(root, name);
  try {
    return await surface.removeMcpServer(root, name);
  } catch (error) {
    emitWarning(`could not remove withdrawn MCP server "${name}": ${errorMessage(error)}`);
    return false;
  }
}

// The launch that renders the audience's servers reports a failing declaration.
function leaveDeclarationFailuresToTheLaunch(): void {}

function declaredServerNames(inputs: readonly CapabilityContributionInput[] = []): Set<string> {
  return new Set(
    inputs.flatMap((input) => (input.contributions.mcpServers ?? []).map(({ name }) => name)),
  );
}

function withoutNamesWrittenBack(
  withdrawn: readonly WithdrawnOwner[],
  baseInputsByRuntime: ReadonlyMap<string, CapabilityContributionInput[]>,
  activeProviders: readonly string[],
): WithdrawnOwner[] {
  // agy's MCP config is gitignored, so its servers are not part of the committed-files warning.
  const withdrawers = new Set(
    runtimeSurfaceWithdrawers()
      .filter(([, surface]) => !surface.localMcpConfig)
      .map(([runtimeId]) => runtimeId),
  );
  const declaredPerRuntime = activeProviders
    .filter((runtimeId) => withdrawers.has(runtimeId))
    .map((runtimeId) =>
      declaredServerNames(baseInputsByRuntime.get(runtimeId)?.filter((input) => input.enabled)),
    );
  return withdrawn.map((owner) => ({
    ...owner,
    mcpServers: owner.mcpServers.filter(
      (name) => !declaredPerRuntime.every((declared) => declared.has(name)),
    ),
  }));
}

/**
 * Antigravity CLI reads MCP servers in a vendor-neutral shape, so a Capability
 * that declares nothing for `agy` reaches it with its OpenCode servers; an
 * explicit `agy` contribution, even an empty one, opts out. The fallback only
 * borrows OpenCode's servers, so any `agy` entry withholds them; `all` targets
 * every runtime explicitly and yields only to the runtime's own `mcpServers`.
 */
function withAgyMcpFallback(
  byRuntime: RuntimeContributionsByRuntime,
): RuntimeContributionsByRuntime {
  if (Object.hasOwn(byRuntime, "agy")) return byRuntime;
  const mcpServers = byRuntime.opencode?.mcpServers;
  if (!mcpServers || mcpServers.length === 0) return byRuntime;
  return { ...byRuntime, agy: { mcpServers: [...mcpServers] } };
}

/**
 * Each Runtime Surface's MCP servers: the runtime's own `mcpServers` (even an
 * empty list), else the non-empty runtime-neutral `all` servers. agy also keeps
 * its OpenCode fallback beside them, `all` winning a shared name, so adding
 * `all` neither drops a borrowed server nor leaves it unmanaged in agy's config.
 * Drops `all`, which no Runtime Surface reads, and throws when `all` holds
 * anything but `mcpServers`.
 */
function withRuntimeNeutralMcp(
  capabilityId: string,
  byRuntime: RuntimeContributionsByRuntime,
): RuntimeContributionsByRuntime {
  if (!Object.hasOwn(byRuntime, "all")) return withAgyMcpFallback(byRuntime);
  const { all, ...own } = byRuntime;
  // As local-plugin confinement judges them: an empty list or a missing value contributes nothing.
  const extra = Object.entries(all ?? {})
    .filter(([key, value]) => key !== "mcpServers" && isDeclared(value))
    .map(([key]) => key);
  if (extra.length > 0) {
    throw new Error(
      `Capability "${capabilityId}" declares ${extra.join(", ")} under the runtime-neutral key "all", ` +
        "which takes only mcpServers.",
    );
  }
  const neutral = all?.mcpServers;
  if (!neutral?.length) return withAgyMcpFallback(own);
  const neutralNames = new Set(neutral.map(({ name }) => name));
  const borrowed = (withAgyMcpFallback(own).agy?.mcpServers ?? []).filter(
    ({ name }) => !neutralNames.has(name),
  );
  const expanded: RuntimeContributionsByRuntime = { ...own };
  for (const [runtimeId] of runtimeSurfaces()) {
    const declared = own[runtimeId];
    if (declared?.mcpServers !== undefined) continue;
    const fallback = runtimeId === "agy" ? borrowed : [];
    expanded[runtimeId] = { ...declared, mcpServers: [...neutral, ...fallback] };
  }
  return expanded;
}

function isDeclared(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

/** Markers are substring matches, so an empty one would strip every hook group with a command. */
function assertHookMarkers(capabilityId: string, byRuntime: RuntimeContributionsByRuntime): void {
  const markers = Object.values(byRuntime).flatMap((contributions) =>
    contributions ? declaredHookMarkers(contributions) : [],
  );
  const invalid = markers.find((marker) => marker.trim() === "");
  if (invalid !== undefined) {
    throw new Error(
      `Capability "${capabilityId}" declares an invalid hook marker ${JSON.stringify(invalid)}: ` +
        "a marker needs at least one non-whitespace character.",
    );
  }
}

/**
 * The declared Capability contributions of one pass, keyed by runtime. Shared
 * by both targets: what a companion pass writes is what a working pass renders.
 */
async function collectContributionInputs(
  ctx: SetupContext,
  plugins: Plugin[],
  plan: SetupInstallationPlan,
  onContributionError?: ContributionErrorHandler,
): Promise<Map<string, CapabilityContributionInput[]>> {
  // The plan already resolved enablement (policy, saved selection, package
  // manager requirements); mirror it instead of recomputing.
  const enabledByPluginId = new Map(
    plan.actions
      .filter((action) => action.phase === "capability" && action.providerId === undefined)
      .map((action) => [action.pluginId, action.action === "apply"]),
  );

  const inputsByRuntime = new Map<string, CapabilityContributionInput[]>();
  for (const plugin of plugins) {
    if (plugin.kind !== "capability") continue;
    const capability = plugin as CapabilityPlugin;
    if (!capability.getRuntimeContributions) continue;
    const enabled = enabledByPluginId.get(capability.id) ?? false;
    let byRuntime: RuntimeContributionsByRuntime;
    try {
      byRuntime = withRuntimeNeutralMcp(
        capability.id,
        await capability.getRuntimeContributions(ctx),
      );
      assertHookMarkers(capability.id, byRuntime);
    } catch (error) {
      if (!onContributionError) throw error;
      onContributionError(capability.id, error);
      continue;
    }
    for (const [runtimeId, contributions] of Object.entries(byRuntime)) {
      if (!contributions) continue;
      // Inactive runtimes still reconcile — with everything disabled — so a
      // deselected runtime's managed entries (skill trees, guidance blocks)
      // are torn down. The surfaces never create files for disabled inputs.
      const runtimeActive = plan.activeProviders.includes(runtimeId);
      const inputs = inputsByRuntime.get(runtimeId) ?? [];
      inputs.push({
        pluginId: capability.id,
        enabled: enabled && runtimeActive,
        capabilityEnabled: enabled,
        contributions,
      });
      inputsByRuntime.set(runtimeId, inputs);
    }
  }
  return inputsByRuntime;
}

/**
 * Reconcile declared Capability contributions through every active runtime's
 * Runtime Surface (spec: plugin-engine). Runs after all plugin phases, so
 * providers are always done first. Disabled capabilities participate with
 * `enabled: false` and drive teardown of their managed entries. Returns the
 * inputs it reconciled, so the pass derives launch-only data from the same ones.
 */
async function reconcileCapabilityContributions(
  ctx: SetupContext,
  plugins: Plugin[],
  plan: SetupInstallationPlan,
  registeredMcpServers: ReadonlySet<string>,
): Promise<Map<string, CapabilityContributionInput[]>> {
  const inputsByRuntime = await collectContributionInputs(ctx, plugins, plan);
  const surfaces = new Map<string, RuntimeSurfaceBinding>(runtimeSurfaces());
  for (const [runtimeId, inputs] of inputsByRuntime) {
    const reconcile = surfaces.get(runtimeId)?.reconcile;
    if (!reconcile || inputs.length === 0) continue;
    /** The mediator registers through active runtimes only. */
    const spared = plan.activeProviders.includes(runtimeId)
      ? registeredMcpServers
      : new Set<string>();
    await reconcile(
      ctx,
      inputs.map((input) => sparingRegistered(input, spared)),
    );
  }
  return inputsByRuntime;
}

/** A disabled Capability's teardown never removes a name another plugin registered this pass. */
function sparingRegistered(
  input: CapabilityContributionInput,
  registered: ReadonlySet<string>,
): CapabilityContributionInput {
  const servers = input.contributions.mcpServers;
  if (input.capabilityEnabled || !servers?.some((server) => registered.has(server.name))) {
    return input;
  }
  const mcpServers = servers.filter((server) => !registered.has(server.name));
  return { ...input, contributions: { ...input.contributions, mcpServers } };
}

/** Receives one Capability's rejected contributions; that Capability then contributes nothing. */
export type ContributionErrorHandler = (capabilityId: string, error: unknown) => void;

/**
 * One pass's declared Capability contributions by runtime, collected without a
 * reconcile. A rejecting Capability fails the collection unless
 * `onContributionError` takes its error; only diagnostics should pass one.
 */
export async function collectRuntimeContributionInputs(
  ctx: SetupContext,
  registrations: PluginRegistration[],
  plan: SetupInstallationPlan,
  onContributionError?: ContributionErrorHandler,
): Promise<Map<string, CapabilityContributionInput[]>> {
  const plugins = registrations.map((entry) => normalizeRegistration(entry).plugin);
  return collectContributionInputs(ctx, plugins, plan, onContributionError);
}

/**
 * The same declarations, rendered rather than written: a working-target pass
 * produces the documents and the Projection Root places them, so no Runtime
 * Surface reaches inside a Working Repository. Refuses before anything renders
 * when the context has no Working Repository: every document is addressed by it.
 * Its warnings are data for the caller, never printed here.
 */
export async function renderRuntimeDocuments(
  ctx: SetupContext,
  registrations: PluginRegistration[],
  plan: SetupInstallationPlan,
): Promise<RenderedRuntimeDocuments> {
  projectionRepoRoot(ctx);
  const inputsByRuntime = await collectRuntimeContributionInputs(ctx, registrations, plan);
  const rendered: RenderedRuntimeDocuments = { documents: [], warnings: [] };
  for (const [runtimeId, surface] of runtimeSurfaces()) {
    if (!ctx.activeProviders.includes(runtimeId)) continue;
    const { documents, warnings } = await surface.renderWorking(
      ctx,
      inputsByRuntime.get(runtimeId) ?? [],
    );
    rendered.documents.push(...documents);
    rendered.warnings.push(...warnings);
  }
  return rendered;
}

/**
 * Publishes the enabled Claude plugin folders for a wrap pass, before it
 * renders: writes Mate's marketplace files and removes those of disabled
 * Capabilities. Runs no plugin phase.
 */
export async function publishRuntimeClaudePluginMarketplaces(
  ctx: SetupContext,
  registrations: PluginRegistration[],
  plan: SetupInstallationPlan,
): Promise<ClaudePluginFolders> {
  const inputsByRuntime = await collectRuntimeContributionInputs(ctx, registrations, plan);
  return publishClaudePluginFolders(inputsByRuntime.get("claude") ?? [], {
    bundledPluginRoot: getClaudePluginRoot(),
  });
}
