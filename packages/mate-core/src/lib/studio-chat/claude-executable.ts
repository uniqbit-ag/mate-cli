import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { errorMessage } from "../../runtime/error-message";
import { invocationEnv } from "../../runtime/session-prepare-runner";
import type { ShimTarget } from "../../runtime/windows-command-shim";
import { commandInvocation } from "../command-invocation";
import { resolveCommandOnAbsolutePath } from "../fs-utils";

const require = createRequire(import.meta.url);

const VERSION = /(\d+)\.(\d+)\.(\d+)/;
const VERSION_TIMEOUT_MS = 15_000;

/** A turn that cannot run because the `claude` on PATH is missing or too old. */
export class ClaudeExecutableError extends Error {}

export interface ClaudeExecutable {
  /** What the SDK starts: a program, or the script an npm shim runs, which it runs with Bun. */
  path: string;
  version: string;
}

export interface ResolveClaudeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Defaults to the Claude Code version the installed harness pins. */
  minimum?: string;
  /** Defaults to running `<file> --version`; null when it does not run. */
  versionOf?: (file: string) => Promise<string | null>;
  /** Windows only: what an npm command shim runs; defaults to reading the shim. */
  shimTarget?: (shim: string) => ShimTarget | null;
}

function harnessDir(): string {
  return path.dirname(require.resolve("@ai-sdk/harness-claude-code/package.json"));
}

/** The installed `@ai-sdk/harness-claude-code` version. */
export async function harnessVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(path.join(harnessDir(), "package.json"), "utf8")) as {
    version: string;
  };
  return manifest.version;
}

/** The `@anthropic-ai/claude-code` version the harness bridge pins. */
export async function pinnedClaudeVersion(): Promise<string> {
  const bridge = JSON.parse(
    await readFile(path.join(harnessDir(), "dist", "bridge", "package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  const pin = VERSION.exec(bridge.dependencies?.["@anthropic-ai/claude-code"] ?? "")?.[0];
  if (!pin) throw new Error("the Claude Code harness pins no Claude Code version");
  return pin;
}

function parts(version: string): [number, number, number] {
  const [, major, minor, patch] = VERSION.exec(version)!;
  return [Number(major), Number(minor), Number(patch)];
}

export function olderThan(version: string, minimum: string): boolean {
  const [a, b] = [parts(version), parts(minimum)];
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! < b[index]!;
  }
  return false;
}

const knownVersions = new Map<string, string>();

interface Found {
  /** The PATH entry: on Windows a `claude.exe`, or the npm shim `claude.cmd`. */
  file: string;
  target: string;
  key: string;
}

async function fileKey(file: string): Promise<string | null> {
  try {
    const stats = await stat(file);
    return stats.isFile() ? `${file}\0${stats.ino}\0${stats.size}\0${stats.mtimeMs}` : null;
  } catch {
    return null;
  }
}

async function onPath(env: NodeJS.ProcessEnv): Promise<Found | null> {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, "claude");
    const key = await fileKey(file);
    if (key === null) continue;
    try {
      await access(file, constants.X_OK);
      return { file, target: file, key };
    } catch {}
  }
  return null;
}

function refused(reason: string): ClaudeExecutableError {
  return new ClaudeExecutableError(
    `${reason}, so the chat cannot start it. Install Claude Code with its installer or npm, then ask again.`,
  );
}

async function onWindowsPath(
  env: NodeJS.ProcessEnv,
  shimTarget: ((shim: string) => ShimTarget | null) | undefined,
): Promise<Found | null> {
  const file = resolveCommandOnAbsolutePath("claude", env.PATH ?? "", {
    platform: "win32",
    ...(env.PATHEXT ? { pathext: env.PATHEXT } : {}),
  });
  if (!file) return null;
  let invocation: ReturnType<typeof commandInvocation>;
  try {
    invocation = commandInvocation(file, [], "", "win32", shimTarget);
  } catch (error) {
    throw refused(errorMessage(error));
  }
  if (invocation.verbatim) throw refused(`${file} is a batch file but no npm command shim`);
  const target = invocation.args[0] ?? invocation.command;
  const key = await fileKey(target);
  return key === null ? null : { file, target, key };
}

function runVersion(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  shimTarget: ((shim: string) => ShimTarget | null) | undefined,
): (file: string) => Promise<string | null> {
  return (file) =>
    new Promise((resolve) => {
      const invocation = commandInvocation(
        file,
        ["--version"],
        env.PATH ?? "",
        platform,
        shimTarget,
      );
      execFile(
        invocation.command,
        invocation.args,
        {
          env: invocationEnv(invocation, env),
          timeout: VERSION_TIMEOUT_MS,
          windowsHide: true,
          windowsVerbatimArguments: invocation.verbatim,
        },
        (error, stdout) => resolve(error ? null : stdout),
      );
    });
}

/** The `claude` on PATH, or why the chat cannot run it. */
export async function resolveClaudeExecutable(
  options: ResolveClaudeOptions = {},
): Promise<ClaudeExecutable> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const minimum = options.minimum ?? (await pinnedClaudeVersion());
  const found =
    platform === "win32" ? await onWindowsPath(env, options.shimTarget) : await onPath(env);
  if (!found) {
    throw new ClaudeExecutableError(
      `Claude Code is not installed: the chat needs \`claude\` ${minimum} or later on PATH. Install Claude Code, then ask again.`,
    );
  }
  const { file, target, key } = found;
  let version = knownVersions.get(key);
  if (!version) {
    const output = await (options.versionOf ?? runVersion(env, platform, options.shimTarget))(file);
    version = VERSION.exec(output ?? "")?.[0];
    if (version) knownVersions.set(key, version);
  }
  if (!version) {
    throw new ClaudeExecutableError(
      `${file} --version reported no version: the chat needs Claude Code ${minimum} or later. Reinstall Claude Code, then ask again.`,
    );
  }
  if (olderThan(version, minimum)) {
    throw new ClaudeExecutableError(
      `Claude Code ${version} is too old: the chat needs ${minimum} or later. Update Claude Code (\`claude update\`), then ask again.`,
    );
  }
  return { path: target, version };
}
