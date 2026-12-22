import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import { isLegacyMateOpenCodePluginReference } from "../../../lib/opencode-plugin-package";
import { resolveSecretPolicy } from "../../../runtime/policy";
import { runtimeOpenCodePluginRoot } from "../../../runtime/runtime-directory";
import {
  OPENCODE_CONFIG_DOCUMENT,
  OPENCODE_MCP_SERVERS_AT,
  renderedDocument,
  type ManagedRegion,
  type RenderedRuntimeDocument,
  type RenderedRuntimeDocuments,
} from "../../../runtime/runtime-document-manifest";
import { projectableSecretDenyPatterns } from "../../../runtime/secret-patterns";
import { refreshFromTemplate } from "../plugins/guidance";
import { stripSectionFromFile, type RemoveHeadingSectionOptions } from "./agent-file-sections";
import { teardownAgentsMdGuidance } from "./agents-md-guidance";
import { isSharedSkillRootActive, reconcileSharedSkillTree } from "./agents-skill-root";
import {
  instructionBlockKey,
  removeManagedBlocksForPlugin,
  upsertManagedBlock,
} from "../context-services";
import type { CapabilityContributionInput, ProviderPlugin, SetupContext } from "../plugin";
import { surfaceRoot } from "../surface-target";
import { resolvePreinstalledPluginReference } from "../../../lib/preinstalled-plugins";
import { pruneEmptyAncestors } from "../utils";
import {
  getOpenCodePluginReferences,
  normalizeOpenCodeConfig,
  readOpenCodeConfig,
  setOpenCodePluginReferences,
  toOpenCodeMcpEntry,
  updateOpenCodeMcpServer,
  writeOpenCodeConfig,
  type OpenCodeConfig,
} from "./opencode-format";
import { isRecord } from "../../../runtime/is-record";
import { relativePathWarnings } from "./relative-path-warnings";
import { getSetupProvidersRoot, getSetupRootTemplates } from "./utils";
import {
  isLegacyGraphifyPluginReference,
  isLegacyRetiredOpenCodeMcpEntry,
  mcpManagerServerNames,
  legacyGraphifySectionOptions,
  LEGACY_GRAPHIFY_OPENCODE_PLUGIN_FILE,
  removeLegacyGraphifySkill,
} from "../retired-capabilities";
import { errnoCode } from "../../../runtime/errno";

const COMPANION_GITIGNORE_ENTRIES = [".opencode/service.json"];

const LEGACY_PLUGIN_FILES = [
  "add-dir.ts",
  "companion.ts",
  "small-model.ts",
  "companion-policy.ts",
  "mate-small-model.ts",
  "mate-add-dir.ts",
  "mate-companion.ts",
  "mate-companion-policy.ts",
  "mate-companion-hooks.ts",
  "mate-companion-tui.tsx",
  "mate-session-banner.ts",
  "mate-session-banner.tsx",
  LEGACY_GRAPHIFY_OPENCODE_PLUGIN_FILE,
];
const LEGACY_PLUGIN_CONFIG_ENTRY_PATTERN = /(?:^|\/)plugins\/mate-[^/]+\.(?:ts|tsx)$/;
const LEGACY_RUNTIME_FILES = [".mate-guidance.json", ".mate-runtime.json"];
const LEGACY_TUI_DEPENDENCIES = {
  "@opentui/core": "^0.3.4",
  "@opentui/keymap": "^0.3.4",
  "@opentui/solid": "^0.3.4",
};

function mergeConfigDefaults(
  target: Record<string, unknown>,
  defaults: Record<string, unknown>,
): void {
  for (const [key, defaultValue] of Object.entries(defaults)) {
    const existingValue = target[key];

    if (Array.isArray(defaultValue)) {
      if (existingValue === undefined) {
        target[key] = [...defaultValue];
        continue;
      }

      if (Array.isArray(existingValue)) {
        for (const item of defaultValue) {
          if (!existingValue.includes(item)) {
            existingValue.push(item);
          }
        }
      }
      continue;
    }

    if (isRecord(defaultValue)) {
      if (existingValue === undefined) {
        target[key] = structuredClone(defaultValue);
        continue;
      }

      if (isRecord(existingValue)) {
        mergeConfigDefaults(existingValue, defaultValue);
      }
      continue;
    }

    if (existingValue === undefined) {
      target[key] = defaultValue;
    }
  }
}

function isLegacyMatePluginConfigEntry(entry: unknown): boolean {
  return typeof entry === "string" && LEGACY_PLUGIN_CONFIG_ENTRY_PATTERN.test(entry);
}

function isLegacyMatePluginEntry(entry: unknown): boolean {
  return isLegacyMateOpenCodePluginReference(entry) || isLegacyMatePluginConfigEntry(entry);
}

function stripMatePluginReference(config: OpenCodeConfig): void {
  if (!Array.isArray(config.plugin) && !Array.isArray(config.plugins)) return;

  const preserved = getOpenCodePluginReferences(config).filter(
    (entry) => !isLegacyMatePluginEntry(entry) && !isLegacyGraphifyPluginReference(entry),
  );
  setOpenCodePluginReferences(config, preserved);
}

function deleteLegacyRetiredMcpEntries(
  servers: Record<string, unknown>,
  declared: ReadonlySet<string>,
): boolean {
  let removed = false;
  for (const [name, entry] of Object.entries(servers)) {
    if (!isLegacyRetiredOpenCodeMcpEntry(name, entry, declared)) continue;
    delete servers[name];
    removed = true;
  }
  return removed;
}

function stripLegacyRetiredMcpEntries(config: OpenCodeConfig, declared: ReadonlySet<string>): void {
  if (!isRecord(config.mcp)) return;
  const mcp = config.mcp as Record<string, unknown>;
  deleteLegacyRetiredMcpEntries(mcp, declared);
  if (
    isRecord(mcp.servers) &&
    deleteLegacyRetiredMcpEntries(mcp.servers, declared) &&
    Object.keys(mcp.servers).length === 0
  ) {
    delete mcp.servers;
  }
  if (Object.keys(mcp).length === 0) delete config.mcp;
}

async function syncOpenCodeConfigFile(
  srcPath: string,
  destPath: string,
  declared: ReadonlySet<string>,
): Promise<void> {
  const defaults = normalizeOpenCodeConfig(
    JSON.parse(await fs.readFile(srcPath, "utf8")) as Record<string, unknown>,
  );

  let existing: Record<string, unknown> = {};
  try {
    existing = normalizeOpenCodeConfig(
      JSON.parse(await fs.readFile(destPath, "utf8")) as Record<string, unknown>,
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT") {
      return;
    }
  }

  mergeConfigDefaults(existing, defaults);
  stripMatePluginReference(existing);
  stripLegacyRetiredMcpEntries(existing, declared);
  await writeOpenCodeConfig(destPath, existing);
}

async function removeMatePluginFromLegacyTuiConfig(configDir: string): Promise<void> {
  const configPath = path.join(configDir, "tui.json");
  let config: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await fs.readFile(configPath, "utf8")) as unknown;
    if (!isRecord(parsed)) return;
    config = parsed;
  } catch {
    return;
  }

  for (const key of ["plugin", "plugins"]) {
    if (!Array.isArray(config[key])) continue;
    const kept = (config[key] as unknown[]).filter((entry) => !isLegacyMatePluginEntry(entry));
    if (kept.length > 0) config[key] = kept;
    else delete config[key];
  }
  if (config.$schema === "https://opencode.ai/tui.json") delete config.$schema;

  if (Object.keys(config).length === 0) {
    await fs.unlink(configPath).catch(() => {});
    return;
  }
  await writeOpenCodeConfig(configPath, config);
}

function normalizeForComparison(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeForComparison);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalizeForComparison(entry)]),
    );
  }
  return value;
}

async function teardownOpenCodeConfigFile(srcPath: string, destPath: string): Promise<void> {
  let existing: Record<string, unknown>;
  try {
    existing = JSON.parse(await fs.readFile(destPath, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }

  stripMatePluginReference(existing);

  let matchesTemplateDefaults = false;
  try {
    const defaults = JSON.parse(await fs.readFile(srcPath, "utf8")) as Record<string, unknown>;
    matchesTemplateDefaults =
      JSON.stringify(normalizeForComparison(existing)) ===
      JSON.stringify(normalizeForComparison(defaults));
  } catch {}

  if (matchesTemplateDefaults || Object.keys(existing).length === 0) {
    await fs.unlink(destPath).catch(() => {});
    return;
  }

  await writeOpenCodeConfig(destPath, existing);
}

async function removeLegacyTuiDependencies(dest: string): Promise<void> {
  const packagePath = path.join(dest, "package.json");
  let existing: Record<string, unknown>;
  try {
    existing = JSON.parse(await fs.readFile(packagePath, "utf8")) as Record<string, unknown>;
  } catch {
    return;
  }

  const dependencies = isRecord(existing.dependencies) ? existing.dependencies : undefined;
  if (!dependencies) return;

  let changed = false;
  for (const [name, version] of Object.entries(LEGACY_TUI_DEPENDENCIES)) {
    if (dependencies[name] !== version && dependencies[name] !== version.slice(1)) continue;
    delete dependencies[name];
    changed = true;
  }
  if (!changed) return;

  if (Object.keys(dependencies).length === 0) {
    delete existing.dependencies;
  }
  if (Object.keys(existing).length === 0) {
    await fs.unlink(packagePath).catch(() => {});
    return;
  }
  await fs.writeFile(packagePath, JSON.stringify(existing, null, 2) + "\n", "utf8");
}

async function removeLegacyRuntimeFiles(dest: string): Promise<void> {
  for (const file of LEGACY_RUNTIME_FILES) {
    try {
      await fs.unlink(path.join(dest, file));
    } catch {}
  }
  for (const file of LEGACY_PLUGIN_FILES) {
    try {
      await fs.unlink(path.join(dest, "plugins", file));
    } catch {}
  }
}

async function removeLegacyGraphifyOpenCodeArtifacts(companionPath: string): Promise<void> {
  await removeLegacyGraphifySkill(companionPath, ".opencode");
  await pruneEmptyAncestors(path.join(companionPath, ".opencode", "plugins"), companionPath);
  await stripOpenCodeForeignSections(companionPath, legacyGraphifySectionOptions());
}

async function syncOpenCodeRuntimeFiles(
  src: string,
  companionPath: string,
  declared: ReadonlySet<string>,
): Promise<void> {
  const dest = path.join(companionPath, ".opencode");
  await fs.mkdir(dest, { recursive: true });

  await syncOpenCodeConfigFile(
    path.join(src, "opencode.json"),
    path.join(dest, "opencode.json"),
    declared,
  );
  await removeMatePluginFromLegacyTuiConfig(dest);
  await removeLegacyRuntimeFiles(dest);
  await removeLegacyGraphifyOpenCodeArtifacts(companionPath);
  await removeLegacyTuiDependencies(dest);
}

async function configureOpenCodeGuidance(companionPath: string): Promise<void> {
  await refreshFromTemplate(
    path.join(companionPath, "AGENTS.md"),
    path.join(getSetupRootTemplates(), "TEMPLATE_AGENTS.md"),
  );
}

async function teardownOpenCode(companionPath: string, activeProviders: string[]): Promise<void> {
  const src = path.join(getSetupProvidersRoot(), "opencode");
  const dest = path.join(companionPath, ".opencode");

  await teardownOpenCodeConfigFile(
    path.join(src, "opencode.json"),
    path.join(dest, "opencode.json"),
  );
  await removeMatePluginFromLegacyTuiConfig(dest);
  await removeLegacyRuntimeFiles(dest);
  await removeLegacyTuiDependencies(dest);
  await pruneEmptyAncestors(path.join(dest, "plugins"), companionPath);
  await pruneEmptyAncestors(path.join(dest, "skills"), companionPath);
  await pruneEmptyAncestors(dest, companionPath);
  await teardownAgentsMdGuidance(companionPath, activeProviders);
}

export function getCompanionOpenCodeConfigPath(companionPath: string): string {
  return path.join(companionPath, ".opencode", "opencode.json");
}

function otherThanOpenCode(providers: string[]): string[] {
  return providers.filter((id) => id !== "opencode");
}

/**
 * Strip a foreign heading section from the OpenCode guidance surfaces: the
 * shared root AGENTS.md, the per-provider `.opencode/AGENTS.md`, and — when
 * syncing from a linked repo — the repo-level AGENTS.md. With
 * `guardSharedFile`, the shared root file is left alone while another active
 * runtime (Claude) still uses it.
 */
export async function stripOpenCodeForeignSections(
  companionPath: string,
  options: RemoveHeadingSectionOptions & {
    repoPath?: string;
    guardSharedFile?: { activeProviders: string[] };
  },
): Promise<void> {
  const active = options.guardSharedFile?.activeProviders ?? [];
  const sharedWithActive =
    active.includes("claude") || isSharedSkillRootActive(otherThanOpenCode(active));
  if (!sharedWithActive) {
    await stripSectionFromFile(path.join(companionPath, "AGENTS.md"), options);
  }
  await stripSectionFromFile(path.join(companionPath, ".opencode", "AGENTS.md"), options);
  if (options.repoPath) {
    await stripSectionFromFile(path.join(options.repoPath, "AGENTS.md"), options);
  }
}

/**
 * Remove plugin entries matching `isForeign` from `opencode.json`. A config
 * left empty is deleted; malformed configs are left untouched.
 */
export async function removeOpenCodeForeignPluginReferences(
  companionPath: string,
  isForeign: (entry: unknown) => boolean,
): Promise<void> {
  const configPath = getCompanionOpenCodeConfigPath(companionPath);
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (Array.isArray(parsed.plugin) || Array.isArray(parsed.plugins)) {
      setOpenCodePluginReferences(
        parsed,
        getOpenCodePluginReferences(parsed).filter((entry) => !isForeign(entry)),
      );
    }
    if (Object.keys(parsed).length === 0) {
      await fs.unlink(configPath);
    } else {
      await writeOpenCodeConfig(configPath, parsed);
    }
  } catch {}
}

const OPENCODE_CONTRIBUTION_CONFIG_FILES = ["opencode.json"];

export async function reconcileOpenCodeContributions(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  const root = surfaceRoot(ctx);

  if (ctx.scope === "hub") {
    await reconcileOpenCodeMcpContributions(root, inputs);
    await reconcileOpenCodeAgentDefinitionContributions(root, inputs);
    return;
  }

  await reconcileOpenCodeMcpContributions(root, inputs);
  await reconcileOpenCodeAgentDefinitionContributions(root, inputs);

  for (const input of inputs) {
    for (const pluginReference of input.contributions.pluginReferences ?? []) {
      const preinstalled = pluginReference.preinstalled;
      const installedPath =
        input.enabled && preinstalled
          ? await resolvePreinstalledPluginReference(
              ctx.companionPath,
              preinstalled.packageName,
              preinstalled.version,
            )
          : null;
      const reference = installedPath ?? pluginReference.reference;
      const configFiles = pluginReference.configFiles ?? OPENCODE_CONTRIBUTION_CONFIG_FILES;
      for (const name of configFiles) {
        const configPath = path.join(root, ".opencode", name);
        const { present, config } = await readOpenCodeConfig(configPath);
        if (!input.enabled && !present) continue;
        const preserved = getOpenCodePluginReferences(config).filter(
          (entry) => !pluginReference.isManagedReference(entry),
        );
        setOpenCodePluginReferences(config, input.enabled ? [...preserved, reference] : preserved);
        await writeOpenCodeConfig(configPath, config);
      }
    }

    const guidancePath = path.join(root, "AGENTS.md");
    const servesSharedReaders =
      (input.capabilityEnabled ?? input.enabled) && isSharedSkillRootActive(ctx.activeProviders);
    const sections = servesSharedReaders ? (input.contributions.guidanceSections ?? []) : [];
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
      await reconcileSharedSkillTree(root, skillTree, {
        enabled: servesSharedReaders,
        capabilityEnabled: input.capabilityEnabled ?? false,
        activeProviders: ctx.activeProviders,
      });
    }
  }
}

async function reconcileOpenCodeMcpContributions(
  root: string,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  for (const input of inputs) {
    for (const descriptor of input.contributions.mcpServers ?? []) {
      await updateOpenCodeMcpServer(
        getCompanionOpenCodeConfigPath(root),
        descriptor.name,
        input.enabled ? toOpenCodeMcpEntry(descriptor) : null,
      );
    }
  }
}

function renderManagedOpenCodeMcpServers(
  contributions: CapabilityContributionInput[] = [],
): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const input of contributions) {
    if (!input.enabled) continue;
    for (const descriptor of input.contributions.mcpServers ?? []) {
      servers[descriptor.name] = toOpenCodeMcpEntry(descriptor);
    }
  }
  return servers;
}

export function renderCompanionExternalDirectoryPermissions(
  companionPath: string,
): Array<{ action: string; resource: string; effect: string }> {
  return [
    { action: "external_directory", resource: companionPath, effect: "allow" },
    { action: "external_directory", resource: `${companionPath}/**`, effect: "allow" },
  ];
}

/**
 * V2 deny rules for the default secret files: `read`, and `edit`, which covers
 * write and patch. Only patterns that can't match an allow-listed file are
 * rendered, as for Claude; the middleware enforces the rest of the set.
 */
export function renderSecretDenyPermissions(
  companionPath: string,
): Array<{ action: string; resource: string; effect: string }> {
  if (!resolveSecretPolicy(companionPath).guardrails) return [];
  return projectableSecretDenyPatterns().flatMap((pattern) =>
    ["read", "edit"].map((action) => ({ action, resource: `**/${pattern}`, effect: "deny" })),
  );
}

/**
 * The working target's OpenCode document, rendered as a value, with the
 * companion's `.opencode/opencode.json` folded in.
 *
 * The Mate plugin root is what makes an Unmanaged OpenCode session load the
 * companion guidance at all: OpenCode has no config channel for a generated
 * system prompt, so the plugin is the only injection point.
 */
export async function renderOpenCodeWorkingDocuments(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<RenderedRuntimeDocuments> {
  const documents = renderedDocument(OPENCODE_CONFIG_DOCUMENT, [
    {
      at: ["plugins"],
      kind: "list",
      values: [runtimeOpenCodePluginRoot()],
    },
    {
      at: [...OPENCODE_MCP_SERVERS_AT],
      kind: "map",
      entries: renderManagedOpenCodeMcpServers(inputs),
    },
    {
      at: ["permissions"],
      kind: "list",
      values: [
        ...renderCompanionExternalDirectoryPermissions(ctx.companionPath),
        ...renderSecretDenyPermissions(ctx.companionPath),
      ],
    },
    {
      at: ["skills"],
      kind: "list",
      values: [path.join(ctx.companionPath, ".agents", "skills")],
    },
    { at: ["references"], kind: "map", entries: { mate: ctx.companionPath } },
  ]);
  if (ctx.target !== "working") return { documents, warnings: [] };
  return mergeCompanionOpenCodeConfig(
    ctx.companionPath,
    documents,
    mcpManagerServerNames(ctx.config),
  );
}

const MATE_OPENCODE_KEYS = new Set(["plugins", "permissions", "skills", "mcp", "references"]);

function upsertRegion(
  regions: ManagedRegion[],
  at: string[],
  merge: (found: ManagedRegion | undefined) => ManagedRegion,
): void {
  const key = JSON.stringify(at);
  const index = regions.findIndex((region) => JSON.stringify(region.at) === key);
  if (index === -1) regions.push(merge(undefined));
  else regions[index] = merge(regions[index]);
}

function mergeListRegion(regions: ManagedRegion[], at: string[], extra: unknown[]): void {
  upsertRegion(regions, at, (found) => {
    const own = found?.kind === "list" ? found.values : [];
    const seen = new Set(own.map((value) => JSON.stringify(value)));
    const values = [...extra.filter((value) => !seen.has(JSON.stringify(value))), ...own];
    return { at, kind: "list", values };
  });
}

function mergeMapRegion(
  regions: ManagedRegion[],
  at: string[],
  extra: Record<string, unknown>,
): void {
  upsertRegion(regions, at, (found) => {
    const own = found?.kind === "map" ? found.entries : {};
    return { at, kind: "map", entries: { ...extra, ...own } };
  });
}

function resolveReferences(
  references: Record<string, unknown>,
  companionDir: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(references).map(([name, reference]) => [
      name,
      typeof reference === "string" && !path.isAbsolute(reference)
        ? path.resolve(companionDir, reference)
        : reference,
    ]),
  );
}

async function mergeCompanionOpenCodeConfig(
  companionPath: string,
  documents: RenderedRuntimeDocument[],
  declared: ReadonlySet<string>,
): Promise<RenderedRuntimeDocuments> {
  const [rendered] = documents;
  const companionConfigPath = path.join(companionPath, ".opencode", "opencode.json");
  const companion = rendered ? await readOpenCodeConfig(companionConfigPath) : null;
  if (!rendered || !companion?.present) return { documents, warnings: [] };

  const regions = [...rendered.regions] as ManagedRegion[];
  const warnings: string[] = [];

  const companionDir = path.dirname(companionConfigPath);
  for (const [key, value] of Object.entries(companion.config)) {
    if (key === "$schema") continue;
    if (key === "references" && isRecord(value)) {
      mergeMapRegion(regions, ["references"], resolveReferences(value, companionDir));
      continue;
    }
    warnings.push(
      ...relativePathWarnings(companionConfigPath, value, [key], {
        document: OPENCODE_CONFIG_DOCUMENT,
        resolvesAgainst: "the working repository",
      }),
    );
    if (MATE_OPENCODE_KEYS.has(key)) {
      if (key === "mcp" && isRecord(value) && isRecord(value.servers)) {
        const carried = Object.fromEntries(
          Object.entries(value.servers).filter(
            ([name, entry]) => !isLegacyRetiredOpenCodeMcpEntry(name, entry, declared),
          ),
        );
        mergeMapRegion(regions, [...OPENCODE_MCP_SERVERS_AT], carried);
      } else if (Array.isArray(value)) {
        mergeListRegion(regions, [key], value);
      }
      continue;
    }
    regions.push({ at: [key], kind: "value", value, yields: true });
  }

  return { documents: [{ path: OPENCODE_CONFIG_DOCUMENT, regions }], warnings };
}

async function reconcileOpenCodeAgentDefinitionContributions(
  root: string,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  const agentsDir = path.join(root, ".opencode", "agents");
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

export function createOpenCodePlugin(): ProviderPlugin {
  return {
    id: "opencode",
    kind: "provider",
    label: "OpenCode",
    description: "Install the OpenCode plugin workspace.",
    defaultSelected: false,
    isEnabled: (config) => (config.allowedAgents ?? []).includes("opencode"),
    gitignoreEntries: () => COMPANION_GITIGNORE_ENTRIES,
    hosting: {
      mcp: {
        async register(ctx: SetupContext, descriptor) {
          await updateOpenCodeMcpServer(
            getCompanionOpenCodeConfigPath(ctx.companionPath),
            descriptor.name,
            toOpenCodeMcpEntry(descriptor),
          );
        },
        async unregister(ctx: SetupContext, name: string) {
          await updateOpenCodeMcpServer(
            getCompanionOpenCodeConfigPath(ctx.companionPath),
            name,
            null,
          );
        },
      },
      instructions: {
        getFilePath: (ctx: SetupContext) => path.join(ctx.companionPath, "AGENTS.md"),
      },
    },
    async apply(ctx: SetupContext) {
      if (ctx.scope === "hub") return;
      await syncOpenCodeRuntimeFiles(
        path.join(getSetupProvidersRoot(), "opencode"),
        ctx.companionPath,
        mcpManagerServerNames(ctx.config),
      );
      await configureOpenCodeGuidance(ctx.companionPath);
    },
    async teardown(ctx: SetupContext) {
      await teardownOpenCode(ctx.companionPath, ctx.activeProviders);
    },
  };
}
