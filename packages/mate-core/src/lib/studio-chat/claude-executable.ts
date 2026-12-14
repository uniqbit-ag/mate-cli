import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

const VERSION = /(\d+)\.(\d+)\.(\d+)/;
const VERSION_TIMEOUT_MS = 15_000;

/** A turn that cannot run because the `claude` on PATH is missing or too old. */
export class ClaudeExecutableError extends Error {}

export interface ClaudeExecutable {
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

/** Versions already read, keyed by file and its stats, so an update is read again. */
const knownVersions = new Map<string, string>();

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** On Windows only `claude.exe`: the SDK spawns the path without a shell, which a `.cmd` needs. */
function claudeFileName(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (platform !== "win32") return "claude";
  const extensions = (env.PATHEXT || DEFAULT_PATHEXT).toLowerCase().split(";");
  return extensions.includes(".exe") ? "claude.exe" : null;
}

async function onPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ file: string; key: string } | null> {
  const name = claudeFileName(env, platform);
  if (!name) return null;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    try {
      const stats = await stat(file);
      if (!stats.isFile()) continue;
      await access(file, constants.X_OK);
      return { file, key: `${file}\0${stats.ino}\0${stats.size}\0${stats.mtimeMs}` };
    } catch {}
  }
  return null;
}

function runVersion(env: NodeJS.ProcessEnv): (file: string) => Promise<string | null> {
  return (file) =>
    new Promise((resolve) => {
      execFile(file, ["--version"], { env, timeout: VERSION_TIMEOUT_MS }, (error, stdout) =>
        resolve(error ? null : stdout),
      );
    });
}

/** The `claude` on PATH, or why the chat cannot run it. */
export async function resolveClaudeExecutable(
  options: ResolveClaudeOptions = {},
): Promise<ClaudeExecutable> {
  const env = options.env ?? process.env;
  const minimum = options.minimum ?? (await pinnedClaudeVersion());
  const found = await onPath(env, options.platform ?? process.platform);
  if (!found) {
    throw new ClaudeExecutableError(
      `Claude Code is not installed: the chat needs \`claude\` ${minimum} or later on PATH. Install Claude Code, then ask again.`,
    );
  }
  const { file, key } = found;
  let version = knownVersions.get(key);
  if (!version) {
    const output = await (options.versionOf ?? runVersion(env))(file);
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
  return { path: file, version };
}
