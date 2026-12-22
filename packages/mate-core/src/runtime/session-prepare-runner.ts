import { spawn } from "node:child_process";
import path from "node:path";

import { resolveCommandOnAbsolutePath } from "./command-path";
import { errorMessage } from "./error-message";
import { withoutSessionIds } from "./session-id";
import { npmShimTarget, type ShimTarget } from "./windows-command-shim";
import { commandShell } from "./windows-programs";

export interface PrepareRun {
  ok: boolean;
  /** Failed or warned steps, already worded for the operator. */
  notes: string[];
  /** The sync fast-forwarded the companion and re-projected it. */
  changed?: boolean;
}

export interface PrepareRequest {
  /** `--sync`: fast-forward the companion, re-project when it moved. */
  sync: boolean;
  /** Stop waiting after this long; the prepare itself is never terminated. */
  timeoutMs?: number;
}

export type PrepareRunner = (request: PrepareRequest) => Promise<PrepareRun>;

export const PREPARE_TIMEOUT_MS = 30_000;

interface PrepareJson {
  ok?: boolean;
  steps?: Array<{ step?: string; outcome?: string; detail?: string }>;
  warnings?: string[];
  companionChanged?: boolean;
}

export function parsePrepareOutput(stdout: string, exitCode: number | null): PrepareRun {
  let parsed: PrepareJson | null = null;
  try {
    parsed = JSON.parse(stdout) as PrepareJson;
  } catch {}
  if (!parsed) {
    const tail = stdout.trim().split("\n").slice(-3).join(" ");
    return { ok: false, notes: [`exited ${exitCode ?? "abnormally"}${tail ? `: ${tail}` : ""}`] };
  }
  const notes = [
    ...(parsed.steps ?? [])
      .filter((step) => step.outcome === "failed")
      .map((step) => `${step.step}: ${step.detail ?? "failed"}`),
    ...(parsed.warnings ?? []),
  ];
  const changed = parsed.companionChanged === true;
  return { ok: parsed.ok === true && exitCode === 0, notes, ...(changed ? { changed } : {}) };
}

function quoteForCmd(arg: string): string {
  return /[\s&|<>^()]/.test(arg) ? `"${arg}"` : arg;
}

// cmd.exe expands `%` even inside quotes and ends the command at a line break.
const CMD_UNSAFE = /[%!"\r\n]/;

/**
 * How to run the runtime launcher without a shell, so a path with spaces stays
 * one argument. Windows cannot execute the `.cmd` launcher directly, so it goes
 * through `cmd.exe`, by its full path, with the line quoted here rather than by a shell.
 * Throws when an argument holds text cmd.exe would expand or split rather than pass on.
 */
export function launcherInvocation(
  mateBin: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): { command: string; args: string[]; verbatim: boolean } {
  if (platform !== "win32") return { command: mateBin, args: [...args], verbatim: false };
  const unsafe = [mateBin, ...args].find((arg) => CMD_UNSAFE.test(arg));
  if (unsafe !== undefined) {
    throw new Error(`cannot pass ${JSON.stringify(unsafe)} to ${mateBin} through cmd.exe`);
  }
  const line = [mateBin, ...args].map(quoteForCmd).join(" ");
  return { command: commandShell(env), args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

const BATCH_FILE = /\.(?:bat|cmd)$/i;

/**
 * How to run a resolved executable without a shell: directly, except a Windows `.bat` or `.cmd`,
 * which goes through `cmd.exe` like {@link launcherInvocation}. An npm command shim is started as
 * the program it runs, an interpreter it names bare taken from the absolute entries of `PATH`.
 * Throws when an argument holds text cmd.exe would expand or split rather than pass on, or when
 * the shim's interpreter is on no such entry.
 */
export function executableInvocation(
  binary: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  shimTarget: (shim: string) => ShimTarget | null = npmShimTarget,
  env: Record<string, string | undefined> = process.env,
): { command: string; args: string[]; verbatim: boolean } {
  if (platform !== "win32" || !BATCH_FILE.test(binary)) {
    return { command: binary, args: [...args], verbatim: false };
  }
  const target = shimTarget(binary);
  if (target) {
    const command = path.win32.isAbsolute(target.command)
      ? target.command
      : resolveCommandOnAbsolutePath(target.command, env.PATH ?? env.Path ?? "", { platform });
    if (command === undefined) {
      throw new Error(`cannot find ${target.command}, which ${binary} runs, on PATH`);
    }
    return { command, args: [...target.args, ...args], verbatim: false };
  }
  const unsafe = [binary, ...args].find((arg) => CMD_UNSAFE.test(arg));
  if (unsafe !== undefined) {
    throw new Error(
      `cannot pass ${JSON.stringify(unsafe)} to ${binary} through cmd.exe; it is no npm command shim, which mate would start directly`,
    );
  }
  return launcherInvocation(binary, args, platform, env);
}

/** `stdio` is the caller's, so `spawn` still types the pipes it asked for. */
function prepareSpawn(mateBin: string, repoPath: string, sync: boolean) {
  const invocation = launcherInvocation(mateBin, [
    "session",
    "prepare",
    "--repo",
    repoPath,
    "--json",
    ...(sync ? ["--sync"] : []),
  ]);
  const options = {
    cwd: repoPath,
    env: withoutSessionIds(process.env),
    shell: false,
    // A detached cmd.exe has no console, so Windows gives its child a new, visible one. Its child
    // outlives this process without being detached.
    detached: sync && !invocation.verbatim,
    windowsHide: true,
    windowsVerbatimArguments: invocation.verbatim,
  };
  return { command: invocation.command, args: invocation.args, options };
}

/**
 * Spawns `mate session prepare` through the runtime-directory launcher. The
 * sync is detached so it outlives a closing location: a pull must not be cut
 * off, and the companion lock stays held until its Git work ends.
 */
export function spawnPrepareRunner(mateBin: string, repoPath: string): PrepareRunner {
  return ({ sync, timeoutMs }) =>
    new Promise((resolve) => {
      let prepared: ReturnType<typeof prepareSpawn>;
      try {
        prepared = prepareSpawn(mateBin, repoPath, sync);
      } catch (error) {
        resolve({ ok: false, notes: [`cannot run ${mateBin}: ${errorMessage(error)}`] });
        return;
      }
      const { command, args, options } = prepared;
      const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      if (sync) child.unref();
      let settled = false;
      const settle = (run: PrepareRun) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(run);
      };
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              child.unref();
              for (const stream of [child.stdout, child.stderr]) {
                (stream as unknown as { unref?: () => void }).unref?.();
              }
              settle({ ok: false, notes: [`timed out after ${timeoutMs / 1000}s`] });
            }, timeoutMs);
      child.once("error", (error) =>
        settle({ ok: false, notes: [`cannot run ${mateBin}: ${error.message}`] }),
      );
      child.once("close", (code) => {
        const run = parsePrepareOutput(stdout, code);
        settle(run.ok || stdout.trim() ? run : { ok: false, notes: [...run.notes, stderr.trim()] });
      });
    });
}

/**
 * The `--sync` variant for a caller about to exit: detached and unref'd with no
 * pipes, so the caller's exit neither waits on it nor cuts its Git work short.
 */
export function startDetachedPrepareSync(mateBin: string, repoPath: string): void {
  let prepared: ReturnType<typeof prepareSpawn>;
  try {
    prepared = prepareSpawn(mateBin, repoPath, true);
  } catch {
    return;
  }
  const { command, args, options } = prepared;
  const child = spawn(command, args, { ...options, stdio: "ignore" });
  child.once("error", () => {});
  child.unref();
}
