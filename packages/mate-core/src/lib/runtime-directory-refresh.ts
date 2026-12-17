import crypto from "node:crypto";
import { runtimesOfTrait } from "../runtime/agent-runtimes";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  runtimeDirectoryPath,
  runtimeClaudeCapabilityPluginsRoot,
  runtimeAgyHooksRoot,
  runtimeClaudePluginRoot,
  runtimeMateBin,
  runtimeOpenCodePluginRoot,
  runtimePiExtensionRoot,
  runtimeWrapperBinPath,
} from "../runtime/runtime-directory";
import { writeAtomic } from "../runtime/write-atomic";
import { realLinkTarget, realOrResolved } from "./fs-utils";
import {
  getClaudeCapabilityPluginsRoot,
  getAgyHooksRoot,
  getClaudePluginRoot,
  getOpenCodePluginRoot,
  getPiExtensionRoot,
  getWrapperBinPath,
} from "./package-paths";

export interface RuntimeDirectoryTargets {
  pluginRoot: string;
  claudePluginRoot: string;
  claudeCapabilityPluginsRoot: string;
  /** Antigravity CLI's hook entries; absent targets leave the link as it is. */
  agyHooksRoot?: string;
  piExtensionRoot: string;
  /** The resolved `wrappers/bin`; its parent is what the `wrappers` link names. */
  wrapperBinPath: string;
  /** The interpreter running this CLI, written into the launcher. */
  execPath: string;
  cliEntry: string;
  /** Shell completion scripts as path and content; absent targets leave the files as they are. */
  completionScripts?: readonly { file: string; content: string }[];
}

export interface RuntimeDirectoryRefresh {
  /** Entries rewritten by this run, relative to the runtime directory. */
  changed: string[];
}

/**
 * `process.execPath` is the resolved, often versioned, binary (Homebrew's
 * `Cellar/bun/<version>/bin/bun`), which an upgrade deletes. A `PATH` entry of
 * the same name that is a link to it survives the upgrade; without one the
 * resolved path is all there is.
 */
export function stableInterpreterPath(
  execPath: string,
  pathValue: string | undefined = process.env.PATH,
): string {
  let real: string;
  try {
    real = fsSync.realpathSync(execPath);
  } catch {
    return execPath;
  }
  const name = path.basename(execPath);
  for (const dir of (pathValue ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (candidate === real) continue;
    try {
      if (fsSync.realpathSync(candidate) === real) return candidate;
    } catch {
      /* not on this PATH entry */
    }
  }
  return execPath;
}

export function currentRuntimeDirectoryTargets(): RuntimeDirectoryTargets {
  return {
    pluginRoot: getOpenCodePluginRoot(),
    claudePluginRoot: getClaudePluginRoot(),
    claudeCapabilityPluginsRoot: getClaudeCapabilityPluginsRoot(),
    agyHooksRoot: getAgyHooksRoot(),
    piExtensionRoot: getPiExtensionRoot(),
    wrapperBinPath: getWrapperBinPath(),
    execPath: stableInterpreterPath(process.execPath),
    cliEntry: path.resolve(process.argv[1] ?? ""),
  };
}

/** The link's {@link realLinkTarget}; `""` when not a link, `null` when absent. */
async function readLinkTarget(linkPath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(linkPath);
    if (!stat.isSymbolicLink()) return "";
    return await realLinkTarget(linkPath, await fs.readlink(linkPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Junctions on Windows need no admin rights or Developer Mode. On POSIX a
 * sibling link renamed over the old one keeps concurrent runs from ever seeing
 * the entry missing.
 */
async function pointLink(linkPath: string, target: string): Promise<boolean> {
  const [current, wanted] = await Promise.all([readLinkTarget(linkPath), realOrResolved(target)]);
  if (current === wanted) return false;
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  if (process.platform === "win32") {
    await fs.rm(linkPath, { recursive: true, force: true });
    await fs.symlink(target, linkPath, "junction");
    return true;
  }
  /** A rename cannot replace a real directory or file. */
  if (current === "") await fs.rm(linkPath, { recursive: true, force: true });
  const tempPath = `${linkPath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.symlink(target, tempPath, "dir");
    await fs.rename(tempPath, linkPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function launcherContent(targets: RuntimeDirectoryTargets, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `@echo off\r\n"${targets.execPath}" "${targets.cliEntry}" %*\r\n`;
  }
  return `#!/bin/sh\nexec ${shellQuote(targets.execPath)} ${shellQuote(targets.cliEntry)} "$@"\n`;
}

async function writeLauncher(
  launcherPath: string,
  targets: RuntimeDirectoryTargets,
): Promise<boolean> {
  return writeChanged(launcherPath, launcherContent(targets, process.platform), 0o755);
}

async function writeChanged(file: string, next: string, mode?: number): Promise<boolean> {
  const existing = await fs.readFile(file, "utf8").catch(() => null);
  if (existing === next) return false;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeAtomic(file, next, mode);
  return true;
}

/**
 * pi's loader resolves a relative import against the extension path as given,
 * so a symlinked entry cannot reach `../src`. The runtime entry is a real
 * one-line file that imports the installed extension by absolute path.
 */
function piShimContent(targets: RuntimeDirectoryTargets): string {
  return `export { default } from ${JSON.stringify(path.join(targets.piExtensionRoot, "index.ts"))};\n`;
}

async function writePiShim(folderPath: string, targets: RuntimeDirectoryTargets): Promise<boolean> {
  const shimPath = path.join(folderPath, "index.ts");
  const next = piShimContent(targets);
  const stat = await fs.lstat(folderPath).catch(() => null);
  const isRealFolder = stat?.isDirectory() === true;
  if (isRealFolder && (await fs.readFile(shimPath, "utf8").catch(() => null)) === next) {
    return false;
  }
  /** An earlier release linked the folder; writing through it would overwrite the install. */
  if (stat && !isRealFolder) await fs.rm(folderPath, { recursive: true, force: true });
  await fs.mkdir(folderPath, { recursive: true });
  await writeAtomic(shimPath, next);
  return true;
}

/** Re-points or rewrites only the entries whose target differs from `targets`. */
export async function refreshRuntimeDirectory(
  targets: RuntimeDirectoryTargets = currentRuntimeDirectoryTargets(),
  homeDir?: string,
): Promise<RuntimeDirectoryRefresh> {
  const root = runtimeDirectoryPath(homeDir);
  const launcherPath = runtimeMateBin(homeDir);
  const changed: string[] = [];
  if (await pointLink(runtimeOpenCodePluginRoot(homeDir), targets.pluginRoot)) {
    changed.push("opencode-plugin");
  }
  if (await pointLink(runtimeClaudePluginRoot(homeDir), targets.claudePluginRoot)) {
    changed.push("claude-plugin");
  }
  if (
    await pointLink(
      runtimeClaudeCapabilityPluginsRoot(homeDir),
      targets.claudeCapabilityPluginsRoot,
    )
  ) {
    changed.push("claude-capability-plugins");
  }
  if (
    targets.agyHooksRoot &&
    (await pointLink(runtimeAgyHooksRoot(homeDir), targets.agyHooksRoot))
  ) {
    changed.push("agy-hooks");
  }
  if (await writePiShim(runtimePiExtensionRoot(homeDir), targets)) {
    changed.push("pi-extension/index.ts");
  }
  const wrappersLink = path.dirname(runtimeWrapperBinPath(homeDir));
  if (await pointLink(wrappersLink, path.dirname(targets.wrapperBinPath))) {
    changed.push("wrappers");
  }
  const entryName = (file: string) => path.relative(root, file).split(path.sep).join("/");
  if (await writeLauncher(launcherPath, targets)) changed.push(entryName(launcherPath));
  for (const { file, content } of targets.completionScripts ?? []) {
    if (await writeChanged(file, content)) changed.push(entryName(file));
  }
  return { changed };
}

/** Commands whose output names runtime-directory paths cannot run without it. */
const RUNTIME_DIRECTORY_COMMANDS = new Set<string>([
  "wrap",
  "session",
  "completion",
  ...runtimesOfTrait("runtimeDirectory"),
]);

function runtimeDirectoryRequired(command: string | undefined): boolean {
  return command !== undefined && RUNTIME_DIRECTORY_COMMANDS.has(command);
}

export interface RuntimeDirectoryProblem {
  message: string;
  /** The command writes or consumes runtime-directory paths, so it cannot run. */
  fatal: boolean;
}

/** Startup refresh: what went wrong, for the caller to print. */
export async function ensureRuntimeDirectory(
  command: string | undefined,
  refresh: () => Promise<RuntimeDirectoryRefresh> = () => refreshRuntimeDirectory(),
): Promise<RuntimeDirectoryProblem | undefined> {
  try {
    await refresh();
    return undefined;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      message: `failed to update ${runtimeDirectoryPath()}: ${detail}`,
      fatal: runtimeDirectoryRequired(command),
    };
  }
}
