import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";

import { workspaceDocumentPath } from "./projection-entries";
import { project } from "./working-repo-projection";

type SpawnLike = typeof spawn;

const CURSOR_FALLBACK_PATHS = [
  "/usr/local/bin/cursor",
  `${process.env.HOME}/.cursor/bin/cursor`,
  "/opt/homebrew/bin/cursor",
];

function isCursorSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const termProgram = env.TERM_PROGRAM?.toLowerCase() ?? "";
  const bundleId = env.__CFBundleIdentifier ?? "";
  return (
    termProgram === "cursor" || bundleId.startsWith("com.todesktop") || Boolean(env.CURSOR_TRACE_ID)
  );
}

function isVsCodeSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const termProgram = env.TERM_PROGRAM?.toLowerCase() ?? "";
  const bundleId = env.__CFBundleIdentifier ?? "";
  return (
    termProgram === "vscode" ||
    bundleId.startsWith("com.microsoft.VSCode") ||
    Boolean(env.VSCODE_IPC_HOOK)
  );
}

export function detectInvokingEditorCli(
  env: NodeJS.ProcessEnv = process.env,
): "code" | "cursor" | null {
  if (isCursorSession(env)) return "cursor";
  if (isVsCodeSession(env)) return "code";
  return null;
}

export function getPreferredEditorCli(env: NodeJS.ProcessEnv = process.env): "code" | "cursor" {
  return detectInvokingEditorCli(env) ?? "code";
}

type RunCommand = (command: string, args: string[]) => string;

const runCommand: RunCommand = (command, args) =>
  execFileSync(command, args, { stdio: ["ignore", "pipe", "ignore"] }).toString();

/**
 * On Windows, `where.exe` gives native paths (Git Bash `which` gives `/c/...`) and the
 * extensionless match is the WSL shell script, so only a `.cmd`/`.exe`/`.bat` counts.
 */
export function resolveEditorBinary(
  cli: string,
  platform: NodeJS.Platform = process.platform,
  run: RunCommand = runCommand,
): string | null {
  try {
    if (platform === "win32") {
      const lines = run("where.exe", [cli]).split(/\r?\n/);
      return (
        lines.map((line) => line.trim()).find((line) => /\.(cmd|exe|bat)$/i.test(line)) ?? null
      );
    }
    return run("which", [cli]).trim();
  } catch {
    if (cli === "cursor" && platform !== "win32") {
      for (const candidate of CURSOR_FALLBACK_PATHS) {
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
}

/**
 * Node starts a `.cmd`/`.bat` only through a shell (CVE-2024-27980) and joins shell
 * arguments unquoted, so the Windows launcher becomes one quoted command line.
 */
export function editorInvocation(
  binary: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: boolean } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(binary)) {
    return { command: binary, args, shell: false };
  }
  return { command: [binary, ...args].map((part) => `"${part}"`).join(" "), args: [], shell: true };
}

function resolveEditorCli(cli: string): { cli: string; binary: string } | null {
  const candidates = cli === "code" ? ["code", "code-insiders"] : [cli];
  for (const candidate of candidates) {
    const binary = resolveEditorBinary(candidate);
    if (binary) return { cli: candidate, binary };
  }
  return null;
}

/** The Projection Root owns the path; this is the editor's name for it. */
export const editorWorkspacePath = workspaceDocumentPath;

/**
 * Merges the working repository and each companion, in the given order, into
 * `.mate/<repo>.mate.code-workspace` and returns its path, or the error that
 * left the document unchanged. Backs `openEditorWorkspace`.
 */
export async function prepareEditorWorkspace(
  companionPaths: string[],
  repoPath: string,
): Promise<{ workspacePath: string; error?: Error }> {
  const { outcomes } = await project("workspace", {
    repoPath,
    workspaceCompanionPaths: companionPaths,
  });
  const failure = outcomes.find(
    (outcome) => outcome.id === "workspace-document" && outcome.state === "failed",
  );
  return {
    workspacePath: workspaceDocumentPath(repoPath),
    error: failure ? (failure.error ?? new Error("workspace document write failed")) : undefined,
  };
}

/**
 * Updates the workspace document, then opens it in the editor (`<cli> <file>`)
 * so its settings apply. Returns `false` when the editor CLI is missing, the
 * document could not be updated, or the editor process failed to start.
 */
export async function openEditorWorkspace(
  companionPaths: string[],
  repoPath: string,
  cli = "code",
  spawnProcess: SpawnLike = spawn,
): Promise<boolean> {
  const resolved = resolveEditorCli(cli);
  if (!resolved) {
    process.stderr.write(`mate: warning: ${cli} CLI not found on PATH; skipping workspace open.\n`);
    process.stderr.write(
      `mate: run "Install '${cli}' command in PATH" from the Command Palette to enable this.\n`,
    );
    return false;
  }

  const { workspacePath, error } = await prepareEditorWorkspace(companionPaths, repoPath);
  if (error) {
    process.stderr.write(`mate: warning: ${workspacePath}: ${error.message}\n`);
    return false;
  }

  const invocation = editorInvocation(resolved.binary, [workspacePath]);
  const child = spawnProcess(invocation.command, invocation.args, {
    stdio: "ignore",
    detached: true,
    ...(invocation.shell ? { shell: true, windowsHide: true } : {}),
  });
  const started = await new Promise<boolean>((resolve) => {
    child.once("spawn", () => resolve(true));
    child.once("error", (spawnError) => {
      process.stderr.write(
        `mate: warning: failed to open the workspace in ${cli}: ${spawnError.message}\n`,
      );
      resolve(false);
    });
  });
  child.unref();
  return started;
}
