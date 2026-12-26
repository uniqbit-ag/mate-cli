import fs from "node:fs/promises";
import path from "node:path";

import { hookGroupKey, type ClaudeHookGroup } from "../../../runtime/claude-hook-group";
import type { McpServerDescriptor } from "../plugin";

/** Literal `env` plus each reference rendered by `ref`; undefined when there is neither. */
export function mcpEntryEnvironment(
  descriptor: McpServerDescriptor,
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
  descriptor: McpServerDescriptor,
  ref: (variable: string) => string,
): Record<string, string> | undefined {
  const entries = Object.entries(descriptor.headerRefs ?? {});
  if (entries.length === 0) return undefined;
  return Object.fromEntries(
    entries.map(([header, { prefix, variable }]) => [header, `${prefix}${ref(variable)}`]),
  );
}

const claudeRef = (variable: string) => `\${${variable}}`;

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

const RETIRED_MANAGED_HOOK_MARKERS = ["react-doctor.sh", "mate-artifact-finish.sh", "tokensave"];

const MANAGED_HOOK_MARKERS = [
  "validate-artifact-path",
  "mate-session-banner",
  ...RETIRED_MANAGED_HOOK_MARKERS,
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
  } catch {}
  return {};
}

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
  } catch {}
  return { present: false, config: {} };
}

export async function writeClaudeMcpConfig(
  mcpConfigPath: string,
  config: ClaudeMcpConfig,
): Promise<void> {
  await fs.writeFile(mcpConfigPath, JSON.stringify(config, null, 2) + "\n", "utf8");
}

export function toClaudeMcpEntry(descriptor: McpServerDescriptor): Record<string, unknown> {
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
