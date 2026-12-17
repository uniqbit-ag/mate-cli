import { managedRuntimes, type ManagedRuntimeId } from "../../../runtime/agent-runtimes";
import { runtimeAgyGuardEntry } from "../../../runtime/runtime-directory";
import { MIN_AGY_VERSION, probeAgyVersion } from "../../../lib/orchestrator/adapters/agy";
import { versionStatus } from "../../../lib/orchestrator/adapters/version-floor";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { FRAMEWORK_NAME } from "../../../framework";
import { gitEnvironment } from "../../../runtime/companion-git";
import { readFrictionView } from "../../../lib/friction/view/read";
import { selectFriction } from "../../../lib/friction/view/select";
import { readFrictionSwitch } from "../../../runtime/friction-switch";
import {
  checkoutCommonDir,
  checkoutAt,
  readGitLayout,
  sameClone,
} from "../../../runtime/git-layout";
import { repoLocalRegistryPath } from "../../../runtime/repo-local";
import { allChildCheckouts } from "../../../runtime/umbrella-folder";
import { physicalPath } from "../../../runtime/physical-path";
import { otherServingClaudeWrapRoot } from "../../../runtime/serving-claude-wrap";
import { readWrapStateSync } from "../../../runtime/wrap-state";
import { companionClaudeMdHasOwnText } from "../../../runtime/companion-instructions";
import { getActiveDistribution } from "../../../distribution";
import { hasOpenspecCapability } from "../../../lib/orchestrator/capabilities";
import {
  inheritedWrapRuntimes,
  registeredCheckout,
} from "../../../lib/orchestrator/checkout-adoption";
import { checkEngineRequirement } from "../../../lib/orchestrator/engine-guard";
import type { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { pathIsDirectory } from "../../../lib/fs-utils";
import {
  localRootKind,
  resolveRootContext,
  type RootContext,
} from "../../../lib/orchestrator/root-context";
import type { CapabilityConfig, FrameworkConfig, HubMember } from "../../../lib/orchestrator/types";
import { missingMcpVariables } from "../../../lib/mcp-manager/resolve";
import { locateOpenSpec, type OpenSpecLocation } from "../../../lib/openspec-cli";
import {
  getAgyHooksRoot,
  getPiExtensionRoot,
  validateAgyHookAssets,
  validatePiExtensionAssets,
  withoutMateWrapperDirs,
} from "../../../lib/package-paths";
import {
  describeUnknownAudience,
  readAudienceSelection,
  resolveAudience,
} from "../../../tools/setup/dynamic-plugins/audiences";
import {
  inspectDeclaredPlugins,
  type PluginInspection,
} from "../../../tools/setup/dynamic-plugins/verify";
import { hydrateDynamicPlugins } from "../../../tools/setup/dynamic-plugins/hydrate";
import {
  inspectClaudePluginDirectories,
  type ClaudePluginDirectoryInspection,
} from "../../../tools/setup";
import { getRequiredPluginDrift } from "../../../tools/setup/policy";
import { isMateSessionPrepareHookGroup } from "../../../tools/setup/providers/claude-plugin-hooks";
import { resolveCommandOnPath } from "../../../tools/setup/utils";
import {
  detectGlobalTokensaveIntegrations,
  formatGlobalTokensaveWarning,
} from "../../../tools/setup/retired-capabilities";
import type { createStartupProgress } from "../../../lib/components/startup-progress";
import type {
  DoctorKind,
  DoctorToolInstallation,
  DoctorHubMember,
  DoctorFriction,
  DoctorCheckout,
  AgyReport,
  DoctorReport,
} from "./report";

export interface DoctorDeps {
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
