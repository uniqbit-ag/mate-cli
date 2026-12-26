import type { MissingMcpVariable } from "../../../lib/mcp-manager/resolve";
import type { PluginVerificationFailure } from "../../../tools/setup/dynamic-plugins/verify";
import type {
  ClaudePluginContributionFailure,
  ClaudePluginDirectoryReport,
} from "../../../tools/setup/providers/claude-plugin-folders";

export type DoctorKind = "core" | "working" | "companion" | "hub";

export interface DoctorToolInstallation {
  tool: string;
  source: string;
  status: "ok" | "missing";
  path: string | null;
  /** Set for a tool Mate ships itself, such as the OpenSpec CLI. */
  version?: string;
}

export interface DoctorHubMember {
  id: string;
  source: "git" | "local";
  path: string;
  exists: boolean;
  commitStatus: "ok" | "drifted" | "missing" | "unknown";
  materializedCommit: string | null;
  actualCommit: string | null;
}

export interface DoctorUmbrellaChild {
  path: string;
  repository: string | null;
  status: "covered" | "own link (not covered)" | "no forge origin";
}

export interface DoctorFriction {
  days: number;
  events: number;
  top: { fingerprint: string; events: number } | null;
}

export interface DoctorCheckout {
  /** The root of the Checkout holding the current directory. */
  root: string;
  /**
   * `registered`: the clone's Registered Checkout. `other`: another Checkout of
   * the clone. `not-recognized`: a linked worktree whose record in the shared
   * Git folder names another folder, which `git worktree repair` fixes.
   */
  role: "registered" | "other" | "not-recognized";
  repositoryId: string | null;
  registeredCheckout: string | null;
  /** The Checkout whose Claude wrap serves this one. */
  servingClaudeWrap: string;
  /** Set when plain `claude` sessions here start without Mate's session prepare. */
  servingWrapWarning?: string;
}

export interface AgyReport {
  status: "ok" | "missing" | "unsupported";
  version?: string;
  minimum: string;
  /** The guard entry a projected `.agents/hooks.json` runs. */
  hooks: { status: "ok" | "missing"; path: string; detail?: string };
}

export interface DoctorReport {
  kind: DoctorKind;
  cwd: string;
  companionPath: string | null;
  repositoryId: string | null;
  multipleCompanions: Array<{ companionPath: string; repositoryId: string }>;
  policy?: { allowedAgents: string[] };
  policyError?: string;
  capabilities?: string[];
  toolInstallations?: DoctorToolInstallation[];
  requiredPluginDrift?: Array<{ pluginId: string; kind: string; reason: string }>;
  pluginFailures?: PluginVerificationFailure[];
  /** User plugins that are declared but missing or unloadable; absent when none. */
  pluginWarnings?: PluginVerificationFailure[];
  /** Present for a companion that declares audiences or has one selected. */
  audiences?: { declared: string[]; active: string | null };
  /** Set when `MATE_AUDIENCE` names an audience the companion does not declare. */
  audienceError?: string;
  /** Variables the active audience's `mcpManager` servers need but the environment does not set; names only. */
  mcpMissingVariables?: MissingMcpVariable[];
  /**
   * `"legacy"`: `framework.yaml` declares `mcpManager` without `mcp.yaml`; `"both"`: beside one;
   * `"unpinned"`: `mcp.yaml` exists but `engines.mate` admits a Mate that ignores it.
   */
  mcpLegacyLocation?: "legacy" | "both" | "unpinned";
  /** IDs of the capabilities the verified plugins provide. */
  pluginCapabilities?: string[];
  engineRequirement?: { range: string; ok: boolean; detail: string };
  /** Present when the companion's `openspec/config.yaml` has `rules` keys OpenSpec ignores. */
  openspecRuleWarnings?: Array<{ key: string; message: string }>;
  /** Present when the companion `CLAUDE.md` holds text no Working Repository session receives. */
  companionInstructionWarnings?: Array<{ file: string; message: string }>;
  /**
   * Enabled Capabilities' Claude plugin folders, which load only with `mate claude`; absent when
   * none. `problem` names why `mate claude` leaves a folder out: `not-absolute`,
   * `missing-manifest`, `bundled-mate-plugin` (Mate's own plugin, which every managed launch
   * loads already) or `mate-plugin-name` (its manifest uses Mate's plugin name).
   */
  claudePlugins?: ClaudePluginDirectoryReport[];
  /** Present when the companion allows pi: whether the extension asset pi loads is installed. */
  piExtension?: { status: "ok" | "missing"; path: string; detail?: string };
  /** Present when the companion allows Antigravity CLI: the installed `agy` against Mate's floor. */
  agy?: AgyReport;
  /** Capabilities whose contributions failed, so their Claude plugin folders are unknown; absent when none. */
  claudePluginFailures?: ClaudePluginContributionFailure[];
  hub?: { members: DoctorHubMember[] };
  /** Present in a plain folder with its own link and Git checkouts beneath it, shadowed ones included. */
  umbrella?: { children: DoctorUmbrellaChild[] };
  resolutionFailures: Array<{ companionPath: string; message: string }>;
  /** Present inside a Git Checkout of a linked clone, or a worktree Git no longer recognizes. */
  checkout?: DoctorCheckout;
  /** Present while the Friction Switch is on. */
  friction?: DoctorFriction;
  retiredToolWarnings?: Array<{
    tool: string;
    agents: string[];
    files: string[];
    message: string;
  }>;
}
