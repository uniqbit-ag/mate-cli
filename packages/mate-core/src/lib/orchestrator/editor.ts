import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

import { launcherInvocation } from "../../runtime/session-prepare-runner";
import { workspaceDocumentPath } from "./projection-entries";
import { project } from "./working-repo-projection";
import { errorMessage } from "../../runtime/error-message";
import { withoutCurrentFolderGuard } from "../../runtime/windows-programs";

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

/**
 * Not `which` (Git Bash gives `/c/...` and the extensionless WSL script) nor `where.exe`
 * (searches the cwd first, pipes non-UTF-8 output); only absolute PATH entries count.
 */
export function findWindowsLauncher(
  cli: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  for (const entry of (key ? (env[key] ?? "") : "").split(";")) {
    const dir = entry.replaceAll('"', "").trim();
    if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(dir)) continue;
    for (const extension of [".cmd", ".exe", ".bat"]) {
      const candidate = win32.join(dir, cli + extension);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveEditorBinary(cli: string): string | null {
  if (process.platform === "win32") return findWindowsLauncher(cli);
  try {
    return execFileSync("which", [cli], {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    if (cli === "cursor") {
      for (const candidate of CURSOR_FALLBACK_PATHS) {
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
}

function resolveEditorCli(cli: string): { cli: string; binary: string } | null {
  const candidates = cli === "code" ? ["code", "code-insiders"] : [cli];
  for (const candidate of candidates) {
    const binary = resolveEditorBinary(candidate);
    if (binary) return { cli: candidate, binary };
  }
  return null;
}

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
  warn: (message: string) => void = (message) =>
    process.stderr.write(`mate: warning: ${message}\n`),
): Promise<boolean> {
  const resolved = resolveEditorCli(cli);
  if (!resolved) {
    warn(`${cli} CLI not found on PATH; skipping workspace open.`);
    process.stderr.write(
      `mate: run "Install '${cli}' command in PATH" from the Command Palette to enable this.\n`,
    );
    return false;
  }

  const { workspacePath, error } = await prepareEditorWorkspace(companionPaths, repoPath);
  if (error) {
    warn(`${workspacePath}: ${error.message}`);
    return false;
  }

  const warnNotStarted = (spawnError: unknown) =>
    warn(`failed to open the workspace in ${cli}: ${errorMessage(spawnError)}`);
  let child: ReturnType<SpawnLike>;
  try {
    const invocation = launcherInvocation(resolved.binary, [workspacePath]);
    child = spawnProcess(invocation.command, invocation.args, {
      stdio: "ignore",
      detached: true,
      env: withoutCurrentFolderGuard(process.env),
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
    });
  } catch (spawnError) {
    warnNotStarted(spawnError);
    return false;
  }
  const started = await new Promise<boolean>((resolve) => {
    child.once("spawn", () => resolve(true));
    child.once("error", (spawnError) => {
      warnNotStarted(spawnError);
      resolve(false);
    });
  });
  child.unref();
  return started;
}
