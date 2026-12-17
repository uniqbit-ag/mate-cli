import fs from "node:fs/promises";
import type { ManagedRuntimeId } from "../../runtime/agent-runtimes";
import os from "node:os";
import path from "node:path";

import { parse as parseJsonc } from "jsonc-parser";

import { FRAMEWORK_NAME } from "../../framework";
import { fileExists } from "../../lib/fs-utils";
import type { FrameworkConfig } from "../../lib/orchestrator/types";
import {
  removeHeadingSection,
  type RemoveHeadingSectionOptions,
} from "./providers/agent-file-sections";
import type { ClaudeHookGroup } from "./providers/claude-format";
import { pruneEmptyAncestors } from "./utils";

const KEPT_RETIRED_CAPABILITY_NAMES: ReadonlySet<string> = new Set(["tokensave", "graphify"]);

/** Retired capabilities that keep no local data, so setup drops their saved entries and records. */
export const DROPPED_RETIRED_CAPABILITY_NAMES: ReadonlySet<string> = new Set(["context7"]);

const RETIRED_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  ...KEPT_RETIRED_CAPABILITY_NAMES,
  ...DROPPED_RETIRED_CAPABILITY_NAMES,
]);

const RETIRED_PACKAGE_MANAGER_NAMES: ReadonlySet<string> = new Set(["uv"]);

export function withoutRetiredCapabilities<T extends { name: string }>(capabilities: T[]): T[] {
  return capabilities.filter((capability) => !RETIRED_CAPABILITY_NAMES.has(capability.name));
}

export function withoutRetiredPackageManagers(names: string[]): string[] {
  return names.filter((name) => !RETIRED_PACKAGE_MANAGER_NAMES.has(name));
}

/**
 * Setup writes back the retired entries the saved config had: Mate 1.0.1 tears down a
 * capability missing from framework.yaml, deleting a teammate's `.tokensave/` folders.
 */
export function keepRetiredCapabilities<T extends { name: string }>(
  selected: T[],
  saved: readonly T[],
): T[] {
  const kept = saved.filter((capability) => KEPT_RETIRED_CAPABILITY_NAMES.has(capability.name));
  return [...withoutRetiredCapabilities(selected), ...kept];
}

export function keepRetiredPackageManagers(selected: string[], saved: readonly string[]): string[] {
  const kept = saved.filter((name) => RETIRED_PACKAGE_MANAGER_NAMES.has(name));
  return [...new Set([...withoutRetiredPackageManagers(selected), ...kept])];
}

export const LEGACY_RETIRED_CLAUDE_PERMISSION_ENTRIES = [
  "mcp__tokensave__*",
  "Skill(graphify)",
  "Bash(graphify:*)",
  `Bash(${FRAMEWORK_NAME} cap graphify:*)`,
];

export const LEGACY_GRAPHIFY_OPENCODE_PLUGIN_FILE = "graphify.js";

export const LEGACY_TOKENSAVE_CLAUDE_MD_MARKER =
  "## MANDATORY: No Explore Agents When Tokensave Is Available";

export const LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES = [".tokensave/"];

export const LEGACY_GRAPHIFY_STORE_SEGMENT = ".graphify";

const LEGACY_GRAPHIFY_SKILL_NAME = "graphify";

export const LEGACY_GRAPHIFY_GITIGNORE_ENTRIES = [
  "# graphify cache (contains absolute local paths)",
  ".graphify/*/graphify-out/cache/",
  ".graphify/*/graphify-out/graph.html",
  ".graphify/*/graphify-out/.graphify_root",
  ".graphify/*/graphify-out/.graphify_python",
  "# graphify regeneratable output",
  ".graphify/*/graphify-out/obsidian/",
  ".graphify/*/graphify-out/cost.json",
  ".graphify/*/graphify-out/.graphify_labels.json",
  ".graphify/*/graphify-out/manifest.json",
];

const LEGACY_GRAPHIFY_START = `<!-- ${FRAMEWORK_NAME.toUpperCase()}:GRAPHIFY:START -->`;
const LEGACY_GRAPHIFY_END = `<!-- ${FRAMEWORK_NAME.toUpperCase()}:GRAPHIFY:END -->`;

function isLegacyGraphifyHeading(line: string): boolean {
  return /^#{1,6}\s+graphify\s*$/i.test(line);
}

export function legacyGraphifySectionOptions(): RemoveHeadingSectionOptions {
  return {
    isHeading: isLegacyGraphifyHeading,
    markerLines: [LEGACY_GRAPHIFY_START, LEGACY_GRAPHIFY_END],
  };
}

export function removeLegacyGraphifySection(content: string): string {
  return removeHeadingSection(content, legacyGraphifySectionOptions());
}

export async function removeLegacyGraphifySkill(
  companionPath: string,
  providerDir: string,
): Promise<void> {
  const skillsDir = path.join(companionPath, providerDir, "skills");
  try {
    await fs.rm(path.join(skillsDir, LEGACY_GRAPHIFY_SKILL_NAME), { recursive: true, force: true });
  } catch {}
  await pruneEmptyAncestors(skillsDir, companionPath);
}

/** `graphify hook-guard read`, `"/abs/bin/graphify" hook-check`: CLI hooks graphifyy wrote. */
const LEGACY_GRAPHIFY_CLI_HOOK_COMMAND = /(?:^|[\s/\\"'])graphify(?:\.exe)?["']?\s+hook-/;

/** Older graphifyy script hooks copied into `.claude/hooks/`. */
const LEGACY_GRAPHIFY_SCRIPT_HOOK_COMMAND = /\/\.claude\/hooks\/[^"'\s]*graphify/;

export function isLegacyGraphifyClaudeHookGroup(group: ClaudeHookGroup): boolean {
  return (group.hooks ?? []).some((hook) => {
    const command = hook.command?.trim() ?? "";
    return (
      LEGACY_GRAPHIFY_CLI_HOOK_COMMAND.test(command) ||
      LEGACY_GRAPHIFY_SCRIPT_HOOK_COMMAND.test(command)
    );
  });
}

export function isLegacyGraphifyPluginReference(entry: unknown): boolean {
  return typeof entry === "string" && /(?:^|[/\\])plugins[/\\]graphify\.js$/.test(entry);
}

export function isLegacyGraphifyWrapperPermission(entry: string): boolean {
  return /^Bash\(.+[/\\]graphify:\*\)$/.test(entry);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTokensaveServeArgs(args: unknown): boolean {
  return Array.isArray(args) && args.length === 1 && args[0] === "serve";
}

function isLegacyTokensaveClaudeMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  return entry.command === "tokensave" && isTokensaveServeArgs(entry.args);
}

function isLegacyTokensaveOpenCodeMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (
    Array.isArray(entry.command) &&
    entry.command.length === 2 &&
    entry.command[0] === "tokensave" &&
    entry.command[1] === "serve"
  ) {
    return true;
  }
  return entry.command === "tokensave" && isTokensaveServeArgs(entry.args);
}

const CONTEXT7_PACKAGE = "@upstash/context7-mcp";
const CONTEXT7_PREINSTALLED_COMMAND = "context7-mcp";

function isContext7Package(arg: unknown): boolean {
  if (typeof arg !== "string") return false;
  if (arg === CONTEXT7_PACKAGE) return true;
  return arg.startsWith(`${CONTEXT7_PACKAGE}@`) && arg.length > CONTEXT7_PACKAGE.length + 1;
}

function isLegacyContext7Command(command: readonly unknown[]): boolean {
  const [executable, ...args] = command;
  if (executable === CONTEXT7_PREINSTALLED_COMMAND) return args.length === 0;
  return (
    (executable === "npx" || executable === "npx.cmd") &&
    args.length === 2 &&
    args[0] === "-y" &&
    isContext7Package(args[1])
  );
}

export function isLegacyContext7ClaudeMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry) || typeof entry.command !== "string") return false;
  if (entry.args !== undefined && !Array.isArray(entry.args)) return false;
  return isLegacyContext7Command([entry.command, ...(entry.args ?? [])]);
}

export function isLegacyContext7OpenCodeMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (Array.isArray(entry.command)) {
    return entry.args === undefined && isLegacyContext7Command(entry.command);
  }
  return isLegacyContext7ClaudeMcpEntry(entry);
}

type McpEntryMatcher = (entry: unknown) => boolean;

const LEGACY_CLAUDE_MCP_MATCHERS: Readonly<Record<string, McpEntryMatcher>> = {
  tokensave: isLegacyTokensaveClaudeMcpEntry,
  context7: isLegacyContext7ClaudeMcpEntry,
};

const LEGACY_OPENCODE_MCP_MATCHERS: Readonly<Record<string, McpEntryMatcher>> = {
  tokensave: isLegacyTokensaveOpenCodeMcpEntry,
  context7: isLegacyContext7OpenCodeMcpEntry,
};

/** A server a retired Capability wrote under its own name into the companion `.mcp.json` or agy's `mcp_config.json`. */
export function isLegacyRetiredClaudeMcpEntry(
  name: string,
  entry: unknown,
  declared: ReadonlySet<string>,
): boolean {
  return (
    !declared.has(name) &&
    Object.hasOwn(LEGACY_CLAUDE_MCP_MATCHERS, name) &&
    LEGACY_CLAUDE_MCP_MATCHERS[name](entry)
  );
}

/** A server a retired Capability wrote into the companion OpenCode config under its own name. */
export function isLegacyRetiredOpenCodeMcpEntry(
  name: string,
  entry: unknown,
  declared: ReadonlySet<string>,
): boolean {
  return (
    !declared.has(name) &&
    Object.hasOwn(LEGACY_OPENCODE_MCP_MATCHERS, name) &&
    LEGACY_OPENCODE_MCP_MATCHERS[name](entry)
  );
}

/** Server names `mcpManager` declares: each is the user's own, whatever its shape. */
export function mcpManagerServerNames(config: Pick<FrameworkConfig, "mcpManager">): Set<string> {
  return new Set(Object.keys(config.mcpManager?.servers ?? {}));
}

export interface GlobalTokensaveIntegration {
  agent: ManagedRuntimeId;
  files: string[];
}

async function readJsoncObject(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = parseJsonc(await fs.readFile(filePath, "utf8"), [], {
      allowTrailingComma: true,
    });
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hasClaudeTokensaveHooks(settings: Record<string, unknown>): boolean {
  if (!isRecord(settings.hooks)) return false;
  for (const groups of Object.values(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
      for (const hook of group.hooks) {
        if (
          isRecord(hook) &&
          typeof hook.command === "string" &&
          hook.command.includes("tokensave")
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export async function detectGlobalTokensaveIntegrations(
  options: { env?: Record<string, string | undefined>; homeDir?: string } = {},
): Promise<GlobalTokensaveIntegration[]> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
  const detected: GlobalTokensaveIntegration[] = [];

  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude");
  const claudeFiles: string[] = [];
  const claudeRules = path.join(claudeDir, "rules", "tokensave.md");
  if (await fileExists(claudeRules)) claudeFiles.push(claudeRules);
  const claudeSettingsPath = path.join(claudeDir, "settings.json");
  const claudeSettings = await readJsoncObject(claudeSettingsPath);
  if (claudeSettings) {
    const allow = isRecord(claudeSettings.permissions)
      ? claudeSettings.permissions.allow
      : undefined;
    const hasAllow = Array.isArray(allow) && allow.includes("mcp__tokensave__*");
    if (hasAllow || hasClaudeTokensaveHooks(claudeSettings)) {
      claudeFiles.push(claudeSettingsPath);
    }
  }
  const claudeJsonCandidates = new Set([
    path.join(homeDir, ".claude.json"),
    path.join(claudeDir, ".claude.json"),
  ]);
  for (const claudeJsonPath of claudeJsonCandidates) {
    const claudeJson = await readJsoncObject(claudeJsonPath);
    if (
      claudeJson &&
      isRecord(claudeJson.mcpServers) &&
      claudeJson.mcpServers.tokensave !== undefined
    ) {
      claudeFiles.push(claudeJsonPath);
    }
  }
  if (claudeFiles.length > 0) detected.push({ agent: "claude", files: claudeFiles });

  const opencodeDir = path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "opencode");
  const opencodeFiles: string[] = [];
  const opencodeRules = path.join(opencodeDir, "tokensave.md");
  if (await fileExists(opencodeRules)) opencodeFiles.push(opencodeRules);
  const opencodeAgents = path.join(opencodeDir, "AGENTS.md");
  const agentsText = await fs.readFile(opencodeAgents, "utf8").catch(() => "");
  if (agentsText.includes("tokensave rules begin (agent: opencode")) {
    opencodeFiles.push(opencodeAgents);
  }
  const opencodeConfigPath = path.join(opencodeDir, "opencode.json");
  const opencodeConfig = await readJsoncObject(opencodeConfigPath);
  if (opencodeConfig && isRecord(opencodeConfig.mcp)) {
    const servers = isRecord(opencodeConfig.mcp.servers) ? opencodeConfig.mcp.servers : undefined;
    if (opencodeConfig.mcp.tokensave !== undefined || servers?.tokensave !== undefined) {
      opencodeFiles.push(opencodeConfigPath);
    }
  }
  if (opencodeFiles.length > 0) detected.push({ agent: "opencode", files: opencodeFiles });

  return detected;
}

export function formatGlobalTokensaveWarning(
  integrations: readonly GlobalTokensaveIntegration[],
  options: { companionStillConfigured?: boolean } = {},
): string | null {
  if (integrations.length === 0) return null;
  const agents = integrations.map((entry) => entry.agent).join(" and ");
  const files = integrations.flatMap((entry) => entry.files).join(", ");
  const lines = [
    `mate no longer manages TokenSave, but a global TokenSave integration is still active for ${agents}.`,
    `  files: ${files}`,
    "  mate leaves global agent configs untouched; if you still use TokenSave independently, ignore this notice.",
    "  remove it: `tokensave uninstall`, or delete those files/entries manually",
  ];
  if (options.companionStillConfigured) {
    lines.push(
      "  silence it: remove `tokensave` from `.mate/config/framework.yaml` once no member of this companion runs mate 1.0.1 or earlier: those versions delete `.tokensave/` folders when the entry is missing",
    );
  }
  return lines.join("\n");
}
