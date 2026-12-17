import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "./framework";

/**
 * Stable, install-independent paths to the installed Mate runtime assets.
 * Documents written into a Working Repository name these, never the
 * version-bound install path, so a reinstall or Node switch is repaired by the
 * next `mate` run instead of a re-wrap.
 */

/** `HOME` first, matching the companion Git state: an OpenCode service inherits the user's. */
export function mateHome(homeDir?: string): string {
  return path.join(homeDir || process.env.HOME || os.homedir(), `.${FRAMEWORK_NAME}`);
}

export function runtimeDirectoryPath(homeDir?: string): string {
  return path.join(mateHome(homeDir), "runtime");
}

export function runtimeOpenCodePluginRoot(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "opencode-plugin");
}

export function runtimeClaudePluginRoot(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "claude-plugin");
}

/** The Claude plugins of Mate's built-in Capabilities, one folder each. */
export function runtimeClaudeCapabilityPluginsRoot(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "claude-capability-plugins");
}

export function runtimeWrapperBinPath(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "wrappers", "bin");
}

export function runtimeMateBin(
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(
    runtimeDirectoryPath(homeDir),
    "bin",
    platform === "win32" ? `${FRAMEWORK_NAME}.cmd` : FRAMEWORK_NAME,
  );
}

/** The scripts that shell startup files load, named as each shell names its own. */
export function runtimeCompletionScript(
  shell: "bash" | "zsh" | "fish" | "powershell",
  homeDir?: string,
): string {
  const extension = shell === "powershell" ? "ps1" : shell;
  return path.join(runtimeDirectoryPath(homeDir), "completions", `${FRAMEWORK_NAME}.${extension}`);
}

export function runtimePiExtensionRoot(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "pi-extension");
}

/** The entry pi loads with `-e`, through the stable link. */
export function runtimePiExtensionEntry(homeDir?: string): string {
  return path.join(runtimePiExtensionRoot(homeDir), "index.ts");
}

/** Antigravity CLI's hook entries; a link to the installed package's `agy-hooks/`. */
export function runtimeAgyHooksRoot(homeDir?: string): string {
  return path.join(runtimeDirectoryPath(homeDir), "agy-hooks");
}

/** The `PreToolUse` guard a projected `.agents/hooks.json` runs, through the stable link. */
export function runtimeAgyGuardEntry(homeDir?: string): string {
  return path.join(runtimeAgyHooksRoot(homeDir), "guard.mjs");
}
