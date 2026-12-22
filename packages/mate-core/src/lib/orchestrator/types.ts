import type { FrameworkType } from "../../runtime/framework";
import type { WorkflowTicket } from "../../runtime/workflow/workflow";
import type { McpManagerAudienceSelection, McpManagerConfig } from "../mcp-manager/types";

class MateError extends Error {}

export class ConfigError extends MateError {}

export class RepositoryNotSelectedError extends MateError {}

export class RepositoryNotFoundError extends MateError {}

export class AmbiguousCompanionError extends MateError {
  constructor(paths: string[]) {
    super(
      [
        "mate: this working repo is linked from multiple companions.",
        "",
        "  Re-run in a TTY to choose one, or set MATE_ARTIFACT_PATH.",
        ...paths.map((companionPath) => `  - ${companionPath}`),
      ].join("\n"),
    );
  }
}

export class ToolNotAllowedError extends MateError {}

export class LaunchPreflightError extends MateError {}

export class WorkingRepoRequiredError extends MateError {
  /** `typed` is what the user ran when `command` is no command itself, such as `launch`. */
  constructor(command = "launch", typed = command) {
    super(
      [
        `mate: ${command} must be run from a working repository directory.`,
        "",
        "  Current directory does not match any linked working repository.",
        `  Run \`mate ${typed}\` from inside a directory you have registered with:`,
        "",
        "    mate companion link",
        "",
        "  To see linked repositories: mate companion list",
        ...(command === "launch"
          ? [
              "",
              "  To launch from the companion itself: `mate claude -- --companion` or `mate opencode -- --companion`",
            ]
          : []),
      ].join("\n"),
    );
  }
}

export type CompanionSource = "git" | "existing" | "local";

export interface LinkedRepository {
  id: string;
  path: string;
  /**
   * Companion registry only: the real path of the clone's shared Git folder, so
   * a deleted Registered Checkout can be handed over to another Checkout.
   */
  gitCommonDir?: string;
}

export interface CliToolConfig {
  name: string;
  redirectCwd: "companionRoot" | false;
}

export type GitModeProfile = "auto";

/** How changes record tickets: the workflow's `branch.ticket`, else the openspec capability's `ticket`. */
export type TicketFormat = WorkflowTicket;

export interface CapabilityConfig {
  name: string;
  /** openspec only: branch glob patterns (`release/*`) treated as protected besides the default branch. */
  protectedBranches?: string[];
  /** openspec only, legacy: how changes record tickets; the workflow's `branch.ticket` wins. */
  ticket?: string;
  /**
   * openspec only, legacy: Delivery Branch template with `{workset}` and optional `{ticket}`;
   * the workflow's `branch.template` replaces it.
   */
  branchTemplate?: string;
  /** openspec only: `true` records the Step Model with each Step; anything else does not. */
  stepModels?: unknown;
}

export type { FrameworkType } from "../../runtime/framework";

export interface HubMemberSource {
  kind: "git" | "local";
  url?: string;
  ref?: string;
  path?: string;
}

export interface HubMember {
  id: string;
  path: string;
  source: HubMemberSource;
  materializedCommit?: string;
}

export interface HubConfig {
  companions: HubMember[];
}

/**
 * Distribution-name-keyed semver ranges (e.g. `{ mate: ">=0.15.0" }` or
 * `{ "acme-mate": ">=1.2.0" }`). A running CLI only checks the key matching
 * its own distribution name; foreign keys are ignored.
 */
export type EngineConstraints = Record<string, string>;

export type PluginDeclarationPolicy = "default" | "optional";

/**
 * A companion-declared npm plugin: installed by setup/install into the
 * companion's own shared plugin workspace (`.mate/plugins/`) and loaded
 * from there on every invocation. Declaration both registers and activates
 * the plugin; dynamic plugins do not need a separate `capabilities` entry.
 */
export interface PluginDeclaration {
  /** npm package name (e.g. `@acme/custom-plugin`). */
  package: string;
  /**
   * Exact version, semver range, or a moving tag (`latest`, `canary`). Moving
   * tags are re-resolved via `npm update` on every `mate install`; anything
   * else is pinned and only re-resolves when the declaration changes.
   */
  version: string;
  /** Registration policy; absent means `optional`. */
  policy?: PluginDeclarationPolicy;
  /** Opaque plugin parameters, passed to the plugin factory after resolution. */
  config?: unknown;
}

export interface StudioTerminalConfig {
  /** Persona selected with `--agent` when Studio's terminal starts a provider. */
  agent?: string;
}

/**
 * A named slice of a companion's configuration, activated by `MATE_AUDIENCE`.
 * Plugins and capabilities add to the base lists; `studio.terminal.agent`
 * overrides the base. Capabilities here name what a declared plugin provides,
 * never a built-in one, so what `install` writes does not depend on the audience.
 */
export interface AudienceConfig {
  capabilities?: CapabilityConfig[];
  plugins?: PluginDeclaration[];
  studio?: { terminal?: StudioTerminalConfig };
  mcpManager?: McpManagerAudienceSelection;
}

export interface FrameworkConfig {
  type?: FrameworkType;
  git?: GitModeProfile;
  hub?: HubConfig;
  allowedAgents: string[];
  capabilities?: CapabilityConfig[];
  plugins?: PluginDeclaration[];
  migrations?: string[];
  cliTools?: CliToolConfig[];
  packageManagers?: string[];
  engines?: EngineConstraints;
  studio?: { terminal?: StudioTerminalConfig };
  audiences?: Record<string, AudienceConfig>;
  mcpManager?: McpManagerConfig;
}

export interface CompanionRegistryConfig {
  repos: LinkedRepository[];
}

export type LaunchScope = "working-repo" | "companion";

export interface LaunchRequest {
  tool: string;
  args: string[];
  scope?: LaunchScope;
  skipGit?: boolean;
  interactiveGit?: boolean;
  /** The launch's preparation already ran and was reported; its notices are not repeated. */
  quiet?: boolean;
}

export interface LaunchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Set when the agent process ended on a signal rather than its own exit. */
  signal?: NodeJS.Signals | null;
}
