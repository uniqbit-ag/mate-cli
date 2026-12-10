import type { FrameworkConfig, LinkedRepository } from "../../lib/orchestrator/types";
import type { SessionKind } from "../../runtime/session-kind";
import type { InstallRequirement, InstallRequirementContext } from "./install-contract";
import type { ClaudeHookGroup } from "../../runtime/claude-hook-group";
import type { PluginService } from "./service";
import type { PluginOrigin } from "./dynamic-plugins/paths";

export type SetupScope = "companion" | "hub";

/**
 * Where a reconcile pass lands its documents. `companion` writes the material's
 * own repository; `working` renders the documents an Agent Runtime discovers by
 * its own upward walk and leaves the placing to the Projection Root.
 */
export type ProjectionTarget = "companion" | "working";

export interface SetupContext {
  companionPath: string;
  config: FrameworkConfig;
  mode: "setup" | "sync";
  activeProviders: string[];
  /**
   * The selection before this setup run; absent on every sync. Lets a teardown with
   * machine-wide effects act only on what this run actually deselected.
   */
  previousSetup?: { config: FrameworkConfig; activeProviders: string[] };
  /** Hub setup runs providers but excludes companion-only surfaces. */
  scope?: SetupScope;
  /** Working repository path when syncing from a linked repo (e.g. during launch). */
  repoPath?: string;
  /** Defaults to `companion`, so a caller that names no target is unchanged. */
  target?: ProjectionTarget;
  /**
   * Asks the OpenSpec capability to regenerate its CLI output in `sync` mode.
   * Only `mate companion update` sets it; launches leave committed output alone.
   */
  regenerateOpenSpec?: boolean;
  /**
   * Provider-mediated context services. Always populated when the engine
   * executes a plugin; optional so hand-built contexts (tests, direct calls)
   * remain valid.
   */
  mcp?: McpService;
  instructions?: InstructionsService;
  templates?: TemplatesService;
  /** Collects the managed output a sync pass touched; absent outside one. */
  managedOutput?: ManagedOutputRecorder;
}

export type ManagedOutputOwner = "mate" | "openspec";

/** One path a pass wrote or removed, with the side that owns it. */
export interface ManagedOutputEntry {
  /** Absolute when recorded; companion-relative POSIX in a {@link ManagedOutputReport}. */
  path: string;
  change: "written" | "removed";
  owner: ManagedOutputOwner;
}

export interface ManagedOutputRecorder {
  record(entry: ManagedOutputEntry): void;
}

/** What a sync pass reports it touched, as companion-relative POSIX paths. */
export type ManagedOutputReport = readonly ManagedOutputEntry[];

export interface LaunchPreflightContext {
  companionPath: string;
  config: FrameworkConfig;
  repository?: LinkedRepository;
  providerId: string;
  /** The session the prepare answers for, so a check can skip what that session does not load. */
  sessionKind: SessionKind;
}

/** Provider-agnostic description of an MCP server to register. */
export interface McpServerDescriptor {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  /** Remote transport; absent leaves the runtime's default. */
  transport?: "http" | "sse";
  /** Literal values, written as given. */
  env?: Record<string, string>;
  /** Variable names the runtime expands at start; a value is never written. */
  envRefs?: string[];
  /** Header name to a literal prefix and one variable the runtime expands at start. */
  headerRefs?: Record<string, { prefix: string; variable: string }>;
}

export interface McpService {
  register(descriptor: McpServerDescriptor): Promise<void>;
  /**
   * MCP server names other plugins own in this pass, by name to plugin id:
   * those registered so far and those enabled Capabilities declare.
   */
  owners?(): Promise<ReadonlyMap<string, string>>;
  /** Registers nothing more this pass and keeps the plugin's previous servers in place, reporting `reason`. */
  withhold?(reason: string): void;
}

export interface InstructionsService {
  append(content: string, options?: { providers?: string[] }): Promise<void>;
}

export interface TemplatesService {
  render(templatePath: string, destination: string, data?: Record<string, string>): Promise<void>;
}

/**
 * Provider-native implementations of the context services a provider can
 * host. The engine routes capability service calls to every active provider
 * that declares the matching hosting implementation.
 */
export interface ProviderHosting {
  mcp?: {
    register(ctx: SetupContext, descriptor: McpServerDescriptor): Promise<void>;
    unregister(ctx: SetupContext, name: string): Promise<void>;
  };
  instructions?: {
    /** Absolute path of the provider's instruction surface for this companion. */
    getFilePath(ctx: SetupContext): string;
  };
}

export interface ProviderPlugin extends Plugin {
  kind: "provider";
  hosting?: ProviderHosting;
}

/**
 * A CLI subcommand contributed by a plugin. `createMate` mounts each entry on
 * the distribution binary as `<distribution> cap <namespace> <name>` (the
 * namespace defaults to the plugin id, overridable via `cliNamespace`),
 * independent of plugin selection — commands guard their own preconditions
 * (see `ensureCapabilityEnabled`). Framework `cap` subcommands always win
 * over plugin namespaces.
 */
export interface PluginCliCommand {
  name: string;
  description: string;
  run(argv: string[]): Promise<void>;
}

export interface Plugin {
  id: string;
  kind: "provider" | "capability" | "packageManager" | "integration" | "root";
  label: string;
  description: string;
  defaultSelected: boolean;
  /**
   * `false` keeps the plugin out of setup selectors: it is enabled implicitly
   * rather than chosen directly. Defaults to true.
   */
  selectable?: boolean;
  isEnabled(config: FrameworkConfig): boolean;
  apply(ctx: SetupContext): Promise<void>;
  teardown(ctx: SetupContext): Promise<void>;
  gitignoreEntries?(ctx: SetupContext): string[];
  persistGitignoreEntries?: boolean;
  getInstallRequirements?(ctx: InstallRequirementContext): InstallRequirement[];
  cliCommands?: PluginCliCommand[];
  /** CLI namespace for `cliCommands` under `<distribution> cap`; defaults to `id`. */
  cliNamespace?: string;
  /** A service next to Mate: its command, daemon connection and Studio contribution. */
  service?: PluginService;
}

/**
 * Governs how a distribution treats a registered plugin:
 * - "required": always enabled, locked in selection surfaces, never torn down by deselection
 * - "default": pre-selected but deselectable
 * - "optional": opt-in
 */
export type PluginPolicy = "required" | "default" | "optional";

/**
 * A plugin registration entry. Bare plugins derive their policy from
 * `defaultSelected` (`true` → "default", `false` → "optional").
 */
export type PluginRegistration =
  | Plugin
  | { plugin: Plugin; policy: PluginPolicy; origin?: PluginOrigin };

/**
 * A hook group a Capability contributes to a runtime's settings. `marker` is
 * the command substring that identifies the group as Mate-managed (D4 marker
 * scheme): reconciliation strips every group whose command contains any
 * declared marker before re-adding the groups of enabled Capabilities.
 */
export interface HookGroupContribution {
  event: string;
  marker: string;
  group: ClaudeHookGroup;
}

/** A skill directory copied into `<runtime dir>/skills/<name>`. */
export interface SkillTreeContribution {
  name: string;
  sourceDir: string;
}

/**
 * A managed guidance section in the runtime's agent instruction file
 * (CLAUDE.md / AGENTS.md). Reconciled as a framework-managed block; on
 * teardown a section in a file shared with another active runtime is only
 * stripped together with the last runtime using that file.
 */
export interface GuidanceSectionContribution {
  content: string;
}

/**
 * A plugin reference entry in the runtime's config (OpenCode `plugin` array).
 * `isManagedReference` identifies entries this contribution owns so stale
 * variants (e.g. older pins) are replaced and teardown removes only them.
 */
export interface PluginReferenceContribution {
  reference: string;
  isManagedReference(entry: unknown): boolean;
  /** Config files to reconcile, relative to the runtime dir. Defaults to both OpenCode configs. */
  configFiles?: string[];
  /**
   * The published package behind `reference`. Where the distribution supplies
   * an installed copy of exactly this package, the owning Runtime Surface binds
   * the contribution to those files instead of the published reference.
   */
  preinstalled?: { packageName: string; version: string };
}

/**
 * A real, provider-native agent definition file, written to
 * `<runtime dir>/agents/<name>.md` and selectable via `--agent <name>`.
 * Unlike a guidance section, the whole file is managed content (no merge with
 * unmanaged text) — the Capability pre-renders `content` per runtime, since
 * frontmatter shape (Claude's `name`/`hidden`, OpenCode's `mode`) differs.
 * Reconciled in both companion and hub scope: an agent definition is exactly
 * the kind of artifact a repo-less hub needs.
 */
export interface AgentDefinitionContribution {
  /** Agent name; the file is written to `<runtime dir>/agents/<name>.md`. */
  name: string;
  /** Full file content, including frontmatter, ready to write as-is. */
  content: string;
}

/** A Claude Code plugin folder, declared under the `claude` key. Launch-only: never written to a file. */
export interface PluginDirectoryContribution {
  /** Absolute path of the folder holding `.claude-plugin/plugin.json`. */
  path: string;
}

/**
 * Declarative Agent Runtime contributions of one Capability for one runtime.
 * The runtime's Runtime Surface reconciles these symmetrically: applied while
 * the Capability is enabled, removed when it is not, idempotent across runs.
 * `pluginDirectories` is the exception: gathered for the launch, written nowhere.
 */
export interface RuntimeContributions {
  mcpServers?: McpServerDescriptor[];
  hookGroups?: HookGroupContribution[];
  /**
   * Claude only. Markers this Capability owns apart from `hookGroups`: the
   * companion pass strips matching managed groups, enabled or not. Adds no group.
   */
  hookMarkers?: string[];
  permissionEntries?: string[];
  guidanceSections?: GuidanceSectionContribution[];
  skillTrees?: SkillTreeContribution[];
  pluginReferences?: PluginReferenceContribution[];
  agentDefinitions?: AgentDefinitionContribution[];
  pluginDirectories?: PluginDirectoryContribution[];
}

/**
 * Contributions keyed by runtime id ("claude", "opencode"). Keyed-by-runtime
 * because the payload shapes are runtime-specific (hook groups are
 * Claude-shaped, plugin references OpenCode-shaped); a runtime-agnostic
 * declaration would only push translation into every capability.
 *
 * The reserved `all` key declares runtime-neutral MCP servers once and holds
 * nothing else: they reach every runtime whose Runtime Surface renders MCP
 * servers and that declares no `mcpServers` of its own (an empty list counts
 * as declared; an empty `all` list as absent).
 *
 * A Capability that declares no `agy` entry and no `all` servers reaches agy
 * with its `opencode` servers; any `agy` entry, even `{}`, opts out of that.
 * With non-empty `all` servers, agy gets them and keeps that fallback beside
 * them; an `all` server wins a name it shares with an `opencode` one.
 */
export type RuntimeContributionsByRuntime = Partial<Record<string, RuntimeContributions>> & {
  all?: RuntimeNeutralContributions;
};

/** `all`'s contributions: MCP servers only, every other key excluded. */
export type RuntimeNeutralContributions = Pick<RuntimeContributions, "mcpServers"> & {
  [K in Exclude<keyof RuntimeContributions, "mcpServers">]?: never;
};

/** Whether a contribution value declares anything: an empty list, `undefined` or `null` does not. */
export function isContributed(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
}

/**
 * One Capability's contributions for one runtime, as handed to that runtime's
 * Runtime Surface reconciliation. Disabled Capabilities participate too: their
 * declarations define the managed entries to strip.
 */
export interface CapabilityContributionInput {
  pluginId: string;
  enabled: boolean;
  /** Capability enabled regardless of runtime; absent means disabled. */
  capabilityEnabled?: boolean;
  contributions: RuntimeContributions;
}

export interface CapabilityPlugin extends Plugin {
  kind: "capability";
  requires?: { packageManagers: string[] };
  /**
   * Declare Agent Runtime contributions as data. Called on every setup/sync
   * pass for all registered Capabilities — enabled ones contribute their
   * entries, disabled ones only widen the managed strip set so their previous
   * entries are removed. May be async (e.g. reading a companion-local
   * override file) — the engine always awaits the result.
   */
  getRuntimeContributions?(
    ctx: SetupContext,
  ): RuntimeContributionsByRuntime | Promise<RuntimeContributionsByRuntime>;
  forProvider?: Record<
    string,
    {
      apply(ctx: SetupContext): Promise<void>;
      teardown(ctx: SetupContext): Promise<void>;
      preflight?(ctx: LaunchPreflightContext): Promise<string[]>;
    }
  >;
  /**
   * Hub-scope counterparts to apply/teardown. The engine calls these instead
   * of apply/teardown when ctx.scope === "hub", never in addition. Absent
   * hooks keep the capability-phase action skipped for hub scope, unchanged.
   */
  applyHub?(ctx: SetupContext): Promise<void>;
  teardownHub?(ctx: SetupContext): Promise<void>;
}
