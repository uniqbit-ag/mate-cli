import fs from "node:fs/promises";
import path from "node:path";

import { hookGroupKey, type ClaudeHookGroup } from "../../../runtime/claude-hook-group";

// Structurally matches `McpServerDescriptor` from ../plugin; declared here so
// the format module stays dependency-free of the plugin contract (which
// imports hook types from this module).
export interface McpEntryDescriptor {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  transport?: "http" | "sse";
  env?: Record<string, string>;
  envRefs?: string[];
  headerRefs?: Record<string, { prefix: string; variable: string }>;
}

/** Literal `env` plus each reference rendered by `ref`; undefined when there is neither. */
export function mcpEntryEnvironment(
  descriptor: McpEntryDescriptor,
  ref: (variable: string) => string,
): Record<string, string> | undefined {
  if (!descriptor.env && !descriptor.envRefs?.length) return undefined;
  return {
    ...descriptor.env,
    ...Object.fromEntries((descriptor.envRefs ?? []).map((name) => [name, ref(name)])),
  };
}

/** Header references rendered by `ref`; undefined when there are none. */
export function mcpEntryHeaders(
  descriptor: McpEntryDescriptor,
  ref: (variable: string) => string,
): Record<string, string> | undefined {
  const entries = Object.entries(descriptor.headerRefs ?? {});
  if (entries.length === 0) return undefined;
  return Object.fromEntries(
    entries.map(([header, { prefix, variable }]) => [header, `${prefix}${ref(variable)}`]),
  );
}

const claudeRef = (variable: string) => `\${${variable}}`;

// Claude runtime config format primitives: parse/merge/serialize for
// `settings.local.json` (hook maps, permissions) and `.mcp.json`. Which hook
// groups are Mate-managed lives here too, because the companion-side reconcile
// and the working-repo projection entry must strip the same set.

export { hookGroupKey, type ClaudeHookGroup } from "../../../runtime/claude-hook-group";

export type ClaudeHookMap = Record<string, ClaudeHookGroup[]>;

export interface ClaudeSettings {
  hooks?: ClaudeHookMap;
  permissions?: { additionalDirectories?: string[]; allow?: string[] } & Record<string, unknown>;
  mcpServers?: Record<string, { command?: string; args?: string[] }>;
  [key: string]: unknown;
}

export interface ClaudeMcpConfig {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Append incoming hook groups per event, skipping structurally identical ones. */
export function mergeClaudeHookGroups(
  existingHooks: ClaudeHookMap,
  incomingHooks: ClaudeHookMap,
): ClaudeHookMap {
  const merged: ClaudeHookMap = { ...existingHooks };
  for (const [event, groups] of Object.entries(incomingHooks)) {
    const current = merged[event] ?? [];
    const seen = new Set(current.map(hookGroupKey));
    merged[event] = [...current];
    for (const group of groups ?? []) {
      const key = hookGroupKey(group);
      if (seen.has(key)) continue;
      merged[event].push(group);
      seen.add(key);
    }
  }
  return merged;
}

/** Keep only groups matching `keep`; events left empty are dropped. */
export function filterClaudeHookGroups(
  hooks: ClaudeHookMap,
  keep: (group: ClaudeHookGroup) => boolean,
): ClaudeHookMap {
  const filtered: ClaudeHookMap = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const remaining = (groups ?? []).filter(keep);
    if (remaining.length > 0) {
      filtered[event] = remaining;
    }
  }
  return filtered;
}

// Command substrings that mark a hook group as Mate-managed. The mate plugin
// hooks (validate-artifact-path, mate-session-banner) now ship in the bundled
// Claude plugin, and the retired mate-artifact-finish.sh archive hook and
// react-doctor.sh post-edit scan are gone entirely; their markers are retained
// migration-only so stale managed groups written by earlier releases keep being
// stripped, and are never re-added.
const MANAGED_HOOK_MARKERS = [
  "validate-artifact-path",
  "mate-session-banner",
  "react-doctor.sh",
  "mate-artifact-finish.sh",
  "tokensave",
];

export function isManagedHookGroup(group: ClaudeHookGroup, extraMarkers: string[] = []): boolean {
  return (group.hooks ?? []).some((hook) =>
    [...MANAGED_HOOK_MARKERS, ...extraMarkers].some((marker) =>
      (hook.command ?? "").includes(marker),
    ),
  );
}

/** Drops every managed hook group, and the `hooks` key itself when none remain. */
export function removeManagedHookGroups(
  settings: ClaudeSettings,
  extraMarkers: string[] = [],
): ClaudeSettings {
  const hooks = filterClaudeHookGroups(
    settings.hooks ?? {},
    (group) => !isManagedHookGroup(group, extraMarkers),
  );

  const next = { ...settings };
  if (Object.keys(hooks).length > 0) {
    next.hooks = hooks;
  } else {
    delete next.hooks;
  }
  return next;
}

/** Tolerant read: absent or malformed settings read as an empty object. */
export async function readClaudeSettings(settingsPath: string): Promise<ClaudeSettings> {
  try {
    const parsed = JSON.parse(await fs.readFile(settingsPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object") {
      return parsed as ClaudeSettings;
    }
  } catch {
    // Absent or unparseable — start from an empty object.
  }
  return {};
}

/** The exact bytes a settings document is written as; comparable against a read. */
export function serializeClaudeSettings(settings: ClaudeSettings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}

export async function writeClaudeSettings(
  settingsPath: string,
  settings: ClaudeSettings,
): Promise<void> {
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await fs.writeFile(settingsPath, serializeClaudeSettings(settings), "utf8");
}

/** Tolerant read of `.mcp.json`; `present` distinguishes absent from empty. */
export async function readClaudeMcpConfig(
  mcpConfigPath: string,
): Promise<{ present: boolean; config: ClaudeMcpConfig }> {
  try {
    const parsed = JSON.parse(await fs.readFile(mcpConfigPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object") {
      return { present: true, config: parsed as ClaudeMcpConfig };
    }
  } catch {
    // Absent or unparseable — start from an empty object.
  }
  return { present: false, config: {} };
}

export async function writeClaudeMcpConfig(
  mcpConfigPath: string,
  config: ClaudeMcpConfig,
): Promise<void> {
  await fs.writeFile(mcpConfigPath, JSON.stringify(config, null, 2) + "\n", "utf8");
}

/** Map a provider-agnostic MCP descriptor to Claude's `.mcp.json` entry shape. */
export function toClaudeMcpEntry(descriptor: McpEntryDescriptor): Record<string, unknown> {
  if (descriptor.url) {
    const headers = mcpEntryHeaders(descriptor, claudeRef);
    return {
      ...(descriptor.transport ? { type: descriptor.transport } : {}),
      url: descriptor.url,
      ...(headers ? { headers } : {}),
    };
  }
  const env = mcpEntryEnvironment(descriptor, claudeRef);
  return {
    command: descriptor.command,
    ...(descriptor.args ? { args: descriptor.args } : {}),
    ...(env ? { env } : {}),
  };
}

/**
 * Reconcile a single server entry in `.mcp.json` while preserving every
 * unrelated key. `entry: null` removes the server; removal never creates the
 * file. Resolves whether the file was written.
 */
export async function updateClaudeMcpServer(
  mcpConfigPath: string,
  name: string,
  entry: Record<string, unknown> | null,
): Promise<boolean> {
  const { present, config } = await readClaudeMcpConfig(mcpConfigPath);
  if (entry === null && !present) return false;

  const mcpServers: Record<string, unknown> = { ...config.mcpServers };
  if (entry === null) {
    if (!(name in mcpServers)) return false;
    delete mcpServers[name];
  } else {
    mcpServers[name] = entry;
  }
  await writeClaudeMcpConfig(mcpConfigPath, { ...config, mcpServers });
  return true;
}
