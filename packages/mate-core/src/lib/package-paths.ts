import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { getActiveDistribution } from "../distribution";

const require = createRequire(import.meta.url);

function resolveAsset(relative: string, bundled: string): string {
  for (const root of getActiveDistribution().config.assetRoots ?? []) {
    const candidate = path.join(root, relative);
    if (fs.existsSync(candidate)) return candidate;
  }
  return bundled;
}

/**
 * Resolved wrapper directory: a distribution asset root that ships
 * `wrappers/bin` wins over core's bundled default.
 */
export function getWrapperBinPath(): string {
  return resolveAsset(
    path.join("wrappers", "bin"),
    path.resolve(import.meta.dirname, "../../wrappers/bin"),
  );
}

function canonicalDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * `pathValue` without Mate's wrapper directories (this install's and the
 * launch's `MATE_WRAPPER_BIN_PATH`). A wrapper only forwards to the real CLI,
 * so finding it on PATH says nothing about whether the tool is installed.
 */
export function withoutMateWrapperDirs(
  pathValue: string,
  wrapperDirs: string[] = [getWrapperBinPath(), process.env.MATE_WRAPPER_BIN_PATH ?? ""],
): string {
  const excluded = new Set(wrapperDirs.filter(Boolean).map(canonicalDir));
  return pathValue
    .split(path.delimiter)
    .filter((dir) => !dir || !excluded.has(canonicalDir(dir)))
    .join(path.delimiter);
}

/**
 * Resolved bundled Claude plugin root: a distribution asset root that ships
 * `claude-plugin/` wins over core's bundled default. Loaded per managed
 * launch via `claude --plugin-dir`, so hooks always match the installed
 * mate-core version.
 */
export function getClaudePluginRoot(): string {
  return resolveAsset("claude-plugin", path.resolve(import.meta.dirname, "../../claude-plugin"));
}

/** mate-core's folder of the Claude plugins its built-in Capabilities contribute. */
export function getClaudeCapabilityPluginsRoot(): string {
  return path.resolve(import.meta.dirname, "../../claude-capability-plugins");
}

/**
 * The `name` in the bundled Claude plugin's manifest. Claude Code identifies a
 * plugin by its name, so a contributed folder using this one could take the
 * place of Mate's plugin and its guardrail hooks.
 */
export const MATE_CLAUDE_PLUGIN_NAME = "mate-claude-plugin";

const CLAUDE_PLUGIN_HOOK_SHIMS = [
  "validate-artifact-path.mjs",
  "session-banner.mjs",
  "session-guidance.mjs",
  "companion-instructions.mjs",
] as const;

/**
 * Verify the bundled Claude plugin assets exist. Throws naming the missing
 * assets; managed launches must not start without the artifact-path guard.
 */
export function validateClaudePluginAssets(pluginRoot = getClaudePluginRoot()): void {
  const expected = [
    path.join(".claude-plugin", "plugin.json"),
    path.join("hooks", "hooks.json"),
    path.join("hooks", "ts-loader.mjs"),
    ...CLAUDE_PLUGIN_HOOK_SHIMS.map((shim) => path.join("hooks", shim)),
  ];
  const missing = expected.filter((asset) => !fs.existsSync(path.join(pluginRoot, asset)));
  if (missing.length > 0) {
    throw new Error(`bundled Claude plugin at ${pluginRoot} is missing: ${missing.join(", ")}`);
  }
}

/**
 * Resolved bundled OpenCode plugin root: a distribution asset root that ships
 * `opencode-plugin/` wins over core's bundled default. Machine-local, so it
 * reaches OpenCode only through the launch overlay and the git-excluded
 * projection, never a committed config.
 */
export function getOpenCodePluginRoot(): string {
  return resolveAsset(
    "opencode-plugin",
    path.resolve(import.meta.dirname, "../../opencode-plugin"),
  );
}

/** Root entries OpenCode resolves for a plugin referenced by directory path. */
const OPENCODE_PLUGIN_ENTRIES = ["server.ts", "tui.tsx"] as const;

/**
 * Verify the bundled OpenCode plugin entries exist. Throws naming the missing
 * entries; `companion setup` cannot restore package files, so the fix is a reinstall.
 */
export function validateOpenCodePluginAssets(pluginRoot = getOpenCodePluginRoot()): void {
  const missing = OPENCODE_PLUGIN_ENTRIES.filter(
    (entry) => !fs.existsSync(path.join(pluginRoot, entry)),
  );
  if (missing.length > 0) {
    throw new Error(
      `bundled OpenCode plugin at ${pluginRoot} is missing: ${missing.join(", ")}. Reinstall Mate to restore it.`,
    );
  }
}

/** Resolved triage playbook: a distribution asset root's `templates/triage/PLAYBOOK.md` wins. */
export function getTriagePlaybookPath(): string {
  const relative = path.join("templates", "triage", "PLAYBOOK.md");
  return resolveAsset(relative, path.resolve(import.meta.dirname, "..", relative));
}

export function getReactDoctorBinPath(): string {
  try {
    const entryPath = require.resolve("react-doctor");
    return path.resolve(path.dirname(entryPath), "../bin/react-doctor.js");
  } catch {
    return path.resolve(import.meta.dirname, "../../node_modules/.bin/react-doctor");
  }
}

/**
 * Resolved bundled pi extension root: a distribution asset root that ships
 * `pi-extension/` wins over core's bundled default. pi loads it by path through
 * the runtime directory, never from this install-bound location.
 */
export function getPiExtensionRoot(): string {
  for (const root of getActiveDistribution().config.assetRoots ?? []) {
    const candidate = path.join(root, "pi-extension");
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(import.meta.dirname, "../../pi-extension");
}

/**
 * The installed `agy-hooks/` folder. Never an asset-root override: its shim loads
 * `../claude-plugin` and `../src` from the same package.
 */
export function getAgyHooksRoot(): string {
  return path.resolve(import.meta.dirname, "../../agy-hooks");
}

/** The entries Antigravity CLI's projected hooks run. */
const AGY_HOOK_ENTRIES = ["guard.mjs"] as const;

/** Verify the bundled Antigravity CLI hook entries exist; the fix is a reinstall. */
export function validateAgyHookAssets(agyHooksRoot = getAgyHooksRoot()): void {
  const missing = AGY_HOOK_ENTRIES.filter(
    (entry) => !fs.existsSync(path.join(agyHooksRoot, entry)),
  );
  if (missing.length > 0) {
    throw new Error(
      `bundled Antigravity CLI hooks at ${agyHooksRoot} are missing: ${missing.join(", ")}. Reinstall Mate to restore them.`,
    );
  }
}

/** The entry pi is pointed at with `-e`. */
const PI_EXTENSION_ENTRIES = ["index.ts"] as const;

/**
 * Verify the bundled pi extension entry exists. Throws naming the missing
 * entries; `companion setup` cannot restore package files, so the fix is a reinstall.
 */
export function validatePiExtensionAssets(piExtensionRoot = getPiExtensionRoot()): void {
  const missing = PI_EXTENSION_ENTRIES.filter(
    (entry) => !fs.existsSync(path.join(piExtensionRoot, entry)),
  );
  if (missing.length > 0) {
    throw new Error(
      `bundled pi extension at ${piExtensionRoot} is missing: ${missing.join(", ")}. Reinstall Mate to restore it.`,
    );
  }
}
