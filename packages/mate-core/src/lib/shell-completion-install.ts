import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../framework";

export type CompletionShell = "zsh" | "bash";

export const COMPLETION_SHELLS: readonly CompletionShell[] = ["zsh", "bash"];

export function isCompletionShell(value: string | undefined): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly (string | undefined)[]).includes(value);
}

export interface ShellEnvironment {
  home: string;
  /** The login shell, as `$SHELL` names it. */
  shell?: string;
  zdotdir?: string;
  platform: NodeJS.Platform;
}

export function currentShellEnvironment(): ShellEnvironment {
  return {
    home: os.homedir(),
    shell: process.env.SHELL,
    zdotdir: process.env.ZDOTDIR,
    platform: process.platform,
  };
}

/** The login shell when completion supports it, else null. */
export function loginShell(env: ShellEnvironment): CompletionShell | null {
  const name = env.shell ? path.basename(env.shell) : undefined;
  return isCompletionShell(name) ? name : null;
}

export function startupFile(shell: CompletionShell, env: ShellEnvironment): string {
  if (shell === "zsh") return path.join(env.zdotdir || env.home, ".zshrc");
  return path.join(env.home, env.platform === "darwin" ? ".bash_profile" : ".bashrc");
}

function managedStartupFiles(env: ShellEnvironment): string[] {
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

export function completionScriptPath(
  shell: CompletionShell,
  home: string,
  invocationName: string,
): string {
  return path.join(home, STATE_DIR, "completion", `${invocationName}.${shell}`);
}

const BLOCK_START = `# >>> ${FRAMEWORK_NAME} completion >>>`;
const BLOCK_END = `# <<< ${FRAMEWORK_NAME} completion <<<`;

function blockLines(shell: CompletionShell, invocationName: string): string[] {
  const script = `"$HOME/${STATE_DIR}/completion/${invocationName}.${shell}"`;
  return [BLOCK_START, `[ -f ${script} ] && . ${script}`, BLOCK_END];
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
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

export interface EnsuredCompletion {
  shell: CompletionShell;
  startupFile: string;
  /** False when the startup file was left as it was found. */
  edited: boolean;
}

/**
 * Writes the scripts under `~/.mate/completion` and, unless `editStartupFile` is false, ensures one
 * marked block that loads the login shell's script, in place of an existing one or appended. Null
 * when the login shell is unsupported.
 */
export async function ensureCompletion(
  env: ShellEnvironment,
  scripts: Readonly<Record<CompletionShell, string>>,
  invocationName: string,
  options: { editStartupFile?: boolean } = {},
): Promise<EnsuredCompletion | null> {
  const shell = loginShell(env);
  if (!shell) return null;
  for (const each of COMPLETION_SHELLS) {
    await writeAtomically(completionScriptPath(each, env.home, invocationName), scripts[each]);
  }
  const file = startupFile(shell, env);
  if (options.editStartupFile === false) return { shell, startupFile: file, edited: false };
  const current = (await readIfPresent(file)) ?? "";
  const { kept, at } = withoutBlocks(splitLines(current));
  const block = blockLines(shell, invocationName);
  const next = at < 0 ? [...kept, ...block] : [...kept.slice(0, at), ...block, ...kept.slice(at)];
  const content = `${next.join("\n")}\n`;
  if (content === current) return { shell, startupFile: file, edited: false };
  await writeAtomically(file, content);
  return { shell, startupFile: file, edited: true };
}

/** Removes the marked block from every startup file install manages, and the scripts. */
export async function removeCompletion(
  env: ShellEnvironment,
  invocationName: string,
): Promise<string[]> {
  const changed: string[] = [];
  for (const file of managedStartupFiles(env)) {
    const current = await readIfPresent(file);
    if (current === null) continue;
    const { kept, at } = withoutBlocks(splitLines(current));
    if (at < 0) continue;
    await writeAtomically(file, kept.length === 0 ? "" : `${kept.join("\n")}\n`);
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
