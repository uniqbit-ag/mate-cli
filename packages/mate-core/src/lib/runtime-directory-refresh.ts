import crypto from "node:crypto";
import { runtimesOfTrait } from "../runtime/agent-runtimes";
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
import { errorMessage } from "../runtime/error-message";
import { errnoCode } from "../runtime/errno";
import { realpathSync } from "../runtime/real-path";
import { slashPath } from "../runtime/slash-path";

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
    real = realpathSync(execPath);
  } catch {
    return execPath;
  }
  const name = path.basename(execPath);
  for (const dir of (pathValue ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (candidate === real) continue;
    try {
      if (realpathSync(candidate) === real) return candidate;
    } catch {}
  }
  return execPath;
}

function currentRuntimeDirectoryTargets(): RuntimeDirectoryTargets {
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

type LinkEntry = { kind: "absent" } | { kind: "notLink" } | { kind: "link"; target: string };

async function readLinkTarget(linkPath: string): Promise<LinkEntry> {
  try {
    const stat = await fs.lstat(linkPath);
    if (!stat.isSymbolicLink()) return { kind: "notLink" };
    return { kind: "link", target: await realLinkTarget(linkPath, await fs.readlink(linkPath)) };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "absent" };
    throw error;
  }
}

/** Junctions on Windows need no admin rights or Developer Mode. */
async function pointLink(linkPath: string, target: string): Promise<boolean> {
  const [current, wanted] = await Promise.all([readLinkTarget(linkPath), realOrResolved(target)]);
  if (current.kind === "link" && current.target === wanted) return false;
  await fs.mkdir(path.dirname(linkPath), { recursive: true });
  if (process.platform === "win32") {
    await fs.rm(linkPath, { recursive: true, force: true });
    await fs.symlink(target, linkPath, "junction");
    return true;
  }
  if (current.kind === "notLink") await fs.rm(linkPath, { recursive: true, force: true });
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

const NON_ASCII = /[\u0080-\uffff]/;

/** A batch file reads `%%` as one `%`. */
function batchLiteral(value: string): string {
  return value.replaceAll("%", "%%");
}

/**
 * cmd.exe reads a batch file in the console's code page, not UTF-8, so a path with a character
 * outside ASCII, as under a user folder such as `Jörg`, is named from the launcher's own folder.
 */
function batchPath(target: string, launcherFolder: string): string {
  if (!NON_ASCII.test(target)) return batchLiteral(target);
  const relative = path.win32.relative(launcherFolder, target);
  if (NON_ASCII.test(relative) || path.win32.isAbsolute(relative)) return batchLiteral(target);
  return `%~dp0${batchLiteral(relative)}`;
}

function windowsLauncherContent(targets: RuntimeDirectoryTargets, launcherPath: string): string {
  const folder = path.win32.dirname(launcherPath);
  const run = `"${batchPath(targets.execPath, folder)}" "${batchPath(targets.cliEntry, folder)}" %*`;
  if (!NON_ASCII.test(run)) return `@echo off\r\n${run}\r\n`;
  // A path outside the launcher's drive or folder tree keeps its characters only in UTF-8; the
  // caller's console code page comes back afterwards, as `chcp` prints it: `…: 850` or `…: 850.`.
  return [
    "@echo off",
    "setlocal",
    `for /f "tokens=2 delims=:" %%c in ('chcp 2^>nul') do set "mate_codepage=%%c"`,
    `if defined mate_codepage set "mate_codepage=%mate_codepage:.=%"`,
    "chcp 65001 >nul 2>&1",
    run,
    `set "mate_exit=%ERRORLEVEL%"`,
    "if defined mate_codepage chcp %mate_codepage% >nul 2>&1",
    "exit /b %mate_exit%",
    "",
  ].join("\r\n");
}

export function launcherContent(
  targets: RuntimeDirectoryTargets,
  launcherPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return windowsLauncherContent(targets, launcherPath);
  return `#!/bin/sh\nexec ${shellQuote(targets.execPath)} ${shellQuote(targets.cliEntry)} "$@"\n`;
}

async function writeLauncher(
  launcherPath: string,
  targets: RuntimeDirectoryTargets,
): Promise<boolean> {
  const next = launcherContent(targets, launcherPath);
  const existing = await fs.readFile(launcherPath, "utf8").catch(() => null);
  if (existing === next) return false;
  await fs.mkdir(path.dirname(launcherPath), { recursive: true });
  await writeAtomic(launcherPath, next, 0o755);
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
  const linkedByEarlierRelease = stat !== null && !isRealFolder;
  if (linkedByEarlierRelease) await fs.rm(folderPath, { recursive: true, force: true });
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
  if (await writeLauncher(launcherPath, targets)) {
    changed.push(slashPath(path.relative(root, launcherPath)));
  }
  return { changed };
}

const RUNTIME_DIRECTORY_COMMANDS = new Set<string>([
  "wrap",
  "session",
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
    const detail = errorMessage(error);
    return {
      message: `failed to update ${runtimeDirectoryPath()}: ${detail}`,
      fatal: runtimeDirectoryRequired(command),
    };
  }
}
