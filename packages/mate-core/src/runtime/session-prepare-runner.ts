import { spawn } from "node:child_process";
import path from "node:path";

import { resolveCommandOnAbsolutePath } from "./command-path";
import { errorMessage } from "./error-message";
import { withoutSessionIds } from "./session-id";
import { npmShimTarget, type ShimTarget } from "./windows-command-shim";
import { commandShell, windowsProgram } from "./windows-programs";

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

// cmd.exe expands `%` even inside quotes and ends the command at a line break; `/v:off` keeps `!`.
const CMD_UNSAFE = /[%"\r\n]/;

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
  return {
    command: commandShell(env),
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

const BATCH_FILE = /\.(?:bat|cmd)$/i;

export interface Invocation {
  command: string;
  args: string[];
  verbatim: boolean;
  /** Variables the command needs on top of the caller's environment, as its shim sets them. */
  env?: Record<string, string>;
}

/** `env` with what `invocation` needs on top of it. */
export function invocationEnv<E extends Record<string, string | undefined>>(
  invocation: Invocation,
  env: E,
): E {
  return invocation.env ? { ...env, ...invocation.env } : env;
}

/** The `NODE_PATH` a shim sets, under the name `env` already uses for it in any letter case. */
function nodePathOf(
  nodePath: NonNullable<ShimTarget["nodePath"]>,
  env: Record<string, string | undefined>,
): { name: string; value: string } | null {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "NODE_PATH") ?? "NODE_PATH";
  const current = env[name];
  if (current === undefined || current === "") return { name, value: nodePath.folders };
  return nodePath.prepend ? { name, value: `${nodePath.folders};${current}` } : null;
}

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
): Invocation {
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
    const nodePath = target.nodePath && nodePathOf(target.nodePath, env);
    return {
      command,
      args: [...target.args, ...args],
      verbatim: false,
      ...(nodePath ? { env: { [nodePath.name]: nodePath.value } } : {}),
    };
  }
  const unsafe = [binary, ...args].find((arg) => CMD_UNSAFE.test(arg));
  if (unsafe !== undefined) {
    throw new Error(
      `cannot pass ${JSON.stringify(unsafe)} to ${binary} through cmd.exe; it is no npm command shim, which mate would start directly`,
    );
  }
  return launcherInvocation(binary, args, platform, env);
}

function prepareArgs(repoPath: string, sync: boolean): string[] {
  return ["session", "prepare", "--repo", repoPath, "--json", ...(sync ? ["--sync"] : [])];
}

/** `stdio` is the caller's, so `spawn` still types the pipes it asked for. */
function prepareSpawn(mateBin: string, repoPath: string, sync: boolean) {
  const invocation = launcherInvocation(mateBin, prepareArgs(repoPath, sync));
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
export function startDetachedPrepareSync(
  mateBin: string,
  repoPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  let prepared: ReturnType<typeof prepareSpawn>;
  try {
    prepared =
      platform === "win32"
        ? hiddenPrepareSync(mateBin, repoPath)
        : prepareSpawn(mateBin, repoPath, true);
  } catch {
    return;
  }
  const { command, args, options } = prepared;
  const child = spawn(command, args, { ...options, stdio: "ignore" });
  child.once("error", () => {});
  child.unref();
}

const START_FILE = "MATE_HIDDEN_START_FILE";
const START_ARGUMENTS = "MATE_HIDDEN_START_ARGUMENTS";
const HIDDEN_START = [
  `$file = $env:${START_FILE}`,
  `$arguments = $env:${START_ARGUMENTS}`,
  `Remove-Item Env:${START_FILE}, Env:${START_ARGUMENTS}`,
  "Start-Process -FilePath $file -ArgumentList $arguments -WindowStyle Hidden",
].join("; ");

/**
 * The Windows start of the `--sync` prepare. Node keeps a child that is not detached in a job that
 * ends with it, and a detached one gets no console, so each console program it starts, such as
 * `git`, opens a window. A detached PowerShell starts the launcher in a hidden console instead,
 * which the sync and its children share and which outlives this process.
 */
export function hiddenPrepareSync(
  mateBin: string,
  repoPath: string,
  env: Record<string, string | undefined> = process.env,
) {
  const args = prepareArgs(repoPath, true);
  launcherInvocation(mateBin, args, "win32", env);
  return {
    command: windowsProgram("System32\\WindowsPowerShell\\v1.0\\powershell.exe", env),
    args: ["-NoProfile", "-NonInteractive", "-Command", HIDDEN_START],
    options: {
      cwd: repoPath,
      env: {
        ...withoutSessionIds(env),
        [START_FILE]: mateBin,
        [START_ARGUMENTS]: args.map(quoteForCmd).join(" "),
      },
      shell: false,
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments: false,
    },
  };
}
