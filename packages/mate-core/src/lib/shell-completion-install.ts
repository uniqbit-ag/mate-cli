import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../framework";
import { resolveCommandOnPath } from "../tools/setup/utils";

export type CompletionShell = "zsh" | "bash" | "powershell";

export const COMPLETION_SHELLS: readonly CompletionShell[] = ["zsh", "bash", "powershell"];

export function isCompletionShell(value: string | undefined): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly (string | undefined)[]).includes(value);
}

/** What a PowerShell reports about itself: `$PROFILE.CurrentUserCurrentHost` and `Get-ExecutionPolicy`. */
export interface PowerShellProfile {
  profile: string;
  policy: string;
}

/** Asks the PowerShell at `executable`; null when it does not answer. */
export type PowerShellProbe = (executable: string) => Promise<PowerShellProfile | null>;

export interface ShellEnvironment {
  home: string;
  /** The login shell, as `$SHELL` names it. */
  shell?: string;
  zdotdir?: string;
  platform: NodeJS.Platform;
  /** `PATH`, searched for PowerShell on Windows. */
  path?: string;
  probe?: PowerShellProbe;
}

const PROBE_TIMEOUT_MS = 10_000;

const probePowerShell: PowerShellProbe = (executable) =>
  new Promise((resolve) => {
    execFile(
      executable,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$PROFILE.CurrentUserCurrentHost; Get-ExecutionPolicy",
      ],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null);
        const [profile, policy] = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        resolve(profile && policy ? { profile, policy } : null);
      },
    );
  });

export function currentShellEnvironment(): ShellEnvironment {
  return {
    home: os.homedir(),
    shell: process.env.SHELL,
    zdotdir: process.env.ZDOTDIR,
    platform: process.platform,
    path: process.env.PATH,
  };
}

/** The login shell when it is zsh or bash, else null. */
export function loginShell(env: ShellEnvironment): "zsh" | "bash" | null {
  const name = env.shell ? path.basename(env.shell).replace(/\.exe$/i, "") : undefined;
  return name === "zsh" || name === "bash" ? name : null;
}

export interface PowerShellHost {
  name: "pwsh" | "powershell";
  executable: string;
}

/** PowerShell 7 and Windows PowerShell found on `PATH`; none off Windows. */
export function powershellHosts(env: ShellEnvironment): PowerShellHost[] {
  if (env.platform !== "win32") return [];
  return (["pwsh", "powershell"] as const).flatMap((name) => {
    const executable = resolveCommandOnPath(`${name}.exe`, env.path ?? "");
    return executable ? [{ name, executable }] : [];
  });
}

/** Whether install has a shell to set completion up for. */
export function hasCompletionTarget(env: ShellEnvironment): boolean {
  return loginShell(env) !== null || powershellHosts(env).length > 0;
}

export function startupFile(shell: "zsh" | "bash", env: ShellEnvironment): string {
  if (shell === "zsh") return path.join(env.zdotdir || env.home, ".zshrc");
  return path.join(env.home, env.platform === "darwin" ? ".bash_profile" : ".bashrc");
}

function posixStartupFiles(env: ShellEnvironment): string[] {
  return [
    ...new Set([
      startupFile("zsh", env),
      path.join(env.home, ".zshrc"),
      path.join(env.home, ".bashrc"),
      path.join(env.home, ".bash_profile"),
    ]),
  ];
}

const STATE_DIR = `.${FRAMEWORK_NAME}`;
const SCRIPT_EXTENSION: Record<CompletionShell, string> = {
  zsh: "zsh",
  bash: "bash",
  powershell: "ps1",
};

export function completionScriptPath(
  shell: CompletionShell,
  home: string,
  invocationName: string,
): string {
  return path.join(home, STATE_DIR, "completion", `${invocationName}.${SCRIPT_EXTENSION[shell]}`);
}

const BLOCK_START = `# >>> ${FRAMEWORK_NAME} completion >>>`;
const BLOCK_END = `# <<< ${FRAMEWORK_NAME} completion <<<`;

function blockLines(shell: CompletionShell, invocationName: string): string[] {
  const file = `${invocationName}.${SCRIPT_EXTENSION[shell]}`;
  const load =
    shell === "powershell"
      ? `if (Test-Path "$HOME\\${STATE_DIR}\\completion\\${file}") { . "$HOME\\${STATE_DIR}\\completion\\${file}" }`
      : `[ -f "$HOME/${STATE_DIR}/completion/${file}" ] && . "$HOME/${STATE_DIR}/completion/${file}"`;
  return [BLOCK_START, load, BLOCK_END];
}

/** The lines without any marked block, and the index where the first one started. */
function withoutBlocks(lines: readonly string[]): { kept: string[]; at: number } {
  const kept: string[] = [];
  let at = -1;
  let inside = false;
  for (const line of lines) {
    if (!inside && line === BLOCK_START) {
      inside = true;
      if (at < 0) at = kept.length;
      continue;
    }
    if (inside) {
      if (line === BLOCK_END) inside = false;
      continue;
    }
    kept.push(line);
  }
  return { kept, at };
}

interface TextFile {
  bom: string;
  eol: "\n" | "\r\n";
  lines: string[];
}

const BOM = "﻿";

function parseText(text: string): TextFile {
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = text.slice(bom.length);
  const eol = /\r\n/.test(body) ? "\r\n" : "\n";
  if (body === "") return { bom, eol, lines: [] };
  const trimmed = body.endsWith("\n") ? body.replace(/\r?\n$/, "") : body;
  return { bom, eol, lines: trimmed.split(/\r?\n/) };
}

function renderText({ bom, eol, lines }: TextFile): string {
  return lines.length === 0 ? bom : `${bom}${lines.join(eol)}${eol}`;
}

/** How a new startup file starts: PowerShell profiles as CRLF with a UTF-8 BOM. */
function newFile(shell: CompletionShell): TextFile {
  return shell === "powershell"
    ? { bom: BOM, eol: "\r\n", lines: [] }
    : { bom: "", eol: "\n", lines: [] };
}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function resolvedTarget(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch {
    return file;
  }
}

const RENAME_ATTEMPTS = 3;
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);

/** On Windows an editor or virus scanner can hold the target for a moment. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= RENAME_ATTEMPTS || !LOCKED.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/** Replaces `file` through a temporary file and a rename, keeping its mode. */
async function writeAtomically(file: string, content: string): Promise<void> {
  const target = await resolvedTarget(file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const mode = await fs.stat(target).then(
    (stats) => stats.mode & 0o7777,
    () => undefined,
  );
  const temporary = `${target}.${FRAMEWORK_NAME}-${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, content, mode === undefined ? {} : { mode });
    if (mode !== undefined) await fs.chmod(temporary, mode);
    await renameWithRetry(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

export interface CompletionTarget {
  shell: CompletionShell;
  startupFile: string;
  /** The PowerShell that reported this profile. */
  host?: PowerShellHost["name"];
  policy?: string;
}

/**
 * The login shell's startup file and, on Windows, the profile of each PowerShell on `PATH`.
 * `unreached` names each PowerShell that did not answer the probe.
 */
export async function completionTargets(
  env: ShellEnvironment,
): Promise<{ targets: CompletionTarget[]; unreached: PowerShellHost["name"][] }> {
  const targets: CompletionTarget[] = [];
  const unreached: PowerShellHost["name"][] = [];
  const shell = loginShell(env);
  if (shell) targets.push({ shell, startupFile: startupFile(shell, env) });
  const probe = env.probe ?? probePowerShell;
  for (const host of powershellHosts(env)) {
    const answer = await probe(host.executable);
    if (answer) {
      targets.push({
        shell: "powershell",
        startupFile: answer.profile,
        host: host.name,
        policy: answer.policy,
      });
    } else {
      unreached.push(host.name);
    }
  }
  return { targets, unreached };
}

/** True for a policy under which a profile does not load an unsigned script. */
export function blocksProfileScripts(policy: string | undefined): boolean {
  return policy !== undefined && /^(restricted|allsigned)$/i.test(policy);
}

export async function writeCompletionScripts(
  env: ShellEnvironment,
  scripts: Readonly<Record<CompletionShell, string>>,
  invocationName: string,
): Promise<void> {
  for (const shell of COMPLETION_SHELLS) {
    await writeAtomically(completionScriptPath(shell, env.home, invocationName), scripts[shell]);
  }
}

export type TargetOutcome =
  | { status: "loaded" | "not-loaded"; target: CompletionTarget }
  | { status: "failed"; target: CompletionTarget; error: string };

/**
 * Ensures one marked block in the target's file, in place of an existing one or appended, keeping
 * the file's line endings and BOM. With `editStartupFile` false it only reports whether the block
 * is there. A failed write is an outcome, not a throw.
 */
export async function ensureCompletionBlock(
  target: CompletionTarget,
  invocationName: string,
  options: { editStartupFile?: boolean } = {},
): Promise<TargetOutcome> {
  try {
    const current = await readIfPresent(target.startupFile);
    const parsed = current === null ? newFile(target.shell) : parseText(current);
    const { kept, at } = withoutBlocks(parsed.lines);
    if (options.editStartupFile === false) {
      return { status: at >= 0 ? "loaded" : "not-loaded", target };
    }
    const block = blockLines(target.shell, invocationName);
    const lines =
      at < 0 ? [...kept, ...block] : [...kept.slice(0, at), ...block, ...kept.slice(at)];
    const content = renderText({ ...parsed, lines });
    if (content !== current) await writeAtomically(target.startupFile, content);
    return { status: "loaded", target };
  } catch (error) {
    return { status: "failed", target, error: (error as Error).message };
  }
}

/**
 * Removes the marked block from every startup file and PowerShell profile install manages, and
 * the scripts. Returns the files it changed.
 */
export async function removeCompletion(
  env: ShellEnvironment,
  invocationName: string,
): Promise<string[]> {
  const { targets } = await completionTargets(env);
  const files = [
    ...new Set([
      ...posixStartupFiles(env),
      ...targets.filter((target) => target.shell === "powershell").map((t) => t.startupFile),
    ]),
  ];
  const changed: string[] = [];
  for (const file of files) {
    const current = await readIfPresent(file);
    if (current === null) continue;
    const parsed = parseText(current);
    const { kept, at } = withoutBlocks(parsed.lines);
    if (at < 0) continue;
    await writeAtomically(file, renderText({ ...parsed, lines: kept }));
    changed.push(file);
  }
  for (const shell of COMPLETION_SHELLS) {
    await fs.rm(completionScriptPath(shell, env.home, invocationName), { force: true });
  }
  await fs
    .rmdir(path.dirname(completionScriptPath("zsh", env.home, invocationName)))
    .catch(() => {});
  return changed;
}
