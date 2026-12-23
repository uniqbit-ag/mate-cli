import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { getClaudePluginRoot } from "../../../lib/package-paths";
import { otherServingClaudeWrapRoot } from "../../../runtime/serving-claude-wrap";
import { NOT_WRAPPED, readWrapStateSync, type WrapState } from "../../../runtime/wrap-state";
import { writeAtomicThroughLink } from "../../../runtime/write-atomic";
import { mcpConfigPathFor } from "../../../lib/mcp-manager/source";
import { companionFrameworkConfigPath, resolveSecretPolicy } from "../../../runtime/policy";
import {
  CLAUDE_LOCAL_CONFIG_DOCUMENT,
  CLAUDE_SETTINGS_DOCUMENT,
  claudeProjectKeys,
  renderedDocument,
  type ManagedRegion,
  type RenderedRuntimeDocuments,
} from "../../../runtime/runtime-document-manifest";
import { projectableSecretDenyPatterns } from "../../../runtime/secret-patterns";
import { refreshFromTemplate, stripGuidanceBlock } from "../plugins/guidance";
import {
  instructionBlockKey,
  removeManagedBlocksForPlugin,
  upsertManagedBlock,
} from "../context-services";
import type {
  CapabilityContributionInput,
  ProviderPlugin,
  RuntimeContributions,
  SetupContext,
} from "../plugin";
import { projectionRepoRoot, surfaceRoot } from "../surface-target";
import { mergeDir, pruneEmptyAncestors } from "../utils";
import { isSharedSkillRootActive } from "./agents-skill-root";
import { stripSectionFromFile, type RemoveHeadingSectionOptions } from "./agent-file-sections";
import {
  claudeUserConfigDir,
  definesUserClaudeAttribution,
  isManagedClaudeAttribution,
  MANAGED_CLAUDE_ATTRIBUTION,
} from "./claude-attribution";
import {
  inspectClaudePluginFolders,
  type PublishedClaudePluginFolder,
} from "./claude-plugin-folders";
import { patchSkillTreeMarkdownFiles } from "./skill-tree";
import {
  filterClaudeHookGroups,
  mergeClaudeHookGroups,
  removeManagedHookGroups,
  readClaudeMcpConfig,
  readClaudeSettings,
  toClaudeMcpEntry,
  updateClaudeMcpServer,
  writeClaudeMcpConfig,
  writeClaudeSettings,
  type ClaudeHookGroup,
  type ClaudeSettings,
} from "./claude-format";
import {
  mateAttentionHookGroups,
  mateBannerHookGroups,
  mateGuardHookGroups,
  mateGuidanceHookGroups,
  mateInstructionHookGroups,
  mateRtkWorktreeGitHookGroups,
  mateSessionEndHookGroups,
  mateSessionPrepareHookGroups,
  mateTurnHookGroups,
} from "./claude-plugin-hooks";
import {
  isLegacyGraphifyClaudeHookGroup,
  isLegacyGraphifyWrapperPermission,
  isLegacyRetiredClaudeMcpEntry,
  mcpManagerServerNames,
  legacyGraphifySectionOptions,
  LEGACY_RETIRED_CLAUDE_PERMISSION_ENTRIES,
  removeLegacyGraphifySkill,
} from "../retired-capabilities";
import { relativePathWarnings } from "./relative-path-warnings";
import { getSetupRootTemplates } from "./utils";

async function configureClaudeGuidance(companionPath: string): Promise<void> {
  const rootTemplates = getSetupRootTemplates();
  await refreshFromTemplate(
    path.join(companionPath, "CLAUDE.md"),
    path.join(rootTemplates, "TEMPLATE_CLAUDE.md"),
  );
  const legacyClaudeMdPath = path.join(companionPath, ".claude", "CLAUDE.md");
  await stripGuidanceBlock(legacyClaudeMdPath);
  try {
    const content = await fs.readFile(legacyClaudeMdPath, "utf8");
    if (!content.trim()) await fs.unlink(legacyClaudeMdPath);
  } catch {}
  await pruneEmptyAncestors(path.join(companionPath, ".claude"), companionPath);
  await refreshFromTemplate(
    path.join(companionPath, "AGENTS.md"),
    path.join(rootTemplates, "TEMPLATE_AGENTS.md"),
  );
}

const COMPANION_GITIGNORE_ENTRIES = [
  ".claude/settings.local.json",
  ".claude/settings.local.json.bak",
  ".claude/state/",
];

const LEGACY_MATE_HOOK_FILES = [
  "validate-artifact-path",
  "mate-session-banner",
  "mate-artifact-finish.sh",
];

async function removeLegacyMateHookFiles(companionPath: string): Promise<void> {
  const hooksDir = path.join(companionPath, ".claude", "hooks");
  for (const name of LEGACY_MATE_HOOK_FILES) {
    try {
      await fs.unlink(path.join(hooksDir, name));
    } catch {}
  }
  await pruneEmptyAncestors(hooksDir, companionPath);
}

function getBaseManagedPermissionEntries(companionPath: string): string[] {
  return [
    `Bash(${FRAMEWORK_NAME}:*)`,
    claudeAbsolutePathRule("Read", companionPath, "/**"),
    claudeAbsolutePathRule("Edit", companionPath, "/**"),
  ];
}

/** Claude Code matches a Windows path in its POSIX form: `C:\acme` as `/c/acme`. */
export function claudeRulePath(file: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return file;
  return file
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_match, drive: string) => `/${drive.toLowerCase()}`);
}

/** A `Read`/`Edit` rule for an absolute path: Claude reads a single leading `/` as relative to the project root. */
export function claudeAbsolutePathRule(
  tool: "Read" | "Edit",
  file: string,
  suffix = "",
  platform: NodeJS.Platform = process.platform,
): string {
  return `${tool}(/${claudeRulePath(file, platform)}${suffix})`;
}

/** Ask is checked before the companion `Edit` allow, so an agent edit of the secret policy or the MCP servers prompts. */
function getManagedAskEntries(companionPath: string): string[] {
  const frameworkPath = companionFrameworkConfigPath(companionPath);
  return [frameworkPath, mcpConfigPathFor(frameworkPath)].map((file) =>
    claudeAbsolutePathRule("Edit", file),
  );
}

const LEGACY_MANAGED_PERMISSION_ENTRIES = [
  "Bash($MATE_COMPANION_BIN_PATH/openspec:*)",
  "Bash($MATE_COMPANION_BIN_PATH/graphify:*)",
  "Skill(react-doctor)",
  "Bash(npx react-doctor:*)",
  "Bash(npx react-doctor@latest *)",
  ...LEGACY_RETIRED_CLAUDE_PERMISSION_ENTRIES,
];

function getLegacyCompanionPermissionEntries(companionPath: string): string[] {
  return [`Read(${companionPath}/**)`, `Edit(${companionPath}/**)`, `Glob(${companionPath}/**)`];
}

function getAllManagedPermissionEntries(companionPath: string): Set<string> {
  return new Set([
    ...getBaseManagedPermissionEntries(companionPath),
    ...LEGACY_MANAGED_PERMISSION_ENTRIES,
    ...getLegacyCompanionPermissionEntries(companionPath),
  ]);
}

export const MANAGED_CLAUDE_DENY_ENTRIES: readonly string[] = [
  "EnterPlanMode",
  "DesignSync",
  "SendFeedback",
];

const SECRET_DENY_TOOLS = ["Read", "Edit"] as const;

/**
 * Claude deny rules for the default secret files, at any depth. Claude checks
 * deny before allow, so only patterns that can't match an allow-listed file are
 * rendered; the hook enforces the rest of the pattern set. Claude applies
 * `Edit(...)` rules to every built-in file-editing tool, `Write` included, so
 * no `Write(...)` rule is rendered: Claude never matches one and warns about it.
 */
export function renderSecretDenyEntries(): string[] {
  return projectableSecretDenyPatterns().flatMap((pattern) =>
    SECRET_DENY_TOOLS.map((tool) => `${tool}(**/${pattern})`),
  );
}

function renderManagedClaudeDenyEntries(companionPath: string): string[] {
  return [
    ...MANAGED_CLAUDE_DENY_ENTRIES,
    ...(resolveSecretPolicy(companionPath).guardrails ? renderSecretDenyEntries() : []),
  ];
}

function getLegacyWriteSecretDenyEntries(): string[] {
  return projectableSecretDenyPatterns().map((pattern) => `Write(**/${pattern})`);
}

function getAllManagedDenyEntries(): Set<string> {
  return new Set([
    ...MANAGED_CLAUDE_DENY_ENTRIES,
    ...renderSecretDenyEntries(),
    ...getLegacyWriteSecretDenyEntries(),
  ]);
}
const MANAGED_CLAUDE_FORCED_SETTINGS = { enableArtifact: false } as const;

export function getCompanionClaudeSettingsPath(companionPath: string): string {
  return path.join(companionPath, ".claude", "settings.local.json");
}

export function getCompanionClaudeMcpConfigPath(companionPath: string): string {
  return path.join(companionPath, ".mcp.json");
}

function renderManagedClaudePermissionEntries(
  companionPath: string,
  contributions: CapabilityContributionInput[] = [],
): string[] {
  return [
    ...getBaseManagedPermissionEntries(companionPath),
    ...contributions
      .filter((input) => input.enabled)
      .flatMap((input) => input.contributions.permissionEntries ?? []),
  ];
}

export function renderManagedClaudeMcpServers(
  contributions: CapabilityContributionInput[] = [],
): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const input of contributions) {
    if (!input.enabled) continue;
    for (const descriptor of input.contributions.mcpServers ?? []) {
      servers[descriptor.name] = toClaudeMcpEntry(descriptor);
    }
  }
  return servers;
}

function renderManagedClaudeHookGroups(
  contributions: CapabilityContributionInput[] = [],
): Record<string, ClaudeHookGroup[]> {
  const hooks: Record<string, ClaudeHookGroup[]> = {};
  for (const input of contributions) {
    if (!input.enabled) continue;
    for (const hook of input.contributions.hookGroups ?? []) {
      (hooks[hook.event] ??= []).push(hook.group);
    }
  }
  return hooks;
}

/** Every hook marker a contribution owns: its groups' markers and its ownership-only `hookMarkers`. */
export function declaredHookMarkers(contributions: RuntimeContributions): string[] {
  return [
    ...(contributions.hookGroups ?? []).map((hook) => hook.marker),
    ...(contributions.hookMarkers ?? []),
  ];
}

function renderManagedClaudeSettings(
  existing: ClaudeSettings,
  companionPath: string,
  config: FrameworkConfig,
  contributions: CapabilityContributionInput[] = [],
  userDefinesAttribution: boolean,
): ClaudeSettings {
  const declaredMarkers = contributions.flatMap((input) =>
    declaredHookMarkers(input.contributions),
  );
  const declaredPermissionEntries = contributions.flatMap(
    (input) => input.contributions.permissionEntries ?? [],
  );
  const hooks = filterClaudeHookGroups(
    removeManagedHookGroups(existing, declaredMarkers).hooks ?? {},
    (group) => !isLegacyGraphifyClaudeHookGroup(group),
  );
  for (const input of contributions) {
    if (!input.enabled) continue;
    for (const hook of (input.contributions.hookGroups ?? []).toReversed()) {
      hooks[hook.event] = [hook.group, ...(hooks[hook.event] ?? [])];
    }
  }
  for (const event of Object.keys(hooks)) {
    if (hooks[event].length === 0) delete hooks[event];
  }

  const allManagedPermissionEntries = new Set([
    ...getAllManagedPermissionEntries(companionPath),
    ...declaredPermissionEntries,
  ]);
  const managedAllow = renderManagedClaudePermissionEntries(companionPath, contributions);
  const existingPermissions = existing.permissions ?? {};
  const existingAllow = Array.isArray(existingPermissions.allow) ? existingPermissions.allow : [];
  const nextAllow = [
    ...existingAllow.filter(
      (entry) =>
        !allManagedPermissionEntries.has(entry) && !isLegacyGraphifyWrapperPermission(entry),
    ),
    ...managedAllow,
  ];
  const permissions: { allow?: string[] } & Record<string, unknown> = { ...existingPermissions };
  if (nextAllow.length > 0) {
    permissions.allow = nextAllow;
  } else {
    delete permissions.allow;
  }
  const managedDeny = getAllManagedDenyEntries();
  const existingDeny = Array.isArray(existingPermissions.deny) ? existingPermissions.deny : [];
  permissions.deny = [
    ...existingDeny.filter((entry) => !managedDeny.has(entry)),
    ...renderManagedClaudeDenyEntries(companionPath),
  ];
  const managedAsk = getManagedAskEntries(companionPath);
  const existingAsk = Array.isArray(existingPermissions.ask) ? existingPermissions.ask : [];
  permissions.ask = [...existingAsk.filter((entry) => !managedAsk.includes(entry)), ...managedAsk];

  const mcpServers = { ...existing.mcpServers };
  delete mcpServers.tokensave;

  const settings: ClaudeSettings = {
    ...existing,
    hooks,
    autoMemoryEnabled: false,
    ...MANAGED_CLAUDE_FORCED_SETTINGS,
  };
  if (Object.keys(hooks).length === 0) {
    delete settings.hooks;
  }
  if (Object.keys(permissions).length > 0) {
    settings.permissions = permissions;
  } else {
    delete settings.permissions;
  }
  if (Object.keys(mcpServers).length > 0) {
    settings.mcpServers = mcpServers;
  } else {
    delete settings.mcpServers;
  }
  if (!("attribution" in existing) || isManagedClaudeAttribution(existing.attribution)) {
    if (userDefinesAttribution) delete settings.attribution;
    else settings.attribution = { ...MANAGED_CLAUDE_ATTRIBUTION };
  }

  return settings;
}

const NO_MATE_ENV_IN_SETTINGS_REGION: ManagedRegion = {
  at: ["env"],
  kind: "map",
  entries: {},
  stripPrefix: "MATE_",
};

function claudeSettingsRegions(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
  repoRoot: string,
  pluginFolders: readonly PublishedClaudePluginFolder[],
): ManagedRegion[] {
  const capabilityHooks = renderManagedClaudeHookGroups(inputs);
  const mateHooks: Record<string, unknown[]> = {
    PreToolUse: [...mateGuardHookGroups(), ...mateRtkWorktreeGitHookGroups()],
    SessionStart: [
      ...mateBannerHookGroups(),
      ...mateGuidanceHookGroups(),
      ...mateSessionPrepareHookGroups(),
    ],
    SubagentStart: mateInstructionHookGroups(),
    SessionEnd: mateSessionEndHookGroups(),
    Notification: mateAttentionHookGroups(),
    ...mateTurnHookGroups(),
  };
  const events = [...new Set([...Object.keys(mateHooks), ...Object.keys(capabilityHooks)])];
  const served = servingWrapState(repoRoot);
  return [
    ...events.map((event): ManagedRegion => ({
      at: ["hooks", event],
      kind: "list",
      values: [...(mateHooks[event] ?? []), ...(capabilityHooks[event] ?? [])].filter(
        (group) => !served.carriesClaudeHookGroup(group as ClaudeHookGroup),
      ),
    })),
    NO_MATE_ENV_IN_SETTINGS_REGION,
    {
      at: ["permissions", "allow"],
      kind: "list",
      values: renderManagedClaudePermissionEntries(ctx.companionPath, inputs),
    },
    {
      at: ["permissions", "deny"],
      kind: "list",
      values: renderManagedClaudeDenyEntries(ctx.companionPath),
    },
    {
      at: ["permissions", "ask"],
      kind: "list",
      values: getManagedAskEntries(ctx.companionPath),
    },
    ...claudePluginRegions(pluginFolders),
    ...Object.entries(MANAGED_CLAUDE_FORCED_SETTINGS).map(([key, value]): ManagedRegion => ({
      at: [key],
      kind: "value",
      value,
      yields: true,
    })),
    /**
     * Placed only while no scope sets attribution: a project-scope value would
     * lose to this local one, yielding or not.
     */
    ...(definesUserClaudeAttribution({ repoRoot })
      ? []
      : [
          {
            at: ["attribution"],
            kind: "value",
            value: { ...MANAGED_CLAUDE_ATTRIBUTION },
            yields: true,
          } satisfies ManagedRegion,
        ]),
  ];
}

// Claude Code loads the serving Checkout's settings too, so a hook group runs once only when
// this Checkout's own settings leave it out.
function servingWrapState(repoRoot: string): WrapState {
  const serving = otherServingClaudeWrapRoot(repoRoot);
  return serving ? readWrapStateSync(serving) : NOT_WRAPPED;
}

function claudePluginRegions(published: readonly PublishedClaudePluginFolder[]): ManagedRegion[] {
  return [
    {
      at: ["extraKnownMarketplaces"],
      kind: "map",
      entries: Object.fromEntries(
        published.map(({ path: folder, marketplace }) => [
          marketplace,
          { source: { source: "directory", path: folder } },
        ]),
      ),
    },
    {
      at: ["enabledPlugins"],
      kind: "map",
      entries: Object.fromEntries(
        published.map(({ plugin, marketplace }) => [`${plugin}@${marketplace}`, true]),
      ),
    },
  ];
}

async function readCarriedCompanionMcpServers(
  mcpConfigPath: string,
  inputs: CapabilityContributionInput[],
  config: FrameworkConfig,
): Promise<Record<string, unknown>> {
  const { mcpServers } = (await readClaudeMcpConfig(mcpConfigPath)).config;
  if (typeof mcpServers !== "object" || mcpServers === null || Array.isArray(mcpServers)) {
    return {};
  }
  const declared = new Set(
    inputs.flatMap((input) => (input.contributions.mcpServers ?? []).map(({ name }) => name)),
  );
  const managerNames = mcpManagerServerNames(config);
  return Object.fromEntries(
    Object.entries(mcpServers).filter(
      ([name, entry]) =>
        !declared.has(name) && !isLegacyRetiredClaudeMcpEntry(name, entry, managerNames),
    ),
  );
}

/**
 * The working target's Claude documents, rendered as values. Each is a document
 * the runtime finds by walking up from the current directory, and every path
 * inside one still names the Companion Repository — only where the document is
 * placed differs from the companion target.
 */
export async function renderClaudeWorkingDocuments(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<RenderedRuntimeDocuments> {
  const repoRoot = projectionRepoRoot(ctx);
  const pluginFolders = (
    await inspectClaudePluginFolders(inputs, { bundledPluginRoot: getClaudePluginRoot() })
  ).published;
  const companionMcpConfigPath = getCompanionClaudeMcpConfigPath(ctx.companionPath);
  const companionMcpServers = await readCarriedCompanionMcpServers(
    companionMcpConfigPath,
    inputs,
    ctx.config,
  );
  return {
    documents: [
      ...renderedDocument(
        CLAUDE_SETTINGS_DOCUMENT,
        claudeSettingsRegions(ctx, inputs, repoRoot, pluginFolders),
      ),
      /**
       * Local scope, not `.mcp.json`: Claude Code leaves a project-scoped server
       * inert until a human approves it in a session. `~/.claude.json` keys
       * projects by the directory a session started in, so only a session started
       * at the repository root sees these servers.
       */
      ...renderedDocument(CLAUDE_LOCAL_CONFIG_DOCUMENT, [
        {
          at: ["projects", claudeProjectKeys(repoRoot)[0]!, "mcpServers"],
          kind: "map",
          entries: { ...companionMcpServers, ...renderManagedClaudeMcpServers(inputs) },
        },
      ]),
    ],
    warnings: relativePathWarnings(companionMcpConfigPath, companionMcpServers, ["mcpServers"], {
      document: CLAUDE_LOCAL_CONFIG_DOCUMENT,
      resolvesAgainst: "the session's directory",
    }),
  };
}

export async function syncCompanionClaudeSettings(
  companionPath: string,
  config: FrameworkConfig,
  contributions: CapabilityContributionInput[] = [],
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const settingsPath = getCompanionClaudeSettingsPath(companionPath);
  const existing = await readClaudeSettings(settingsPath);
  const settings = renderManagedClaudeSettings(
    existing,
    companionPath,
    config,
    contributions,
    definesUserClaudeAttribution({ userConfigDir: claudeUserConfigDir(env) }),
  );

  await writeClaudeSettings(settingsPath, settings);

  await syncCompanionClaudeMcpConfig(companionPath, config);
}

export async function reconcileClaudeContributions(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  const root = surfaceRoot(ctx);
  const { config } = ctx;

  if (ctx.scope === "hub") {
    await reconcileClaudeMcpContributions(root, inputs);
    await reconcileClaudeAgentDefinitionContributions(root, inputs);
    return;
  }

  if (ctx.activeProviders.includes("claude")) {
    await syncCompanionClaudeSettings(root, config, inputs);
  }

  await reconcileClaudeMcpContributions(root, inputs);
  await reconcileClaudeAgentDefinitionContributions(root, inputs);

  for (const input of inputs) {
    const guidancePath = path.join(root, "CLAUDE.md");
    const sections = input.enabled ? (input.contributions.guidanceSections ?? []) : [];
    const keepKeys = new Set<string>();
    for (const section of sections) {
      const blockKey = instructionBlockKey(input.pluginId, section.content);
      keepKeys.add(blockKey);
      await upsertManagedBlock(guidancePath, FRAMEWORK_NAME, blockKey, section.content);
    }
    if ((input.contributions.guidanceSections ?? []).length > 0) {
      await removeManagedBlocksForPlugin(guidancePath, FRAMEWORK_NAME, input.pluginId, keepKeys);
    }

    for (const skillTree of input.contributions.skillTrees ?? []) {
      const skillDir = path.join(root, ".claude", "skills", skillTree.name);
      if (input.enabled) {
        await mergeDir(skillTree.sourceDir, skillDir);
      } else {
        await fs.rm(skillDir, { recursive: true, force: true });
        await pruneEmptyAncestors(path.join(root, ".claude", "skills"), root);
      }
    }
  }
}

async function reconcileClaudeMcpContributions(
  root: string,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  for (const input of inputs) {
    for (const descriptor of input.contributions.mcpServers ?? []) {
      await updateClaudeMcpServer(
        getCompanionClaudeMcpConfigPath(root),
        descriptor.name,
        input.enabled ? toClaudeMcpEntry(descriptor) : null,
      );
    }
  }
}

async function reconcileClaudeAgentDefinitionContributions(
  root: string,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  const agentsDir = path.join(root, ".claude", "agents");
  for (const input of inputs) {
    for (const agent of input.contributions.agentDefinitions ?? []) {
      const agentPath = path.join(agentsDir, `${agent.name}.md`);
      if (input.enabled) {
        await fs.mkdir(agentsDir, { recursive: true });
        await fs.writeFile(agentPath, agent.content, "utf8");
      } else {
        await fs.rm(agentPath, { force: true });
        await pruneEmptyAncestors(agentsDir, root);
      }
    }
  }
}

async function syncCompanionClaudeMcpConfig(
  companionPath: string,
  config: FrameworkConfig,
): Promise<void> {
  const declared = mcpManagerServerNames(config);
  const mcpConfigPath = getCompanionClaudeMcpConfigPath(companionPath);
  const { config: existing } = await readClaudeMcpConfig(mcpConfigPath);
  const mcpServers = Object.fromEntries(
    Object.entries(existing.mcpServers ?? {}).filter(
      ([name, entry]) => !isLegacyRetiredClaudeMcpEntry(name, entry, declared),
    ),
  );
  await writeClaudeMcpConfig(mcpConfigPath, {
    ...existing,
    mcpServers,
  });
}

async function removeLegacyGraphifyClaudeArtifacts(companionPath: string): Promise<void> {
  await removeLegacyGraphifySkill(companionPath, ".claude");
  await stripClaudeForeignSections(companionPath, legacyGraphifySectionOptions());
  await stripSectionFromFile(path.join(companionPath, "AGENTS.md"), legacyGraphifySectionOptions());
}

async function removeLegacyProjectSettings(companionPath: string): Promise<void> {
  try {
    await fs.unlink(path.join(companionPath, ".claude", "settings.json"));
  } catch {}
}

async function configureClaude(companionPath: string): Promise<void> {
  await removeLegacyMateHookFiles(companionPath);
  await removeLegacyGraphifyClaudeArtifacts(companionPath);
  await removeLegacyProjectSettings(companionPath);

  const agentsMdSrc = path.join(getSetupRootTemplates(), "TEMPLATE_AGENTS.md");
  const agentsMdDest = path.join(companionPath, "AGENTS.md");
  try {
    await fs.access(agentsMdDest);
  } catch {
    await writeAtomicThroughLink(agentsMdDest, await fs.readFile(agentsMdSrc));
  }

  const claudeMdSrc = path.join(getSetupRootTemplates(), "TEMPLATE_CLAUDE.md");
  const claudeMdDest = path.join(companionPath, "CLAUDE.md");
  try {
    await fs.access(claudeMdDest);
  } catch {
    await writeAtomicThroughLink(claudeMdDest, await fs.readFile(claudeMdSrc));
  }
}

async function teardownClaude(companionPath: string, allowedAgents: string[]): Promise<void> {
  await removeLegacyMateHookFiles(companionPath);
  try {
    await fs.unlink(path.join(companionPath, ".claude", "settings.local.json"));
  } catch {}
  await removeLegacyProjectSettings(companionPath);
  try {
    await fs.unlink(getCompanionClaudeMcpConfigPath(companionPath));
  } catch {}
  try {
    await fs.rm(path.join(companionPath, ".claude", "bin"), { recursive: true, force: true });
  } catch {}
  const claudeMdPath = path.join(companionPath, "CLAUDE.md");
  await stripGuidanceBlock(claudeMdPath);
  try {
    const content = await fs.readFile(claudeMdPath, "utf8");
    if (!content.trim()) await fs.unlink(claudeMdPath);
  } catch {}

  const legacyClaudeMdPath = path.join(companionPath, ".claude", "CLAUDE.md");
  await stripGuidanceBlock(legacyClaudeMdPath);
  try {
    const content = await fs.readFile(legacyClaudeMdPath, "utf8");
    if (!content.trim()) await fs.unlink(legacyClaudeMdPath);
  } catch {}
  await pruneEmptyAncestors(path.join(companionPath, ".claude"), companionPath);

  if (!isSharedSkillRootActive(allowedAgents)) {
    try {
      await fs.unlink(path.join(companionPath, "AGENTS.md"));
    } catch {}
  }
}

async function removeHubAppliedClaudeFiles(ctx: SetupContext): Promise<void> {
  await fs.rm(getCompanionClaudeSettingsPath(ctx.companionPath), { force: true });
  await fs.rm(getCompanionClaudeMcpConfigPath(ctx.companionPath), { force: true });
  await pruneEmptyAncestors(path.join(ctx.companionPath, ".claude"), ctx.companionPath);
}

async function teardownLegacyClaudeBin(companionPath: string): Promise<void> {
  try {
    await fs.rm(path.join(companionPath, ".claude", "bin"), { recursive: true, force: true });
  } catch {}
  await pruneEmptyAncestors(path.join(companionPath, ".claude"), companionPath);
}

export async function patchClaudeSkillTree(
  companionPath: string,
  name: string,
  transform: (content: string) => string,
  options: { excludeFiles?: readonly string[] } = {},
): Promise<void> {
  await patchSkillTreeMarkdownFiles(
    path.join(companionPath, ".claude", "skills", name),
    transform,
    new Set(options.excludeFiles ?? []),
  );
}

/**
 * Strip a foreign heading section from the Claude guidance surfaces: the
 * companion CLAUDE.md, the legacy `.claude/CLAUDE.md`, and — when syncing from
 * a linked repo — the repo-level CLAUDE.md.
 */
export async function stripClaudeForeignSections(
  companionPath: string,
  options: RemoveHeadingSectionOptions & { repoPath?: string },
): Promise<void> {
  await stripSectionFromFile(path.join(companionPath, "CLAUDE.md"), options);
  await stripSectionFromFile(path.join(companionPath, ".claude", "CLAUDE.md"), options);
  await pruneEmptyAncestors(path.join(companionPath, ".claude"), companionPath);
  if (options.repoPath) {
    await stripSectionFromFile(path.join(options.repoPath, "CLAUDE.md"), options);
  }
}

/**
 * Merge hook groups an external tool wrote to `.claude/settings.json` into the
 * Mate-owned `settings.local.json`, then remove the tracked file so it cannot
 * shadow companion config. Malformed or absent files skip the merge but the
 * `settings.json` removal still happens.
 */
export async function mergeClaudeSettingsJsonHooks(companionPath: string): Promise<void> {
  const settingsJsonPath = path.join(companionPath, ".claude", "settings.json");
  const settingsLocalPath = getCompanionClaudeSettingsPath(companionPath);
  try {
    const settingsJson = JSON.parse(await fs.readFile(settingsJsonPath, "utf8")) as ClaudeSettings;
    const settingsLocal = JSON.parse(
      await fs.readFile(settingsLocalPath, "utf8"),
    ) as ClaudeSettings;

    if (settingsJson.hooks && Object.keys(settingsJson.hooks).length > 0) {
      settingsLocal.hooks = mergeClaudeHookGroups(settingsLocal.hooks ?? {}, settingsJson.hooks);
    }

    await writeClaudeSettings(settingsLocalPath, settingsLocal);
  } catch {}
  try {
    await fs.unlink(settingsJsonPath);
  } catch {}
}

/** Remove settings hook groups matching `isForeign`, pruning emptied containers. */
export async function removeClaudeHookGroupsWhere(
  companionPath: string,
  isForeign: (group: ClaudeHookGroup) => boolean,
): Promise<void> {
  const settingsLocalPath = getCompanionClaudeSettingsPath(companionPath);
  let settings: ClaudeSettings;
  try {
    settings = JSON.parse(await fs.readFile(settingsLocalPath, "utf8")) as ClaudeSettings;
  } catch {
    return;
  }

  const existingHooks = settings.hooks ?? {};
  const hooks = filterClaudeHookGroups(existingHooks, (group) => !isForeign(group));
  const changed =
    JSON.stringify(hooks) !== JSON.stringify(existingHooks) ||
    (Object.keys(hooks).length === 0 && Object.prototype.hasOwnProperty.call(settings, "hooks"));
  if (!changed) return;

  if (Object.keys(hooks).length > 0) {
    settings.hooks = hooks;
  } else {
    delete settings.hooks;
  }
  await writeClaudeSettings(settingsLocalPath, settings);
}

export function createClaudePlugin(): ProviderPlugin {
  return {
    id: "claude",
    kind: "provider",
    label: "Claude",
    description: "Install Claude companion files, hooks, and guidance.",
    defaultSelected: true,
    isEnabled: (config) => (config.allowedAgents ?? []).includes("claude"),
    gitignoreEntries: () => COMPANION_GITIGNORE_ENTRIES,
    hosting: {
      mcp: {
        async register(ctx: SetupContext, descriptor) {
          await updateClaudeMcpServer(
            getCompanionClaudeMcpConfigPath(ctx.companionPath),
            descriptor.name,
            toClaudeMcpEntry(descriptor),
          );
        },
        async unregister(ctx: SetupContext, name: string) {
          await updateClaudeMcpServer(
            getCompanionClaudeMcpConfigPath(ctx.companionPath),
            name,
            null,
          );
        },
      },
      instructions: {
        getFilePath: (ctx: SetupContext) => path.join(ctx.companionPath, "CLAUDE.md"),
      },
    },
    async apply(ctx) {
      if (ctx.scope === "hub") {
        await syncCompanionClaudeSettings(ctx.companionPath, ctx.config);
        return;
      }
      await configureClaude(ctx.companionPath);
      await configureClaudeGuidance(ctx.companionPath);
      await teardownLegacyClaudeBin(ctx.companionPath);
      await syncCompanionClaudeSettings(ctx.companionPath, ctx.config);
    },
    async teardown(ctx) {
      if (ctx.scope === "hub") {
        await removeHubAppliedClaudeFiles(ctx);
        return;
      }
      await teardownClaude(ctx.companionPath, ctx.config.allowedAgents ?? []);
    },
  };
}
