import { managedRuntimes, type ManagedRuntimeId } from "../../runtime/agent-runtimes";
import { runtimeAgyGuardEntry } from "../../runtime/runtime-directory";
import { MIN_AGY_VERSION, probeAgyVersion } from "../../lib/orchestrator/adapters/agy";
import { versionStatus } from "../../lib/orchestrator/adapters/version-floor";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { FRAMEWORK_NAME } from "../../framework";
import { gitEnvironment } from "../../runtime/companion-git";
import { readFrictionView } from "../../lib/friction/view/read";
import { selectFriction } from "../../lib/friction/view/select";
import { readFrictionSwitch } from "../../runtime/friction-switch";
import { checkoutCommonDir, checkoutAt, readGitLayout, sameClone } from "../../runtime/git-layout";
import { repoLocalRegistryPath } from "../../runtime/repo-local";
import { allChildCheckouts } from "../../runtime/umbrella-folder";
import { physicalPath } from "../../runtime/physical-path";
import { otherServingClaudeWrapRoot } from "../../runtime/serving-claude-wrap";
import { readWrapStateSync } from "../../runtime/wrap-state";
import { companionClaudeMdHasOwnText } from "../../runtime/companion-instructions";
import { getActiveDistribution } from "../../distribution";
import { hasOpenspecCapability } from "../../lib/orchestrator/capabilities";
import {
  inheritedWrapRuntimes,
  registeredCheckout,
} from "../../lib/orchestrator/checkout-adoption";
import { checkEngineRequirement } from "../../lib/orchestrator/engine-guard";
import type { GlobalConfigStore } from "../../lib/orchestrator/global-config-store";
import { pathIsDirectory } from "../../lib/fs-utils";
import {
  localRootKind,
  resolveRootContext,
  type RootContext,
} from "../../lib/orchestrator/root-context";
import type { CapabilityConfig, FrameworkConfig, HubMember } from "../../lib/orchestrator/types";
import { missingMcpVariables, type MissingMcpVariable } from "../../lib/mcp-manager/resolve";
import { locateOpenSpec, type OpenSpecLocation } from "../../lib/openspec-cli";
import {
  getAgyHooksRoot,
  getPiExtensionRoot,
  MATE_CLAUDE_PLUGIN_NAME,
  validateAgyHookAssets,
  validatePiExtensionAssets,
  withoutMateWrapperDirs,
} from "../../lib/package-paths";
import {
  describeUnknownAudience,
  readAudienceSelection,
  resolveAudience,
} from "../../tools/setup/dynamic-plugins/audiences";
import {
  inspectDeclaredPlugins,
  type PluginInspection,
  type PluginVerificationFailure,
} from "../../tools/setup/dynamic-plugins/verify";
import { hydrateDynamicPlugins } from "../../tools/setup/dynamic-plugins/hydrate";
import {
  inspectClaudePluginDirectories,
  type ClaudePluginDirectoryInspection,
} from "../../tools/setup";
import { getRequiredPluginDrift } from "../../tools/setup/policy";
import {
  CLAUDE_PLUGIN_MANIFEST,
  CLAUDE_PLUGIN_MARKETPLACE,
  type ClaudePluginContributionFailure,
  type ClaudePluginDirectoryProblem,
  type ClaudePluginDirectoryReport,
  type ClaudePluginUnpublishedReason,
} from "../../tools/setup/providers/claude-plugin-folders";
import { isMateSessionPrepareHookGroup } from "../../tools/setup/providers/claude-plugin-hooks";
import { resolveCommandOnPath } from "../../tools/setup/utils";
import {
  detectGlobalTokensaveIntegrations,
  formatGlobalTokensaveWarning,
} from "../../tools/setup/retired-capabilities";
import { writeJsonStdout } from "../write-json-stdout";
import { createStartupProgress } from "../../lib/components/startup-progress";
import {
  facts,
  failure as errorLine,
  heading,
  outputStyle,
  problemMark,
  success,
  table,
  warningMark,
  type Fact,
} from "../output";

interface DoctorDeps {
  globalConfigStore?: GlobalConfigStore;
  /** `false` reports without repairing the repo-local registry, so the evidence stays as found. */
  write?: boolean;
  cwd?: string;
  pathValue?: string;
  /** Returns a member checkout's HEAD commit, or null when unreadable. */
  gitHead?: (memberPath: string) => string | null;
  inspectPlugins?: (companionPath: string) => Promise<PluginInspection>;
  /** Appliance startup: this machine's local plugins neither load nor count. */
  committedPluginsOnly?: boolean;
  /** Loads the companion's declared plugins so their Capabilities contribute. */
  hydratePlugins?: (companionPath: string) => Promise<void>;
  inspectClaudePlugins?: (
    companionPath: string,
    config: FrameworkConfig,
  ) => Promise<ClaudePluginDirectoryInspection>;
  /** Environment `MATE_AUDIENCE` is read from; defaults to the process environment. */
  env?: Record<string, string | undefined>;
  createProgress?: typeof createStartupProgress;
  /** Time the friction window ends at; defaults to now. */
  now?: Date;
}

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
  /** Present for a companion that declares audiences or has one selected. */
  audiences?: { declared: string[]; active: string | null };
  /** Set when `MATE_AUDIENCE` names an audience the companion does not declare. */
  audienceError?: string;
  /** Variables the active audience's `mcpManager` servers need but the environment does not set; names only. */
  mcpMissingVariables?: MissingMcpVariable[];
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

const DOCTOR_FRICTION_DAYS = 7;

function collectFriction(
  companionPath: string,
  env: Record<string, string | undefined>,
  now?: Date,
): DoctorFriction {
  const view = readFrictionView(
    { companion: companionPath },
    { days: DOCTOR_FRICTION_DAYS, homeDir: env.HOME, now },
  );
  const { groups } = selectFriction(view, { state: "open" });
  let top: DoctorFriction["top"] = null;
  for (const group of groups) {
    if (!top || group.events > top.events) {
      top = { fingerprint: group.fingerprint, events: group.events };
    }
  }
  const events = groups.reduce((sum, group) => sum + group.events, 0);
  return { days: DOCTOR_FRICTION_DAYS, events, top };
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

interface ToolCheck {
  name: string;
  command: string;
  source: string;
  /** Locates a tool Mate ships instead of looking it up on PATH. */
  bundled?: () => OpenSpecLocation;
}

/** Doctor's view of the shared root kind: registry/env resolution means cwd is a working repo. */
function doctorKind(root: RootContext): DoctorKind {
  if (root.kind === "core") return "core";
  if (root.kind === "hub") return "hub";
  if (root.origin === "env" || root.origin === "registry") return "working";
  return root.kind;
}

function defaultGitHead(memberPath: string): string | null {
  try {
    return execFileSync("git", ["-C", memberPath, "rev-parse", "HEAD"], {
      stdio: ["ignore", "pipe", "ignore"],
      env: gitEnvironment(),
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function getSelectedToolChecks(config: {
  capabilities?: CapabilityConfig[];
  packageManagers?: string[];
}): ToolCheck[] {
  const selectedCapabilities = new Set(
    (config.capabilities ?? []).map((capability) => capability.name),
  );
  const selectedPackageManagers = new Set(config.packageManagers ?? []);
  const checks: ToolCheck[] = [];

  if (selectedPackageManagers.has("bun")) {
    checks.push({ name: "bun", command: "bun", source: "package manager" });
  }
  if (selectedCapabilities.has("openspec")) {
    checks.push({
      name: "openspec",
      command: "openspec",
      source: "capability",
      bundled: locateOpenSpec,
    });
  }
  if (selectedCapabilities.has("rtk")) {
    checks.push({ name: "rtk", command: "rtk", source: "capability" });
  }

  return checks;
}

function collectToolInstallations(
  config: FrameworkConfig,
  pathValue: string,
): DoctorToolInstallation[] {
  return getSelectedToolChecks(config).map((check) => {
    if (check.bundled) {
      const source = `${check.source}, bundled with ${FRAMEWORK_NAME}`;
      const location = check.bundled();
      if ("missing" in location) {
        return { tool: check.name, source, status: "missing", path: null };
      }
      // An unreadable manifest only loses the version; the CLI itself resolved.
      return {
        tool: check.name,
        source,
        status: "ok",
        path: location.bin,
        ...(location.version ? { version: location.version } : {}),
      };
    }
    // A Mate wrapper on PATH only forwards to the real CLI; it is not the tool.
    const resolved = resolveCommandOnPath(check.command, withoutMateWrapperDirs(pathValue));
    return {
      tool: check.name,
      source: check.source,
      status: resolved ? "ok" : "missing",
      path: resolved ?? null,
    };
  });
}

// Only the engines key matching the running distribution produces a
// diagnostic; foreign distribution keys are ignored entirely.
function collectEngineRequirement(
  config: FrameworkConfig,
): DoctorReport["engineRequirement"] | undefined {
  const range = config.engines?.[FRAMEWORK_NAME];
  if (!range) return undefined;
  const currentVersion = getActiveDistribution().config.version;
  const result = checkEngineRequirement(config, FRAMEWORK_NAME, currentVersion);
  return {
    range,
    ok: result.ok,
    detail: result.ok
      ? `engines.${FRAMEWORK_NAME}: satisfied (requires ${range}, running ${currentVersion})`
      : `engines.${FRAMEWORK_NAME}: ${result.reason}`,
  };
}

async function collectHubMember(
  hubPath: string,
  member: HubMember,
  gitHead: (memberPath: string) => string | null,
): Promise<DoctorHubMember> {
  const memberPath = path.resolve(hubPath, member.path);
  const base = {
    id: member.id,
    source: member.source.kind,
    path: memberPath,
    materializedCommit: member.materializedCommit ?? null,
  };
  if (!(await pathIsDirectory(memberPath))) {
    return { ...base, exists: false, commitStatus: "missing", actualCommit: null };
  }
  if (!member.materializedCommit) {
    return { ...base, exists: true, commitStatus: "ok", actualCommit: null };
  }
  const actualCommit = gitHead(memberPath);
  return {
    ...base,
    exists: true,
    commitStatus:
      actualCommit === null
        ? "unknown"
        : actualCommit === member.materializedCommit
          ? "ok"
          : "drifted",
    actualCommit,
  };
}

async function collectWorkingSections(
  report: DoctorReport,
  root: RootContext,
  pathValue: string,
): Promise<void> {
  if (!root.rootPath || !root.repositoryId || !root.config) {
    report.policyError = "No repository ID was provided for the resolved companion.";
    return;
  }

  report.policy = { allowedAgents: root.config.allowedAgents ?? [] };
  collectConfiguredRootSections(report, root.config, pathValue);
}

export interface AgyReport {
  status: "ok" | "missing" | "unsupported";
  version?: string;
  minimum: string;
  /** The guard entry a projected `.agents/hooks.json` runs. */
  hooks: { status: "ok" | "missing"; path: string; detail?: string };
}

/** Injectable so tests never run a real `agy`. */
export const doctorAgyDeps = {
  probeAgyVersion,
  agyHooksRoot: getAgyHooksRoot,
  agyGuardEntry: () => runtimeAgyGuardEntry(),
};

/** The installed entry, then the runtime-directory link the projected hooks actually run. */
function inspectAgyHooks(): AgyReport["hooks"] {
  const root = doctorAgyDeps.agyHooksRoot();
  try {
    validateAgyHookAssets(root);
  } catch (error) {
    return { status: "missing", path: root, detail: (error as Error).message };
  }
  const entry = doctorAgyDeps.agyGuardEntry();
  if (!existsSync(entry)) {
    return {
      status: "missing",
      path: entry,
      detail: `${entry} does not resolve; run \`mate\` once to refresh ~/.mate/runtime/.`,
    };
  }
  return { status: "ok", path: entry };
}

function inspectAgy(): AgyReport {
  const minimum = MIN_AGY_VERSION.join(".");
  const verdict = versionStatus(doctorAgyDeps.probeAgyVersion(), MIN_AGY_VERSION);
  const hooks = inspectAgyHooks();
  return verdict.status === "missing"
    ? { status: "missing", minimum, hooks }
    : { status: verdict.status, version: verdict.version, minimum, hooks };
}

function inspectPiExtension(): NonNullable<DoctorReport["piExtension"]> {
  const root = getPiExtensionRoot();
  try {
    validatePiExtensionAssets(root);
    return { status: "ok", path: root };
  } catch (error) {
    return { status: "missing", path: root, detail: (error as Error).message };
  }
}

/** Runtime-specific sections, run for each runtime the companion allows, in registry order. */
const RUNTIME_PROBES: Partial<Record<ManagedRuntimeId, (report: DoctorReport) => void>> = {
  pi: (report) => {
    report.piExtension = inspectPiExtension();
  },
  agy: (report) => {
    report.agy = inspectAgy();
  },
};

function collectConfiguredRootSections(
  report: DoctorReport,
  config: FrameworkConfig,
  pathValue: string,
): void {
  const allowed = new Set(config.allowedAgents ?? []);
  for (const runtime of managedRuntimes()) {
    if (allowed.has(runtime)) RUNTIME_PROBES[runtime]?.(report);
  }
  report.capabilities = (config.capabilities ?? []).map((capability) => capability.name);
  report.toolInstallations = collectToolInstallations(config, pathValue);
  report.requiredPluginDrift = getRequiredPluginDrift(config);
  report.engineRequirement = collectEngineRequirement(config);
}

function collectAudiences(
  report: DoctorReport,
  config: FrameworkConfig,
  env: Record<string, string | undefined>,
): void {
  const declared = Object.keys(config.audiences ?? {});
  const requested = readAudienceSelection(env);
  if (declared.length === 0 && requested === null) return;
  const resolution = resolveAudience(config, requested);
  report.audiences = { declared, active: resolution.ok ? resolution.active : null };
  if (!resolution.ok) report.audienceError = describeUnknownAudience(resolution);
}

/** Artifact IDs of OpenSpec's built-in `spec-driven` schema. */
const BUILT_IN_OPENSPEC_ARTIFACTS = ["proposal", "specs", "design", "tasks"];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Built-in IDs plus every `artifacts[].id` from a `schema.yaml` under the companion's `openspec/schemas/`. */
async function knownOpenSpecArtifactIds(companionPath: string): Promise<Set<string>> {
  const schemasDir = path.join(companionPath, "openspec", "schemas");
  let schemaNames: string[] = [];
  try {
    schemaNames = await fs.readdir(schemasDir);
  } catch {
    /* no companion schemas */
  }
  const schemaIds = await Promise.all(
    schemaNames.map(async (name) => {
      try {
        const schema = asRecord(
          parseYaml(await fs.readFile(path.join(schemasDir, name, "schema.yaml"), "utf8")),
        );
        const artifacts: unknown[] = Array.isArray(schema?.artifacts) ? schema.artifacts : [];
        return artifacts.flatMap((artifact) => {
          const id = asRecord(artifact)?.id;
          return typeof id === "string" ? [id] : [];
        });
      } catch {
        return []; // not a readable schema
      }
    }),
  );
  return new Set([...BUILT_IN_OPENSPEC_ARTIFACTS, ...schemaIds.flat()]);
}

/**
 * OpenSpec ignores a `rules` key that names no artifact, warning only on stderr
 * of the command that reads it. Read-only; a missing or unparseable config is silent.
 */
async function collectOpenSpecRuleWarnings(
  companionPath: string,
): Promise<NonNullable<DoctorReport["openspecRuleWarnings"]>> {
  let rules: Record<string, unknown> | undefined;
  try {
    const config = parseYaml(
      await fs.readFile(path.join(companionPath, "openspec", "config.yaml"), "utf8"),
    );
    rules = asRecord(asRecord(config)?.rules);
  } catch {
    return [];
  }
  if (!rules) return [];

  const known = await knownOpenSpecArtifactIds(companionPath);
  return Object.keys(rules)
    .filter((key) => !known.has(key))
    .map((key) => ({
      key,
      message: `rules.${key} matches no OpenSpec artifact and is ignored; put workflow guidance in operations.apply.guidance or operations.archive.guidance`,
    }));
}

function collectCompanionInstructionWarnings(
  companionPath: string,
): NonNullable<DoctorReport["companionInstructionWarnings"]> {
  if (!companionClaudeMdHasOwnText(companionPath)) return [];
  const file = path.join(companionPath, "CLAUDE.md");
  return [
    {
      file,
      message: `${file} holds text besides @AGENTS.md and mate-managed blocks. That text does not reach Working Repository sessions, only sessions started in the companion. Move rules meant for every session into ${path.join(companionPath, "AGENTS.md")}.`,
    },
  ];
}

/** The Checkout's own wraps, or those Adoption would give it (design Decision 8). */
async function wrappedForClaude(
  companionPath: string,
  repository: { id: string; path: string },
): Promise<boolean> {
  return (
    readWrapStateSync(repository.path).runtimes.has("claude") ||
    (await inheritedWrapRuntimes(companionPath, repository)).includes("claude")
  );
}

function carriesPrepareHook(checkoutRoot: string): boolean {
  return readWrapStateSync(checkoutRoot).carriedClaudeHookGroups.some(
    isMateSessionPrepareHookGroup,
  );
}

/**
 * The Checkout section (design Decision 15): how the Checkout holding `cwd`
 * relates to its linked clone, and whether plain `claude` sessions there
 * still reach a session-prepare hook.
 */
async function collectCheckout(
  cwd: string,
  report: DoctorReport,
): Promise<DoctorCheckout | undefined> {
  const found = checkoutAt(cwd);
  if (!found) return undefined;
  const { root } = found;
  const otherServing = otherServingClaudeWrapRoot(root);
  if (found.layout.kind === "linked" && checkoutCommonDir(root) === null) {
    return {
      root,
      role: "not-recognized",
      repositoryId: null,
      registeredCheckout: null,
      servingClaudeWrap: root,
    };
  }
  const { companionPath, repositoryId } = report;
  if (!companionPath || !repositoryId) return undefined;
  const registered = await registeredCheckout(companionPath, repositoryId);
  if (!registered || !(physicalPath(registered) === root || sameClone(registered, root))) {
    return undefined;
  }
  const checkout: DoctorCheckout = {
    root,
    role: physicalPath(registered) === root ? "registered" : "other",
    repositoryId,
    registeredCheckout: registered,
    servingClaudeWrap: otherServing ?? root,
  };
  if (
    otherServing &&
    (await wrappedForClaude(companionPath, { id: repositoryId, path: root })) &&
    !carriesPrepareHook(otherServing) &&
    !carriesPrepareHook(root)
  ) {
    const settings = path.join(otherServing, ".claude", "settings.local.json");
    checkout.servingWrapWarning = `Plain \`claude\` sessions in ${root} start without mate: Claude Code reads its hooks from ${settings}, which carries no ${FRAMEWORK_NAME} session-prepare hook. Run \`${FRAMEWORK_NAME} wrap\` here or in ${otherServing}.`;
  }
  return checkout;
}

/** Files only, like the umbrella resolution itself: a plain folder with its own link and child checkouts. */
function collectUmbrella(cwd: string): DoctorReport["umbrella"] {
  if (readGitLayout(cwd) || !existsSync(repoLocalRegistryPath(cwd))) return undefined;
  const children = allChildCheckouts(cwd);
  if (children.length === 0) return undefined;
  return {
    children: children.map(({ path: childPath, repository, ownLink }) => ({
      path: childPath,
      repository,
      status: ownLink ? "own link (not covered)" : repository ? "covered" : "no forge origin",
    })),
  };
}

export async function collectDoctorReport(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const cwd = path.resolve(deps.cwd ?? process.cwd());
  const pathValue = deps.pathValue ?? process.env.PATH ?? "";
  const gitHead = deps.gitHead ?? defaultGitHead;
  const root = await resolveRootContext(cwd, deps);
  const kind = doctorKind(root);

  const report: DoctorReport = {
    kind,
    cwd,
    companionPath: root.rootPath ?? null,
    repositoryId: root.repositoryId ?? null,
    multipleCompanions:
      root.resolution.ambiguousMatches.length > 1 ? root.resolution.ambiguousMatches : [],
    resolutionFailures: root.resolution.failures,
  };

  const checkout = await collectCheckout(cwd, report);
  if (checkout) report.checkout = checkout;

  if (kind === "working") {
    await collectWorkingSections(report, root, pathValue);
  } else if (kind === "companion" && root.config) {
    collectConfiguredRootSections(report, root.config, pathValue);
  } else if (kind === "hub" && root.rootPath && root.config) {
    report.hub = {
      members: await Promise.all(
        (root.config.hub?.companions ?? []).map((member) =>
          collectHubMember(root.rootPath!, member, gitHead),
        ),
      ),
    };
    report.requiredPluginDrift = getRequiredPluginDrift(root.config);
    report.engineRequirement = collectEngineRequirement(root.config);
  }

  const env = deps.env ?? process.env;
  if (root.rootPath && root.config && kind !== "hub") {
    collectAudiences(report, root.config, env);
  }

  if (
    root.rootPath &&
    (kind === "working" || kind === "companion") &&
    hasOpenspecCapability(root.config?.capabilities)
  ) {
    const warnings = await collectOpenSpecRuleWarnings(root.rootPath);
    if (warnings.length > 0) report.openspecRuleWarnings = warnings;
  }

  if (root.config && (kind === "working" || kind === "companion")) {
    const missing = missingMcpVariables(root.config, readAudienceSelection(env), env);
    if (missing.length > 0) report.mcpMissingVariables = missing;
  }

  if (root.rootPath && (kind === "working" || kind === "companion")) {
    const warnings = collectCompanionInstructionWarnings(root.rootPath);
    if (warnings.length > 0) report.companionInstructionWarnings = warnings;
  }

  if (root.rootPath && root.config && (kind === "working" || kind === "companion")) {
    /** Doctor reports plugin failures below; hydration supplies their contributions. */
    const hydrate =
      deps.hydratePlugins ??
      ((companionPath) =>
        hydrateDynamicPlugins({
          companionPath,
          env,
          warn: () => {},
          includeLocal: !deps.committedPluginsOnly,
        }));
    await hydrate(root.rootPath);
    const inspectClaudePlugins = deps.inspectClaudePlugins ?? inspectClaudePluginDirectories;
    const inspection = await inspectClaudePlugins(root.rootPath, root.config);
    if (inspection.plugins.length > 0) report.claudePlugins = inspection.plugins;
    if (inspection.failures.length > 0) report.claudePluginFailures = inspection.failures;
  }

  if (root.rootPath && root.config) {
    const inspect =
      deps.inspectPlugins ??
      ((companionPath) =>
        inspectDeclaredPlugins(companionPath, { env, includeLocal: !deps.committedPluginsOnly }));
    const inspection = await inspect(root.rootPath);
    report.pluginFailures = inspection.failures;
    report.pluginCapabilities = inspection.capabilities;
  }

  const umbrella = (await localRootKind(cwd)) === "companion" ? undefined : collectUmbrella(cwd);
  if (umbrella) report.umbrella = umbrella;

  if (root.rootPath && readFrictionSwitch(env.HOME)) {
    report.friction = collectFriction(root.rootPath, env, deps.now);
  }

  const globalTokensave = await detectGlobalTokensaveIntegrations({ env });
  const tokensaveWarning = formatGlobalTokensaveWarning(globalTokensave);
  if (tokensaveWarning) {
    report.retiredToolWarnings = [
      {
        tool: "tokensave",
        agents: globalTokensave.map((entry) => entry.agent),
        files: globalTokensave.flatMap((entry) => entry.files),
        message: tokensaveWarning,
      },
    ];
  }

  return report;
}

const indented = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .join("\n");

const inline = (values: string[], empty: string): string => indented(values.join(", ") || empty);

const messages = (warnings: Array<{ message: string }>): string =>
  warnings.map(({ message }) => indented(message)).join("\n");

function printSection(title: string, body: string): void {
  console.log(heading(title));
  console.log(body);
  console.log("");
}

function renderToolInstallations(installations: DoctorToolInstallation[]): string {
  if (installations.length === 0) {
    return indented("No selected capabilities or package managers require command checks.");
  }
  return table(
    ["Tool", "Source", "Status", "Path"],
    installations.map((item) => [
      item.version ? `${item.tool} ${item.version}` : item.tool,
      item.source,
      item.status,
      item.path ?? "",
    ]),
  );
}

function renderHubMembers(members: DoctorHubMember[]): string {
  if (members.length === 0) return indented("No hub members configured.");
  return table(
    ["Member", "Source", "Path", "Exists", "Commit"],
    members.map((member) => [
      member.id,
      member.source,
      member.path,
      member.exists ? "yes" : "no",
      member.commitStatus,
    ]),
  );
}

/** The Status column's text for each reason a folder is left out. */
const CLAUDE_PLUGIN_PROBLEM_STATUS: Record<ClaudePluginDirectoryProblem, string> = {
  "not-absolute": "not an absolute path",
  "bundled-mate-plugin": "mate's bundled plugin, already loaded",
  "missing-manifest": `missing ${CLAUDE_PLUGIN_MANIFEST}`,
  "mate-plugin-name": `uses mate's plugin name ${MATE_CLAUDE_PLUGIN_NAME}`,
};

function claudePluginStatus(plugin: ClaudePluginDirectoryReport): string {
  return plugin.problem ? CLAUDE_PLUGIN_PROBLEM_STATUS[plugin.problem] : "present";
}

/** The Plain Sessions column's text for each reason a loadable folder is not published. */
const CLAUDE_PLUGIN_UNPUBLISHED_STATUS: Record<ClaudePluginUnpublishedReason, string> = {
  "foreign-marketplace": `no: ${CLAUDE_PLUGIN_MARKETPLACE} is not mate's and does not list it`,
  "invalid-marketplace-name": "no: its name cannot form a marketplace name",
  "name-conflict": "no: its marketplace name is already in use",
  "missing-marketplace": `no: ${CLAUDE_PLUGIN_MARKETPLACE} could not be written`,
};

function claudePluginPlainSessions(plugin: ClaudePluginDirectoryReport): string {
  if (plugin.marketplace) return `marketplace ${plugin.marketplace}`;
  if (plugin.unpublishedReason) return CLAUDE_PLUGIN_UNPUBLISHED_STATUS[plugin.unpublishedReason];
  return "no";
}

/** A table for each list present, then a note on where plain sessions load them. */
function renderClaudePlugins(
  plugins: ClaudePluginDirectoryReport[] | undefined,
  failures: ClaudePluginContributionFailure[] | undefined,
): string {
  const tables: string[] = [];
  if (plugins) {
    tables.push(
      table(
        ["Capability", "Plugin Folder", "Status", "Plain Sessions"],
        plugins.map((plugin) => [
          plugin.capability,
          plugin.path,
          claudePluginStatus(plugin),
          claudePluginPlainSessions(plugin),
        ]),
      ),
    );
  }
  if (failures) {
    tables.push(
      table(
        ["Capability", "Error"],
        failures.map((failure) => [failure.capability, failure.reason]),
      ),
    );
  }
  return [
    ...tables.flatMap((rendered) => [rendered, ""]),
    `\`${FRAMEWORK_NAME} claude\` loads every present plugin. Plain \`claude\` sessions load one with a marketplace, and only in a wrapped repository that Claude Code trusts.`,
  ].join("\n");
}

const CHECKOUT_ROLES: Record<DoctorCheckout["role"], (checkout: DoctorCheckout) => string> = {
  registered: ({ repositoryId }) => `the Registered Checkout of ${repositoryId}`,
  other: ({ repositoryId }) => `another Checkout of ${repositoryId}, adopted from its entry`,
  "not-recognized": () => "a linked worktree its clone no longer recognizes",
};

function renderCheckout(checkout: DoctorCheckout): string {
  const lines = [
    facts([
      ["Checkout", checkout.root],
      ["Role", CHECKOUT_ROLES[checkout.role](checkout)],
      ["Registered Checkout", checkout.registeredCheckout ?? "none"],
      ["Serving Claude Wrap", checkout.servingClaudeWrap],
    ]),
  ];
  if (checkout.role === "not-recognized") {
    lines.push(
      "",
      `Its record in the shared Git folder names another folder, so ${FRAMEWORK_NAME} treats it as no Checkout of the clone. Run \`git worktree repair\` in ${checkout.root}.`,
    );
  }
  if (checkout.servingWrapWarning) lines.push("", `Warning: ${checkout.servingWrapWarning}`);
  return lines.join("\n");
}

export interface DoctorFinding {
  level: "problem" | "warning";
  text: string;
}

/** What doctor found, problems first. Exactly the problems make `mate doctor` exit non-zero. */
export function doctorFindings(report: DoctorReport): DoctorFinding[] {
  const problems = [
    ...(report.pluginFailures ?? []).map((entry) => `plugin ${entry.package}: ${entry.reason}`),
    ...(report.claudePluginFailures ?? []).map(
      (entry) => `capability ${entry.capability}: ${entry.reason}`,
    ),
    ...(report.audienceError ? [report.audienceError] : []),
  ];
  return [
    ...problems.map((text): DoctorFinding => ({ level: "problem", text })),
    ...[...setupWarnings(report), ...companionWarnings(report)].map((text): DoctorFinding => ({
      level: "warning",
      text: text.split("\n")[0]!,
    })),
  ];
}

function setupWarnings(report: DoctorReport): string[] {
  const { agy, engineRequirement, piExtension } = report;
  return [
    ...(report.toolInstallations ?? [])
      .filter(({ status }) => status === "missing")
      .map(({ tool }) => `${tool} is missing`),
    ...(piExtension?.status === "missing" ? ["the pi extension is missing"] : []),
    ...(agy?.status === "missing" ? ["Antigravity CLI is missing"] : []),
    ...(agy?.status === "unsupported"
      ? [`Antigravity CLI ${agy.version ?? "of unknown version"} is older than ${agy.minimum}`]
      : []),
    ...(agy?.hooks.status === "missing" ? ["the Antigravity CLI guard hook is missing"] : []),
    ...(report.requiredPluginDrift ?? []).map(
      (entry) => `plugin ${entry.pluginId}: ${entry.reason}`,
    ),
    ...(report.claudePlugins ?? [])
      .filter(({ problem }) => problem)
      .map((plugin) => `Claude plugin of ${plugin.capability}: ${claudePluginStatus(plugin)}`),
    ...(report.mcpMissingVariables ?? []).map(
      ({ server, variable }) => `MCP server ${server} needs the variable ${variable}`,
    ),
    ...(engineRequirement && !engineRequirement.ok ? [engineRequirement.detail] : []),
  ];
}

function companionWarnings(report: DoctorReport): string[] {
  const { checkout, multipleCompanions } = report;
  return [
    ...(report.policyError ? [report.policyError] : []),
    ...report.resolutionFailures.map((entry) => `${entry.companionPath}: ${entry.message}`),
    ...(multipleCompanions.length > 1
      ? [`this repository is linked from ${multipleCompanions.length} companions`]
      : []),
    ...(report.hub?.members ?? [])
      .filter(
        ({ exists, commitStatus }) => !exists || ["missing", "drifted"].includes(commitStatus),
      )
      .map(
        ({ id, exists, commitStatus }) =>
          `hub member ${id} is ${exists ? commitStatus : "missing"}`,
      ),
    ...(checkout?.role === "not-recognized"
      ? [`${checkout.root} is no Checkout of its clone. Run \`git worktree repair\` there.`]
      : []),
    ...(checkout?.servingWrapWarning ? [checkout.servingWrapWarning] : []),
    ...[
      ...(report.openspecRuleWarnings ?? []),
      ...(report.companionInstructionWarnings ?? []),
      ...(report.retiredToolWarnings ?? []),
    ].map(({ message }) => message),
  ];
}

const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

function printVerdict(findings: DoctorFinding[]): void {
  if (findings.length === 0) {
    console.log(success("No problems found"));
    return;
  }
  const style = outputStyle(process.stdout);
  const problems = findings.filter(({ level }) => level === "problem").length;
  const warnings = findings.length - problems;
  console.log(
    [
      ...(problems > 0 ? [counted(problems, "problem")] : []),
      ...(warnings > 0 ? [warningMark(style, counted(warnings, "warning"))] : []),
    ].join(", "),
  );
  for (const { level, text } of findings) {
    console.log(
      level === "problem" ? `  ${problemMark(style)} ${text}` : `  ${warningMark(style)}  ${text}`,
    );
  }
}

function renderHumanReport(report: DoctorReport): void {
  printVerdict(doctorFindings(report));
  console.log("");
  printSection(
    "Context",
    facts([
      ["State", report.kind],
      ["Current Working Directory", report.cwd],
      ["Companion Path", report.companionPath ?? "none"],
      ["Repository ID", report.repositoryId ?? "none"],
    ]),
  );

  if (report.multipleCompanions.length > 1) {
    printSection(
      "Multiple Companions",
      [
        "This working repo is linked from multiple companions. The Companion Path above",
        "was picked arbitrarily (first registered); commands that don't prompt for a",
        "choice will use it too. Set MATE_ARTIFACT_PATH (and MATE_REPO_ID) to pin one.",
        "",
        table(
          ["Companion Path", "Repository ID"],
          report.multipleCompanions.map((match) => [match.companionPath, match.repositoryId]),
        ),
      ].join("\n"),
    );
  }

  if (report.policy) {
    printSection(
      "Allowed Agents",
      inline(report.policy.allowedAgents, "No allowed agents configured."),
    );
  }
  if (report.policyError) printSection("Policy", indented(report.policyError));
  if (report.capabilities)
    printSection("Capabilities", inline(report.capabilities, "No capabilities configured."));
  if (report.toolInstallations) {
    printSection("Tool Installations", renderToolInstallations(report.toolInstallations));
  }
  if (report.piExtension) {
    printSection(
      "pi Extension",
      facts([
        ["Status", report.piExtension.status],
        ["Path", report.piExtension.path],
        ...(report.piExtension.detail ? [["Detail", report.piExtension.detail] as Fact] : []),
      ]),
    );
  }
  if (report.agy) {
    printSection(
      "Antigravity CLI",
      facts([
        ["Status", report.agy.status],
        ["Version", report.agy.version ?? "-"],
        ["Minimum", report.agy.minimum],
        ["Guard hook", `${report.agy.hooks.status} (${report.agy.hooks.path})`],
        ...(report.agy.hooks.detail ? [["Detail", report.agy.hooks.detail] as Fact] : []),
      ]),
    );
  }
  if (report.audiences) {
    printSection(
      "Audiences",
      facts([
        ["Declared", report.audiences.declared.join(", ") || "none"],
        ["Active", report.audiences.active ?? "none"],
      ]),
    );
  }
  if (report.mcpMissingVariables) {
    printSection(
      "MCP Server Variables",
      table(
        ["Server", "Missing variable"],
        report.mcpMissingVariables.map((entry) => [entry.server, entry.variable]),
      ),
    );
  }
  if (report.hub) printSection("Hub Members", renderHubMembers(report.hub.members));
  // Companions with no drift produce no section at all: required plugins are
  // silent when healthy.
  if (report.requiredPluginDrift && report.requiredPluginDrift.length > 0) {
    printSection(
      "Required Plugin Drift",
      table(
        ["Plugin", "Kind", "Issue"],
        report.requiredPluginDrift.map((entry) => [entry.pluginId, entry.kind, entry.reason]),
      ),
    );
  }
  if (report.pluginFailures && report.pluginFailures.length > 0) {
    printSection(
      "Declared Plugins",
      table(
        ["Plugin", "Issue"],
        report.pluginFailures.map((failure) => [failure.package, failure.reason]),
      ),
    );
  }
  if (report.engineRequirement) {
    printSection("Version Requirement", indented(report.engineRequirement.detail));
  }
  if (report.claudePlugins || report.claudePluginFailures) {
    printSection(
      "Claude Plugins",
      renderClaudePlugins(report.claudePlugins, report.claudePluginFailures),
    );
  }
  if (report.openspecRuleWarnings) {
    printSection("OpenSpec Config", messages(report.openspecRuleWarnings));
  }
  if (report.companionInstructionWarnings) {
    printSection("Companion Instructions", messages(report.companionInstructionWarnings));
  }

  if (report.umbrella) {
    printSection(
      "Umbrella",
      table(
        ["Checkout", "Repository", "Status"],
        report.umbrella.children.map((child) => [
          child.path,
          child.repository ?? "-",
          child.status,
        ]),
      ),
    );
  }

  if (report.checkout) printSection("Checkout", renderCheckout(report.checkout));

  if (report.friction) {
    const { days, events, top } = report.friction;
    const rows: Fact[] = [
      [`Events, last ${days} days`, String(events)],
      ["Most frequent", top ? `${top.fingerprint} (${top.events})` : "none"],
    ];
    if (top) rows.push(["Next action", `${FRAMEWORK_NAME} triage`]);
    printSection("Friction", facts(rows));
  }

  if (report.retiredToolWarnings && report.retiredToolWarnings.length > 0) {
    printSection("Retired Capabilities", messages(report.retiredToolWarnings));
  }

  printSection(
    "Resolution Failures",
    report.resolutionFailures.length > 0
      ? table(
          ["Companion Path", "Error"],
          report.resolutionFailures.map((failure) => [failure.companionPath, failure.message]),
        )
      : indented("No companion resolution failures encountered."),
  );
}

/**
 * @command mate doctor
 * @description Reports the current directory's root kind — `working` (linked
 * working repository), `companion`, `hub`, or `core` (not linked) — with
 * kind-specific diagnostics: policy and capabilities for working repos,
 * capabilities and tool checks for companions, member health for hubs.
 * Declared plugins of the effective set (base plus the `MATE_AUDIENCE`
 * audience) are verified strictly (installed, loadable); any failure is named
 * on stderr and exits non-zero, as is an undeclared `MATE_AUDIENCE` or a
 * Capability whose runtime contributions fail to load.
 * `--json` emits the same report as one JSON document. `--frozen-plugins`
 * ignores local plugins, for appliance startup verification.
 */
/** One step: the checks run concurrently, so finer steps would finish in arbitrary order. */
async function collectWithProgress(deps: DoctorDeps): Promise<DoctorReport> {
  const progress = (deps.createProgress ?? createStartupProgress)("Checking setup");
  try {
    return await progress.step("checks", "Running checks", () => collectDoctorReport(deps));
  } finally {
    progress.stop();
  }
}

export async function runDoctorCommand(argv: string[] = [], deps: DoctorDeps = {}): Promise<void> {
  const json = argv.includes("--json");
  const checkDeps = { ...deps, committedPluginsOnly: argv.includes("--frozen-plugins") };
  const report = json ? await collectDoctorReport(checkDeps) : await collectWithProgress(checkDeps);
  if (json) await writeJsonStdout(report);
  else renderHumanReport(report);

  const failures = report.pluginFailures ?? [];
  for (const entry of failures) {
    process.stderr.write(
      `${errorLine(`${FRAMEWORK_NAME}: plugin ${entry.package}: ${entry.reason}`)}\n`,
    );
  }
  for (const entry of report.claudePluginFailures ?? []) {
    process.stderr.write(
      `${errorLine(`${FRAMEWORK_NAME}: capability ${entry.capability}: ${entry.reason}`)}\n`,
    );
    process.exitCode = 1;
  }
  if (report.audienceError) {
    process.stderr.write(`${errorLine(`${FRAMEWORK_NAME}: ${report.audienceError}`)}\n`);
    process.exitCode = 1;
  }
  if (failures.length > 0) process.exitCode = 1;
}
