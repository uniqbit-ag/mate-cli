import fs from "node:fs";
import path from "node:path";

import { getActiveDistribution } from "../../../distribution";
import { FRAMEWORK_NAME } from "../../../framework";
import { audiencePluginPackages } from "../dynamic-plugins/audiences";
import {
  LOCAL_PLUGINS_FILE_GITIGNORE_ENTRY,
  LOCAL_PLUGINS_WORKSPACE_GITIGNORE_ENTRY,
  PLUGIN_AUDIENCE_NPMRC_GITIGNORE_ENTRY,
  PLUGIN_LOCAL_OVERRIDES_GITIGNORE_ENTRY,
  PLUGIN_WORKSPACE_NPMRC_GITIGNORE_ENTRY,
} from "../dynamic-plugins/paths";
import type { Plugin, SetupContext } from "../plugin";
import {
  LEGACY_GRAPHIFY_GITIGNORE_ENTRIES,
  LEGACY_GRAPHIFY_STORE_SEGMENT,
} from "../retired-capabilities";

const MANAGED_START = (name: string) => `# ${name} managed: start`;
const MANAGED_END = (name: string) => `# ${name} managed: end`;

const LEGACY_MARKERS: [string, string][] = [
  ["# mate managed: uv start", "# mate managed: uv end"],
  ["# mate managed: headroom start", "# mate managed: headroom end"],
];

function stripManagedBlock(content: string, start: string, end: string): string {
  const startIndex = content.indexOf(start);
  if (startIndex === -1) return content;

  const endIndex = content.indexOf(end, startIndex);
  const blockEnd = endIndex === -1 ? content.length : endIndex + end.length;
  const before = content.slice(0, startIndex).trimEnd();
  const after = content.slice(blockEnd).trimStart();
  const merged = [before, after].filter(Boolean).join("\n\n");
  return merged ? `${merged}\n` : "";
}

function appendManagedBlock(content: string, frameworkName: string, entries: string[]): string {
  const block = [MANAGED_START(frameworkName), ...entries, MANAGED_END(frameworkName)].join("\n");
  const kept = content.trimEnd();
  return kept ? `${kept}\n\n${block}\n` : `${block}\n`;
}

export async function writeManagedGitignoreBlock(
  gitignorePath: string,
  frameworkName: string,
  entries: string[],
): Promise<void> {
  const { readFile, writeFile } = await import("node:fs/promises");

  const start = MANAGED_START(frameworkName);
  const end = MANAGED_END(frameworkName);

  let existing = "";
  try {
    existing = await readFile(gitignorePath, "utf8");
  } catch {}

  let content = stripManagedBlock(existing, start, end);
  for (const [s, e] of LEGACY_MARKERS) {
    content = stripManagedBlock(content, s, e);
  }

  if (entries.length > 0) content = appendManagedBlock(content, frameworkName, entries);

  if (content !== existing) {
    await writeFile(gitignorePath, content, "utf8");
  }
}

/**
 * Adds `entries` the file does not list yet, inside the managed block when it
 * has one. Every other line stays where it is.
 */
export async function addManagedGitignoreEntries(
  gitignorePath: string,
  entries: string[],
): Promise<void> {
  const { readFile, writeFile } = await import("node:fs/promises");
  const existing = await readFile(gitignorePath, "utf8").catch(() => "");
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing.split(/\r?\n/);
  const missing = entries.filter((entry) => !lines.includes(entry));
  if (missing.length === 0) return;

  const start = lines.indexOf(MANAGED_START(FRAMEWORK_NAME));
  const end = start === -1 ? -1 : lines.indexOf(MANAGED_END(FRAMEWORK_NAME), start);
  if (end !== -1) {
    lines.splice(end, 0, ...missing);
    await writeFile(gitignorePath, lines.join(eol), "utf8");
    return;
  }
  const appended = appendManagedBlock(lines.join("\n"), FRAMEWORK_NAME, missing);
  await writeFile(gitignorePath, appended.replaceAll("\n", eol), "utf8");
}

export function collectManagedGitignoreEntries(ctx: SetupContext, plugins: Plugin[]): string[] {
  const entries = [
    "node_modules/",
    `.${FRAMEWORK_NAME}/plugins/.local/`,
    `.${FRAMEWORK_NAME}/config/registry.yaml`,
    `.${FRAMEWORK_NAME}/scratchpad/`,
    ".mcp.json.bak",
    "# obsidian vault config",
    ".obsidian/",
    LOCAL_PLUGINS_FILE_GITIGNORE_ENTRY,
    LOCAL_PLUGINS_WORKSPACE_GITIGNORE_ENTRY,
    PLUGIN_LOCAL_OVERRIDES_GITIGNORE_ENTRY,
    ...plugins
      .filter((p) => p.kind !== "root" && (p.isEnabled(ctx.config) || p.persistGitignoreEntries))
      .flatMap((p) => p.gitignoreEntries?.(ctx) ?? []),
  ];
  if (ctx.config.plugins?.length || audiencePluginPackages(ctx.config).size > 0) {
    entries.push(PLUGIN_WORKSPACE_NPMRC_GITIGNORE_ENTRY, PLUGIN_AUDIENCE_NPMRC_GITIGNORE_ENTRY);
  }
  if (fs.existsSync(path.join(ctx.companionPath, LEGACY_GRAPHIFY_STORE_SEGMENT))) {
    entries.push(...LEGACY_GRAPHIFY_GITIGNORE_ENTRIES);
  }
  return entries;
}

export function createGitignorePlugin(
  frameworkName: string | (() => string),
  allPlugins?: () => Plugin[],
): Plugin {
  const resolveName = typeof frameworkName === "function" ? frameworkName : () => frameworkName;
  const resolvePlugins = allPlugins ?? (() => getActiveDistribution().registry.basePlugins());
  return {
    id: "gitignore",
    kind: "root",
    label: "Gitignore",
    description: "Maintain the managed gitignore block from all active plugin contributions.",
    defaultSelected: true,
    isEnabled: () => true,
    async apply(ctx: SetupContext) {
      const { join } = await import("node:path");
      const entries = collectManagedGitignoreEntries(ctx, resolvePlugins());

      await writeManagedGitignoreBlock(
        join(ctx.companionPath, ".gitignore"),
        resolveName(),
        entries,
      );
    },
    async teardown(ctx: SetupContext) {
      const { join } = await import("node:path");
      await writeManagedGitignoreBlock(join(ctx.companionPath, ".gitignore"), resolveName(), []);
    },
  };
}
