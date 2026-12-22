import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { isMap, parse, parseDocument } from "yaml";

import {
  declaredAudiences,
  normalizeBaseAudience,
} from "../../tools/setup/dynamic-plugins/audiences";
import { raisedEngineRange } from "../../runtime/engine-range";

import semver from "semver";

import { FRAMEWORK_NAME } from "../../framework";
import { writeAtomic } from "../../runtime/write-atomic";
import {
  commitMcpWrite,
  declaresMcpFile,
  foldMcpFile,
  legacyMcpDocument,
  MCP_FILE_VERSION,
  mcpConfigPathFor,
  mcpDocumentOf,
  parseMcpText,
  readOptionalText,
  renderMcpFile,
  splitMcpFile,
} from "../mcp-manager/source";
import {
  declaresMcpManager,
  type McpManagerSource,
  validateMcpManagerConfig,
} from "../mcp-manager/validate";
import { declaredAllowedAgents } from "../../runtime/policy";
import {
  getDefaultSetupSelections,
  listSetupCapabilityCompatibilities,
} from "./setup-compatibilities";
import { YamlFileStore } from "./yaml-file-store";
import { ConfigError, type CapabilityConfig, type FrameworkConfig } from "./types";
import { frameworkConfigPath } from "../../runtime/framework";
import { errnoCode } from "../../runtime/errno";

const HUB_MEMBER_SOURCE_KINDS = ["git", "local"] as const;

export const AUDIENCE_ISOLATION_VERSION = "1.0.2-canary.3";

export { MCP_FILE_VERSION };

/** The raised `engines.mate` range a save of `config` must write, or null when it stays. */
export function engineRangeRaisedOnSave(
  config: FrameworkConfig,
  hasMcpFile = false,
): string | null {
  const floors = [
    ...(declaredAudiences(config).length > 0 ? [AUDIENCE_ISOLATION_VERSION] : []),
    ...(hasMcpFile ? [MCP_FILE_VERSION] : []),
  ];
  const highest = floors.toSorted(semver.compare).at(-1);
  return highest === undefined ? null : raisedEngineRange(config.engines, highest);
}

function defaultConfigPath(): string {
  return `.${FRAMEWORK_NAME}/config/framework.yaml`;
}

export function defaultConfig(): FrameworkConfig {
  const defaults = getDefaultSetupSelections();
  return {
    type: "companion",
    allowedAgents: defaults.allowedAgents,
    packageManagers: defaults.packageManagers,
    capabilities: defaults.capabilities,
  };
}

function impliedCapabilities(): CapabilityConfig[] {
  const defaults = getDefaultSetupSelections().capabilities;
  return defaults.some((capability) => capability.name === "openspec")
    ? defaults
    : [{ name: "openspec" }, ...defaults];
}

interface LegacyProfilesShape {
  profiles?: Record<string, { name?: string; allowedAgents?: string[] }>;
}

function migrateProfilesToAllowedAgents(config: FrameworkConfig): FrameworkConfig {
  const legacy = config as FrameworkConfig & LegacyProfilesShape;
  if (!legacy.profiles) return config;
  const { profiles: _profiles, ...rest } = legacy;
  return {
    ...rest,
    allowedAgents: (declaredAllowedAgents(legacy) as string[] | undefined) ?? [],
  };
}

const BACKFILLED_KEYS = ["type", "allowedAgents", "packageManagers", "capabilities"] as const;

type BackfilledKey = (typeof BACKFILLED_KEYS)[number];

const LOAD_TIME_DEFAULTS: { [K in BackfilledKey]: () => FrameworkConfig[K] } = {
  type: () => defaultConfig().type,
  allowedAgents: () => [],
  packageManagers: () => defaultConfig().packageManagers,
  capabilities: impliedCapabilities,
};

function backfill<K extends BackfilledKey>(config: FrameworkConfig, key: K): void {
  config[key] = config[key] ?? LOAD_TIME_DEFAULTS[key]();
}

export function mergeWithDefaults(existing: FrameworkConfig): FrameworkConfig {
  const merged = { ...existing };
  for (const key of BACKFILLED_KEYS) backfill(merged, key);
  return merged;
}

export function validateHubConfig(config: FrameworkConfig): void {
  if (config.type !== "hub") {
    if (config.hub !== undefined) {
      throw new ConfigError('Only a framework with type "hub" may define hub.companions.');
    }
    return;
  }

  const members = config.hub?.companions;
  if (!Array.isArray(members)) {
    throw new ConfigError('A "hub" framework requires a hub.companions array.');
  }

  const ids = new Set<string>();
  for (const member of members) {
    if (!member || typeof member !== "object") {
      throw new ConfigError("Each hub member must be an object.");
    }

    if (typeof member.id !== "string" || member.id.trim() === "") {
      throw new ConfigError("Each hub member requires a non-empty id.");
    }
    if (ids.has(member.id)) {
      throw new ConfigError(`Hub member id is duplicated: ${member.id}`);
    }
    ids.add(member.id);

    if (
      typeof member.path !== "string" ||
      member.path.trim() === "" ||
      path.isAbsolute(member.path) ||
      path.normalize(member.path) === "." ||
      path.normalize(member.path) === ".." ||
      path.normalize(member.path).startsWith(`..${path.sep}`)
    ) {
      throw new ConfigError(`Hub member "${member.id}" path must be a relative child path.`);
    }

    const source = member.source;
    if (!source || typeof source !== "object") {
      throw new ConfigError(`Hub member "${member.id}" requires source provenance.`);
    }
    if (!HUB_MEMBER_SOURCE_KINDS.includes(source.kind)) {
      throw new ConfigError(
        `Hub member "${member.id}" source kind must be one of: ${HUB_MEMBER_SOURCE_KINDS.join(", ")}.`,
      );
    }
    if (source.kind === "git" && (typeof source.url !== "string" || source.url.trim() === "")) {
      throw new ConfigError(`Git-backed hub member "${member.id}" requires a source URL.`);
    }
    if (source.ref !== undefined && (typeof source.ref !== "string" || source.ref.trim() === "")) {
      throw new ConfigError(`Hub member "${member.id}" source ref must be a non-empty string.`);
    }
    if (
      source.kind === "git" &&
      (typeof member.materializedCommit !== "string" || member.materializedCommit.trim() === "")
    ) {
      throw new ConfigError(`Git-backed hub member "${member.id}" requires materializedCommit.`);
    }
    if (
      member.materializedCommit !== undefined &&
      (typeof member.materializedCommit !== "string" || member.materializedCommit.trim() === "")
    ) {
      throw new ConfigError(`Hub member "${member.id}" materializedCommit must be non-empty.`);
    }
  }
}

export const PLUGIN_DECLARATION_POLICIES = ["default", "optional"] as const;

function validatePluginDeclarations(config: FrameworkConfig): void {
  for (const declaration of config.plugins ?? []) {
    const policy = declaration.policy as string | undefined;
    if (policy !== undefined && !PLUGIN_DECLARATION_POLICIES.includes(policy as never)) {
      throw new ConfigError(
        `plugins entry "${declaration.package}": policy "${policy}" is not allowed for declared plugins (allowed: ${PLUGIN_DECLARATION_POLICIES.join(", ")}).`,
      );
    }
  }
}

export const AUDIENCE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

const AUDIENCE_KEYS = ["capabilities", "plugins", "studio", "mcpManager"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateAudiencePlugins(audience: string, plugins: unknown): Map<string, string> {
  if (!Array.isArray(plugins)) {
    throw new ConfigError(`audience "${audience}": plugins must be a list.`);
  }
  const versions = new Map<string, string>();
  for (const entry of plugins) {
    if (
      !isRecord(entry) ||
      typeof entry.package !== "string" ||
      typeof entry.version !== "string"
    ) {
      throw new ConfigError(
        `audience "${audience}": plugins entry must have string package and version: ${JSON.stringify(entry)}`,
      );
    }
    if (
      entry.policy !== undefined &&
      !PLUGIN_DECLARATION_POLICIES.includes(entry.policy as never)
    ) {
      throw new ConfigError(
        `audience "${audience}": plugins entry "${entry.package}": policy "${String(entry.policy)}" is not allowed for declared plugins (allowed: ${PLUGIN_DECLARATION_POLICIES.join(", ")}).`,
      );
    }
    if (versions.has(entry.package)) {
      throw new ConfigError(
        `audience "${audience}": package "${entry.package}" is declared more than once.`,
      );
    }
    versions.set(entry.package, entry.version);
  }
  return versions;
}

function validateAudienceCapabilities(
  audience: string,
  capabilities: unknown,
  baseNames: ReadonlySet<string>,
): void {
  if (!Array.isArray(capabilities)) {
    throw new ConfigError(`audience "${audience}": capabilities must be a list.`);
  }
  const builtin = new Set(
    listSetupCapabilityCompatibilities().map((entry) => entry.capability.name),
  );
  const seen = new Set<string>();
  for (const entry of capabilities) {
    if (!isRecord(entry) || typeof entry.name !== "string" || entry.name === "") {
      throw new ConfigError(
        `audience "${audience}": capabilities entry must have a string name: ${JSON.stringify(entry)}`,
      );
    }
    if (builtin.has(entry.name)) {
      throw new ConfigError(
        `audience "${audience}": capability "${entry.name}" is built in; declare it in the base capabilities.`,
      );
    }
    if (baseNames.has(entry.name)) {
      throw new ConfigError(
        `audience "${audience}": capability "${entry.name}" is also declared in base capabilities.`,
      );
    }
    if (seen.has(entry.name)) {
      throw new ConfigError(
        `audience "${audience}": capability "${entry.name}" is declared more than once.`,
      );
    }
    seen.add(entry.name);
  }
}

function validateMcpManager(config: FrameworkConfig, source: McpManagerSource): void {
  if (config.type === "hub" && config.mcpManager !== undefined) {
    throw new ConfigError('Only companions may declare mcpManager; a "hub" framework may not.');
  }
  validateMcpManagerConfig(config, source);
}

function validateAudiences(config: FrameworkConfig): void {
  const audiences = config.audiences as unknown;
  if (audiences === undefined) return;
  if (config.type === "hub") {
    throw new ConfigError('Only companions may declare audiences; a "hub" framework may not.');
  }
  if (!isRecord(audiences)) {
    throw new ConfigError("audiences must be a mapping of audience name to configuration.");
  }

  const basePackages = new Set((config.plugins ?? []).map((plugin) => plugin.package));
  const baseCapabilities = new Set((config.capabilities ?? []).map((entry) => entry.name));
  const seen = new Map<string, { audience: string; version: string }>();

  for (const [name, audience] of Object.entries(audiences)) {
    if (!AUDIENCE_NAME_PATTERN.test(name)) {
      throw new ConfigError(
        `Invalid audience name "${name}": must match ${AUDIENCE_NAME_PATTERN.source}.`,
      );
    }
    if (!isRecord(audience)) {
      throw new ConfigError(`audience "${name}" must be a mapping.`);
    }
    for (const key of Object.keys(audience)) {
      if (!AUDIENCE_KEYS.includes(key as never)) {
        throw new ConfigError(
          `audience "${name}": unknown key "${key}" (allowed: ${AUDIENCE_KEYS.join(", ")}).`,
        );
      }
    }

    if (audience.capabilities !== undefined) {
      validateAudienceCapabilities(name, audience.capabilities, baseCapabilities);
    }

    if (audience.plugins !== undefined) {
      for (const [pkg, version] of validateAudiencePlugins(name, audience.plugins)) {
        if (basePackages.has(pkg)) {
          throw new ConfigError(
            `audience "${name}": package "${pkg}" is also declared in base plugins.`,
          );
        }
        const other = seen.get(pkg);
        if (other && other.version !== version) {
          throw new ConfigError(
            `package "${pkg}" has conflicting versions in audiences "${other.audience}" (${other.version}) and "${name}" (${version}).`,
          );
        }
        seen.set(pkg, other ?? { audience: name, version });
      }
    }

    if (audience.studio !== undefined) {
      const agent =
        isRecord(audience.studio) && isRecord(audience.studio.terminal)
          ? audience.studio.terminal.agent
          : undefined;
      if (agent !== undefined && typeof agent !== "string") {
        throw new ConfigError(`audience "${name}": studio.terminal.agent must be a string.`);
      }
    }
  }
}

/**
 * Parsed `framework.yaml` as loading sees it: normalized, migrated, defaulted and validated.
 * `mcp` is the parsed `mcp.yaml`, undefined when the companion has none.
 */
export function parseFrameworkConfig(raw: unknown, mcp?: unknown): FrameworkConfig {
  const normalized = normalizeBaseAudience(raw as FrameworkConfig);
  const merged = mergeWithDefaults(
    migrateProfilesToAllowedAgents(mcp === undefined ? normalized : foldMcpFile(normalized, mcp)),
  );
  validateHubConfig(merged);
  validatePluginDeclarations(merged);
  validateAudiences(merged);
  validateMcpManager(merged, mcp === undefined ? "framework.yaml" : "mcp.yaml");
  return merged;
}

async function readRawConfig(configPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = parse(await fs.readFile(configPath, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

const ALLOWED_AGENTS_KEYS: ReadonlySet<string> = new Set(["allowedAgents", "profiles"]);

function loadedFromRaw(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ...mergeWithDefaults(migrateProfilesToAllowedAgents(raw as unknown as FrameworkConfig)),
  };
}

function isDefaultTheFileLacks(raw: Record<string, unknown>, key: string, value: unknown): boolean {
  return (
    BACKFILLED_KEYS.some((backfilled) => backfilled === key) && !(key in raw) && value !== undefined
  );
}

function writeChangedKeys(
  raw: Record<string, unknown>,
  view: Record<string, unknown>,
  patched: Record<string, unknown>,
): void {
  const loaded = loadedFromRaw(raw);
  for (const [key, value] of Object.entries(view)) {
    if (isDefaultTheFileLacks(raw, key, value) || !isDeepStrictEqual(loaded[key], value)) {
      patched[key] = value;
    }
  }
}

function dropKeysRemovedFromView(
  raw: Record<string, unknown>,
  view: Record<string, unknown>,
  patched: Record<string, unknown>,
): void {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_AGENTS_KEYS.has(key) && !(key in view)) delete patched[key];
  }
}

function placeAllowedAgents(
  raw: Record<string, unknown>,
  allowedAgents: string[] | undefined,
  patched: Record<string, unknown>,
): void {
  if (isDeepStrictEqual(declaredAllowedAgents(raw) ?? [], allowedAgents ?? [])) return;
  const hasTopLevel = raw.allowedAgents !== undefined && raw.allowedAgents !== null;
  if (!hasTopLevel && isRecord(raw.profiles)) {
    const profiles = raw.profiles;
    const current = isRecord(profiles.default) ? profiles.default : { name: "default" };
    patched.profiles = { ...profiles, default: { ...current, allowedAgents } };
  } else {
    patched.allowedAgents = allowedAgents;
  }
}

function patchRawConfig(source: Record<string, unknown>, data: FrameworkConfig): FrameworkConfig {
  const { allowedAgents, ...view } = data;
  const raw = normalizeBaseAudience(source);
  const patched: Record<string, unknown> = { ...raw };
  writeChangedKeys(raw, view, patched);
  dropKeysRemovedFromView(raw, view, patched);
  placeAllowedAgents(raw, allowedAgents, patched);
  return patched as unknown as FrameworkConfig;
}

/** `mcp.yaml` text without the selections of audiences `framework` no longer declares. */
function withoutUndeclaredSelections(
  mcpText: string | null,
  framework: FrameworkConfig,
): string | null {
  const parsed = parseMcpText(mcpText);
  if (!isRecord(parsed) || !isRecord(parsed.audiences)) return mcpText;
  const declared = new Set(declaredAudiences(framework));
  const stale = Object.keys(parsed.audiences).filter((name) => !declared.has(name));
  if (stale.length === 0) return mcpText;
  const document = mcpDocumentOf(mcpText);
  for (const name of stale) document.deleteIn(["audiences", name]);
  const audiences: unknown = document.get("audiences", true);
  if (isMap(audiences) && audiences.items.length === 0) document.delete("audiences");
  return document.toString({ lineWidth: 0 });
}

export class ConfigStore extends YamlFileStore<FrameworkConfig> {
  readonly mcpPath: string;

  constructor(configPath = process.env.MATE_CONFIG ?? defaultConfigPath()) {
    super(path.resolve(configPath));
    this.mcpPath = mcpConfigPathFor(this.configPath);
  }

  /**
   * Either file shape loads as the base set at the root; the next save writes the root shape.
   * `mcp.yaml` beside the file loads as `mcpManager` and `audiences.<name>.mcpManager`.
   */
  override async load(): Promise<FrameworkConfig> {
    const raw = await super.load();
    return parseFrameworkConfig(raw, parseMcpText(await readOptionalText(this.mcpPath)));
  }

  /**
   * The save patches the file as it is, `profiles:` included, instead of writing the flat loaded view.
   * MCP servers go to `mcp.yaml`, never into `framework.yaml`: a legacy section moves there.
   * An audience or an `mcp.yaml` raises `engines.mate`, so an older Mate refuses the companion.
   */
  override async save(data: FrameworkConfig): Promise<void> {
    const frameworkText = await readOptionalText(this.configPath);
    const raw = await readRawConfig(this.configPath);
    const mcpText = await readOptionalText(this.mcpPath);
    const { framework, file } = splitMcpFile(data);
    const next = raw ? patchRawConfig(raw, framework) : framework;
    const writesMcp =
      file !== null && (mcpText === null || !isDeepStrictEqual(parseMcpText(mcpText), file));

    const legacy = frameworkText !== null && raw !== undefined && declaresMcpManager(raw);
    const legacyMcp = legacy
      ? legacyMcpDocument(parseDocument(frameworkText)).toString({ lineWidth: 0 })
      : null;
    let nextMcp = file === null ? withoutUndeclaredSelections(mcpText, next) : mcpText;
    if (writesMcp) {
      await fs.mkdir(path.dirname(this.mcpPath), { recursive: true });
      const base =
        mcpText === null && frameworkText !== null
          ? legacyMcpDocument(parseDocument(frameworkText))
          : mcpText;
      nextMcp = renderMcpFile(base, file);
    }
    const raised = engineRangeRaisedOnSave(next, declaresMcpFile(nextMcp));
    await commitMcpWrite({
      mcpPath: this.mcpPath,
      currentMcp: mcpText,
      nextMcp,
      legacyMcp,
      writeFramework: () =>
        super.save(
          raised === null
            ? next
            : { ...next, engines: { ...next.engines, [FRAMEWORK_NAME]: raised } },
        ),
      restoreFramework: async () => {
        if (frameworkText === null) await fs.rm(this.configPath, { force: true });
        else await writeAtomic(this.configPath, frameworkText);
      },
    });
  }

  /** The config setup starts from: a missing file is a new companion, without OpenSpec; writes nothing. */
  async loadForSetup(): Promise<FrameworkConfig> {
    try {
      await fs.access(this.configPath);
    } catch {
      return defaultConfig();
    }
    return this.load();
  }

  protected async onMissing(): Promise<FrameworkConfig> {
    const config = { ...defaultConfig(), capabilities: impliedCapabilities() };
    await this.save(config);
    return config;
  }
}

export async function readCompanionConfig(companionPath: string): Promise<FrameworkConfig> {
  return mergeWithDefaults(await new ConfigStore(frameworkConfigPath(companionPath)).load());
}
