import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import type { HarnessV1NetworkSandboxSession } from "@ai-sdk/harness";

import { freeLoopbackPort, within } from "../../runtime/host-process";
import { fromGitBashPath, isWithin, physicalPath } from "../../runtime/physical-path";
import { createProcessGroup, type ProcessGroup } from "../../runtime/process-group";
import { mateHome } from "../../runtime/runtime-directory";
import { writeAtomic } from "../../runtime/write-atomic";
import { CHAT_HARNESS_NAMES, type ChatHarness } from "./agent";
import { harnessVersion } from "./claude-executable";
import { gitBash, withoutCurrentFolderGuard } from "../../runtime/windows-programs";

type SandboxSession = ReturnType<HarnessV1NetworkSandboxSession["restricted"]>;
type ProcessOptions = {
  command: string;
  workingDirectory?: string;
  env?: Record<string, string>;
  abortSignal?: AbortSignal;
};

export interface HostSandboxOptions {
  workDir: string;
  bootstrapCache?: string;
  prebuiltBridges?: string;
  /** The system `claude` the bridge runs; unset for prebuilt bridges, which carry their own. */
  claudeExecutable?: string;
  /** Names the default install folder; defaults to the installed harness's version. */
  harnessVersion?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface HostSandbox extends HarnessV1NetworkSandboxSession {
  readonly home: string;
  readonly port: number;
}

class HostSandboxError extends Error {}

export const CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AI_GATEWAY_API_KEY",
  "VERCEL_OIDC_TOKEN",
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "XAI_API_KEY",
  "GITHUB_TOKEN",
  "GITHUB_COPILOT_TOKEN",
  "POE_API_KEY",
  "OPENCODE_API_KEY",
  "GITLAB_TOKEN",
  "AI_SDK_OPENCODE_NATIVE_ACCESS_TOKEN",
]);

const CONFIG_NAMES = new Set([
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
]);
const CONFIG_PREFIX = "OPENCODE_";

const BOOTSTRAP_LINK = path.join(".ai-sdk-harness", ".harness-bootstrap");

const WILDCARD_BIND = 'host: "0.0.0.0"';
const LOOPBACK_BIND = 'host: "127.0.0.1"';
const BRIDGE_COMMAND =
  /^\s*(?:node|bun)\s+'([^']*[\\/]bridge\.mjs)'(?:\s+--[\w-]+\s+'(?:[^']|'\\'')*')*\s*$/;
const SCRIPT_START =
  /(?:^|[;&|(\n"'`]|\$\(|\bexec)\s*(?:node|bunx|npx|deno|tsx|bun(?!\s+install\s))(?:\s|$)/;
const LOCKFILE_INSTALL =
  /^(?:pnpm|npm|yarn)\s+(?:install|i|ci)(?:\s+(?:--frozen-lockfile|--prefer-offline|--silent|--store-dir[=\s][\w./-]+))*\s*$/;

const STOP_GRACE_MS = 2_000;

const VERSION_CHECK = /^\s*\.\/node_modules\/\.bin\/claude\s+--version\s*$/;
const SCRIPT_FILE = /\.[cm]?js$/i;

function bootstrapRoot(): string {
  return path.join(mateHome(), "cache", "studio-chat", "harness-bootstrap");
}

export function legacyBootstrapFolder(): string {
  return path.join(bootstrapRoot(), "claude-code");
}

async function defaultBootstrapCache(version?: string): Promise<string> {
  return path.join(bootstrapRoot(), `claude-code@${version ?? (await harnessVersion())}`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const QUOTED = /'((?:[^']|'\\'')*)'/g;

/**
 * On Windows, the bridge command with each quoted Git Bash drive path (`'/c/acme'`) spelled as
 * Windows does (`'C:\acme'`): Bun and Claude Code are Windows programs, and Git Bash leaves an
 * argument as it is under `MSYS_NO_PATHCONV`.
 */
export function nativeBridgeCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return command;
  return command.replace(QUOTED, (quoted, value: string) => {
    const written = value.replaceAll("'\\''", "'");
    const native = fromGitBashPath(written, platform);
    return native === written ? quoted : shellQuote(native);
  });
}

/** The command the SDK would start `claude` with: a script runs with the bridge's Bun. */
function claudeVersionCommand(executable: string): string {
  const quoted = shellQuote(executable);
  return SCRIPT_FILE.test(executable) ? `bun ${quoted} --version` : `${quoted} --version`;
}

/** With `omitOptional`, installs skip Claude's native binaries, which are optional packages. */
export function bunCommand(command: string, { omitOptional = false } = {}): string {
  const trimmed = command.trimStart();
  if (LOCKFILE_INSTALL.test(trimmed)) {
    return omitOptional
      ? "bun install --frozen-lockfile --omit optional"
      : "bun install --frozen-lockfile";
  }
  if (/^node(?=\s)/.test(trimmed)) return trimmed.replace(/^node/, "bun");
  return command;
}

export function loopbackBridge(source: string): string {
  return source.replace(WILDCARD_BIND, LOOPBACK_BIND);
}

const PRE_TOOL_USE = /PreToolUse:\s*\[/;
const READ_GUARD_MARK = "/* mate-studio-chat: reads stay in the companion, v4 */";
const LEGACY_READ_GUARD =
  /\/\* mate-studio-chat: reads stay in the companion(?:, v[23])? \*\/ \{[\s\S]*?\n {2}\}(?:\)\(\))?\],\n\}, /;
const READ_GUARD = `${READ_GUARD_MARK} {
  matcher: "Read|Grep|Glob|NotebookRead|LS",
  hooks: [(() => {
  const clean = new Map();
  const leaking = new Set();
  return async (hookInput) => {
    const nodePath = await import("node:path");
    const { realpathSync } = await import("node:fs");
    const { readdir } = await import("node:fs/promises");
    // Where the kernel lands: a link is followed before a later ".." applies, so "link/.." is its target's parent.
    const real = (target) => {
      const absolute = nodePath.isAbsolute(target) ? target : nodePath.resolve(workdir) + nodePath.sep + target;
      let current = nodePath.parse(absolute).root;
      for (const segment of absolute.slice(current.length).split(/[\\\\/]/)) {
        if (segment === "" || segment === ".") continue;
        current = segment === ".." ? nodePath.dirname(current) : nodePath.join(current, segment);
        try {
          current = realpathSync(current);
        } catch {}
      }
      return current;
    };
    const expand = (glob) => {
      const done = [];
      const pending = [glob];
      while (pending.length > 0) {
        if (done.length + pending.length > 256) return null;
        const next = pending.pop();
        const group = /\\{([^{}]*)\\}/.exec(next);
        if (!group) done.push(next);
        else for (const part of group[1].split(",")) pending.push(next.slice(0, group.index) + part + next.slice(group.index + group[0].length));
      }
      return done;
    };
    const root = real(".");
    // Claude Code finds its skills under os.homedir(), which Windows takes from USERPROFILE.
    const windows = process.platform === "win32";
    const home = windows ? process.env.USERPROFILE : process.env.HOME;
    const skills = home ? real(nodePath.join(home, ".claude", "skills")) : null;
    const spelled = (target) => (windows ? target.toLowerCase() : target);
    const under = (resolved, dir) => {
      const [target, folder] = [spelled(resolved), spelled(dir)];
      return target === folder || target.startsWith(folder + nodePath.sep);
    };
    const inside = (resolved) => under(resolved, root) || (skills !== null && under(resolved, skills));
    const parentLike = (segment) => segment.includes("..") || (segment.includes(".") && /^[.?[\\]()@!+|]*$/.test(segment));
    const fixedPart = (pattern) => {
      const segments = pattern.split(/[\\\\/]/);
      const wild = segments.findIndex((segment) => /[*?[\\]()!+@]/.test(segment));
      return (wild === -1 ? segments : segments.slice(0, wild)).join("/") || "/";
    };
    const escapes = (glob) => {
      const patterns = expand(glob);
      return patterns === null || patterns.some((pattern) => pattern.startsWith("~") || pattern.split(/[\\\\/]/).some(parentLike) ||
        (nodePath.isAbsolute(pattern) && !inside(real(fixedPart(pattern)))));
    };
    const walk = async (dir) => {
      const pending = [dir];
      let seen = 0;
      while (pending.length > 0) {
        const current = pending.pop();
        let entries;
        try {
          entries = await readdir(current, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          seen += 1;
          if (seen > 1000000) return true;
          const full = nodePath.join(current, entry.name);
          if (entry.isSymbolicLink()) {
            if (!inside(real(full))) return true;
          } else if (entry.isDirectory()) pending.push(full);
        }
      }
      return false;
    };
    const linksOut = async (dir) => {
      const now = Date.now();
      for (const [done, at] of clean) {
        if (now - at > 5000) clean.delete(done);
        else if (under(dir, done)) return false;
      }
      if (leaking.has(dir)) return true;
      const out = await walk(dir);
      if (out) leaking.add(dir);
      else clean.set(dir, Date.now());
      return out;
    };
    const input = hookInput.tool_input ?? {};
    const paths = [input.file_path, input.notebook_path, input.path].filter((value) => typeof value === "string");
    const globs = [hookInput.tool_name === "Glob" ? input.pattern : undefined, input.glob].filter((value) => typeof value === "string");
    const searches = hookInput.tool_name === "Grep" || hookInput.tool_name === "Glob";
    // Claude Code expands a leading "~" to HOME, outside the companion.
    let outside = paths.some((target) => target.startsWith("~") || !inside(real(target))) || globs.some(escapes);
    if (!outside && searches) {
      const starts = [typeof input.path === "string" ? input.path : "."];
      for (const glob of globs) for (const pattern of expand(glob)) if (nodePath.isAbsolute(pattern)) starts.push(fixedPart(pattern));
      for (const start of starts) if (await linksOut(real(start))) outside = true;
    }
    if (!outside) return {};
    return { hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "The chat reads only files inside this companion.",
    } };
  };
  })()],
}`;

export function companionReadGuard(source: string): string {
  if (source.includes(READ_GUARD_MARK)) return source;
  return source
    .replace(LEGACY_READ_GUARD, "")
    .replace(PRE_TOOL_USE, `PreToolUse: [${READ_GUARD}, `);
}

const PERMISSION_PATHS = /\/\/#region src\/bridge\/permission-paths\.ts\n[\s\S]*?\/\/#endregion/;
const NATIVE_PATHS_MARK = "/* mate-studio-chat: native permission paths */";

/**
 * The bridge trusts a file tool's path only as a POSIX path, so on Windows it asks for an approval
 * nobody gives before each read of the companion. Its check runs with the platform's paths instead,
 * which outside Windows are the POSIX ones.
 */
export function nativePermissionPaths(source: string): string {
  if (source.includes(NATIVE_PATHS_MARK)) return source;
  return source.replace(PERMISSION_PATHS, (region) =>
    `${NATIVE_PATHS_MARK}\n${region}`
      .replaceAll("path.posix.", "path.")
      .replaceAll('relative.startsWith("../")', "relative.startsWith(`..${path.sep}`)")
      .replaceAll('filePath.startsWith("~/")', "/^~[\\\\/]/.test(filePath)"),
  );
}

const QUERY_OPTION = "includePartialMessages: true,";
const USER_SETTINGS_MARK = "/* mate-studio-chat: no companion settings */";

export function userSettingsOnly(source: string): string {
  if (source.includes(USER_SETTINGS_MARK)) return source;
  return source.replace(
    QUERY_OPTION,
    `${USER_SETTINGS_MARK} settingSources: ["user"], ${QUERY_OPTION}`,
  );
}

const SYSTEM_CLAUDE_MARK = "/* mate-studio-chat: system claude */";
const SYSTEM_CLAUDE =
  /\/\* mate-studio-chat: system claude \*\/ pathToClaudeCodeExecutable: "(?:[^"\\]|\\.)*", /;

/** Points the SDK's `query()` options at `executable` instead of its own native binary. */
export function systemClaude(source: string, executable: string): string {
  const option = `${SYSTEM_CLAUDE_MARK} pathToClaudeCodeExecutable: ${JSON.stringify(executable)}, `;
  if (SYSTEM_CLAUDE.test(source)) return source.replace(SYSTEM_CLAUDE, () => option);
  return source.replace(QUERY_OPTION, () => `${option}${QUERY_OPTION}`);
}

const OPENCODE_ASKED = /webfetch: "ask",(\s*)doom_loop: "ask",(\s*)task: "ask",/;
const OPENCODE_TOOLS_MARK = "/* mate-studio-chat: no web, no subagents */";

export function openCodeToolsOff(source: string): string {
  if (source.includes(OPENCODE_TOOLS_MARK)) return source;
  return source.replace(
    OPENCODE_ASKED,
    `${OPENCODE_TOOLS_MARK} webfetch: "deny", websearch: "deny", codesearch: "deny", todowrite: "deny",$1doom_loop: "ask",$2task: "deny",`,
  );
}

interface GuardContext {
  claudeExecutable?: string;
}

const BRIDGE_GUARDS: Record<
  ChatHarness,
  {
    guard: (source: string, context: GuardContext) => string;
    /** Marks required only when the context sets the value they carry. */
    contextMarks?: readonly (readonly [keyof GuardContext, string, string])[];
    marks: readonly (readonly [string, string])[];
    env: Readonly<Record<string, string>>;
  }
> = {
  "claude-code": {
    guard: (source, { claudeExecutable }) => {
      const guarded = nativePermissionPaths(companionReadGuard(userSettingsOnly(source)));
      return claudeExecutable ? systemClaude(guarded, claudeExecutable) : guarded;
    },
    marks: [
      [READ_GUARD_MARK, "the chat bridge must keep reads inside the companion"],
      [USER_SETTINGS_MARK, "the chat bridge must not load the companion's settings"],
      [NATIVE_PATHS_MARK, "the chat bridge must trust the companion's paths on this platform"],
    ],
    contextMarks: [
      [
        "claudeExecutable",
        SYSTEM_CLAUDE_MARK,
        "the chat bridge must run the system claude, but its query options were not found",
      ],
    ],
    env: {},
  },
  opencode: {
    guard: openCodeToolsOff,
    marks: [
      [OPENCODE_TOOLS_MARK, "the chat bridge must not fetch, search the web or run subagents"],
    ],
    env: { OPENCODE_PURE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
  },
};

function bridgeKind(file: string): ChatHarness {
  const kind = path.basename(path.dirname(file));
  if (kind === "claude-code" || kind === "opencode") return kind;
  throw new HostSandboxError(`the chat starts no ${kind} bridge`);
}

function guardedBridge(source: string, kind: ChatHarness, context: GuardContext): string {
  return BRIDGE_GUARDS[kind].guard(loopbackBridge(source), context);
}

const claimedPorts = new Set<number>();

async function claimBridgePort(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await freeLoopbackPort();
    if (claimedPorts.has(port)) continue;
    claimedPorts.add(port);
    return port;
  }
  throw new HostSandboxError("no free loopback port for the chat bridge");
}

/**
 * Where the chat's temporary home goes. Git Bash names the temporary folder `/tmp`, which maps to
 * no Windows path, so on Windows the home goes below mate's own folder, which it names by drive.
 */
async function homesFolder(platform: NodeJS.Platform): Promise<string> {
  if (platform !== "win32") return os.tmpdir();
  const folder = path.join(mateHome(), "cache", "studio-chat", "homes");
  await mkdir(folder, { recursive: true });
  return folder;
}

const HOME_NAMES = new Set(["HOME", "USERPROFILE"]);

/**
 * `env` without credentials or harness configuration, its home the chat's own. Windows names
 * variables in any case and gives programs their home from `USERPROFILE`, not `HOME`.
 */
export function inheritedEnv(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = platform === "win32";
  const kept: Record<string, string> = {};
  for (const [written, value] of Object.entries(env)) {
    const name = windows ? written.toUpperCase() : written;
    if (value === undefined || CREDENTIAL_NAMES.has(name) || HOME_NAMES.has(name)) continue;
    if (CONFIG_NAMES.has(name) || name.startsWith(CONFIG_PREFIX)) continue;
    kept[written] = value;
  }
  kept.HOME = home;
  if (windows) kept.USERPROFILE = home;
  return kept;
}

export async function createHostSandbox(options: HostSandboxOptions): Promise<HostSandbox> {
  const platform = options.platform ?? process.platform;
  const shell = (): string => {
    if (process.platform !== "win32") return "bash";
    const bash = gitBash();
    if (!bash) throw new HostSandboxError("the chat needs the bash of Git for Windows on PATH");
    return bash;
  };
  const workDir = path.resolve(options.workDir);
  const prebuilt = options.prebuiltBridges;
  const cache = path.resolve(
    prebuilt ?? options.bootstrapCache ?? (await defaultBootstrapCache(options.harnessVersion)),
  );
  const context: GuardContext =
    !prebuilt && options.claudeExecutable ? { claudeExecutable: options.claudeExecutable } : {};
  if (!prebuilt) await mkdir(cache, { recursive: true });
  const home = await mkdtemp(path.join(await homesFolder(platform), "mate-studio-chat-"));
  const { port, realWorkDir, realHome, realCache } = await prepareHome(
    home,
    cache,
    workDir,
    platform,
  ).catch(async (error: unknown) => {
    await removeHome(home);
    throw error;
  });
  const env = inheritedEnv(options.env ?? process.env, home, platform);
  const hostPath = (target: string) => path.resolve(workDir, fromGitBashPath(target, platform));
  const children = new Map<ChildProcess, Promise<{ exitCode: number }>>();
  let stopped = false;

  const state = (real: string) => isWithin(real, realHome) || isWithin(real, realCache);
  const readable = (target: string): string => {
    const resolved = hostPath(target);
    const real = physicalPath(resolved);
    if (state(real) || isWithin(real, realWorkDir)) return resolved;
    throw new HostSandboxError(`${target} is outside the chat's companion and state`);
  };
  const incompleteBridge = (real: string) => {
    const harness = path.relative(realCache, real).split(path.sep)[0] ?? "";
    const name = CHAT_HARNESS_NAMES[harness as ChatHarness] ?? harness;
    return new HostSandboxError(
      `the prebuilt ${name} bridge in ${prebuilt} is missing or incomplete`,
    );
  };
  const writable = (target: string): string => {
    const resolved = hostPath(target);
    const real = physicalPath(resolved);
    if (prebuilt && isWithin(real, realCache)) throw incompleteBridge(real);
    if (isWithin(resolved, home) && state(real) && !isWithin(real, realWorkDir)) return resolved;
    throw new HostSandboxError(`the chat writes nothing outside its own state: ${target}`);
  };

  /** A group id is not reused while a member lives. */
  const groups = new Map<ChildProcess, ProcessGroup>();

  const killGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
    groups.get(child)?.signal(signal);
  };

  const end = async (child: ChildProcess, exited: Promise<{ exitCode: number }>) => {
    killGroup(child, "SIGTERM");
    await within(exited, STOP_GRACE_MS);
    killGroup(child, "SIGKILL");
    await within(exited, STOP_GRACE_MS);
    // A process that left its group may still hold a pipe; letting go of it ends the wait.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
    await exited;
  };

  const start = (request: ProcessOptions, stdin: boolean) => {
    if (stopped) throw new HostSandboxError("the chat sandbox has stopped");
    request.abortSignal?.throwIfAborted();
    const cwd = readable(request.workingDirectory ?? workDir);
    const command = bunCommand(request.command, { omitOptional: !!context.claudeExecutable });
    const group = createProcessGroup();
    const child = spawnChild(shell(), ["-c", command], {
      cwd,
      env: withoutCurrentFolderGuard({ ...env, ...request.env }),
      detached: true,
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const onAbort = () => killGroup(child, "SIGTERM");
    const exited = new Promise<{ exitCode: number }>((resolve) => {
      const done = (exitCode: number) => {
        children.delete(child);
        request.abortSignal?.removeEventListener("abort", onAbort);
        if (!group.alive()) {
          group.release();
          groups.delete(child);
        }
        resolve({ exitCode });
      };
      child.once("close", (code) => done(code ?? 137));
      child.once("error", () => done(127));
    });
    if (child.pid !== undefined) {
      group.lead(child.pid);
      groups.set(child, group);
    }
    children.set(child, exited);
    request.abortSignal?.addEventListener("abort", onAbort, { once: true });
    return { child, exited };
  };

  const run: SandboxSession["run"] = async (request: ProcessOptions) => {
    if (request.command.includes("bridge.mjs")) {
      throw new HostSandboxError("the chat bridge starts only through spawn");
    }
    if (SCRIPT_START.test(bunCommand(request.command))) {
      throw new HostSandboxError("the chat starts no script but its bridge");
    }
    // A harness that finds no installed bridge creates its bootstrap directory, then installs.
    if (prebuilt && request.env?.BOOTSTRAP_DIR !== undefined) {
      throw incompleteBridge(physicalPath(hostPath(request.env.BOOTSTRAP_DIR)));
    }
    if (prebuilt && LOCKFILE_INSTALL.test(request.command.trimStart())) {
      throw incompleteBridge(physicalPath(readable(request.workingDirectory ?? workDir)));
    }
    // The install check runs the claude the bridge will run, not the omitted native binary.
    const checked =
      context.claudeExecutable && VERSION_CHECK.test(request.command)
        ? { ...request, command: claudeVersionCommand(context.claudeExecutable) }
        : request;
    const { child, exited } = start(checked, false);
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const { exitCode } = await exited;
    return { exitCode, stdout, stderr };
  };

  const spawn = async (request: ProcessOptions & { stdin?: boolean }) => {
    const bridge = BRIDGE_COMMAND.exec(request.command)?.[1];
    if (!bridge && request.command.includes("bridge.mjs")) {
      throw new HostSandboxError("the chat bridge must be started alone, from a quoted path");
    }
    if (!bridge && SCRIPT_START.test(bunCommand(request.command))) {
      throw new HostSandboxError("the chat starts no script but its bridge");
    }
    let guardEnv: Readonly<Record<string, string>> = {};
    if (bridge) {
      const { guard, marks, contextMarks = [], env: bridgeEnv } = BRIDGE_GUARDS[bridgeKind(bridge)];
      guardEnv = bridgeEnv;
      const file = readable(bridge);
      if (!isWithin(physicalPath(file), realCache)) {
        throw new HostSandboxError("the chat starts only its installed bridge");
      }
      let source = await readFile(file, "utf8");
      const guarded = guard(source, context);
      if (guarded !== source) {
        await writeAtomic(writable(bridge), guarded);
        source = guarded;
      }
      if (source.includes(WILDCARD_BIND) || !source.includes(LOOPBACK_BIND)) {
        throw new HostSandboxError("the chat bridge must listen on loopback only");
      }
      for (const [mark, reason] of marks) {
        if (!source.includes(mark)) throw new HostSandboxError(reason);
      }
      for (const [key, mark, reason] of contextMarks) {
        if (context[key] && !source.includes(mark)) throw new HostSandboxError(reason);
      }
    }
    const { child, exited } = start(
      {
        ...request,
        command: bridge ? nativeBridgeCommand(request.command, platform) : request.command,
        env: { ...request.env, ...guardEnv },
      },
      request.stdin === true,
    );
    const handle = {
      stdout: Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr!) as unknown as ReadableStream<Uint8Array>,
      wait: () => exited,
      kill: () => end(child, exited),
    };
    if (!request.stdin) return handle;
    return { ...handle, stdin: Writable.toWeb(child.stdin!) as WritableStream<Uint8Array> };
  };

  const readBinaryFile = async ({ path: target }: { path: string }): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await readFile(readable(target)));
    } catch (error) {
      if (error instanceof HostSandboxError) throw error;
      return null;
    }
  };

  const writeBinaryFile = async ({
    path: target,
    content,
  }: {
    path: string;
    content: Uint8Array;
  }) => {
    const file = writable(target);
    const bytes =
      path.basename(file) === "bridge.mjs" && isWithin(physicalPath(file), realCache)
        ? new TextEncoder().encode(
            guardedBridge(new TextDecoder().decode(content), bridgeKind(file), context),
          )
        : content;
    await mkdir(path.dirname(file), { recursive: true });
    await writeAtomic(file, bytes);
  };

  const restricted = {
    description: `This machine, read-only for the agent. The working directory is the Companion Repository ${workDir}.`,
    run,
    spawn,
    readBinaryFile,
    readFile: async ({ path: target }: { path: string }) => {
      const bytes = await readBinaryFile({ path: target });
      if (bytes === null) return null;
      return new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    readTextFile: async ({
      path: target,
      startLine,
      endLine,
    }: {
      path: string;
      startLine?: number;
      endLine?: number;
    }) => {
      const bytes = await readBinaryFile({ path: target });
      if (bytes === null) return null;
      const text = new TextDecoder().decode(bytes);
      if (startLine === undefined && endLine === undefined) return text;
      return text
        .split("\n")
        .slice((startLine ?? 1) - 1, endLine)
        .join("\n");
    },
    writeBinaryFile,
    writeTextFile: ({ path: target, content }: { path: string; content: string }) =>
      writeBinaryFile({ path: target, content: new TextEncoder().encode(content) }),
    writeFile: async ({
      path: target,
      content,
    }: {
      path: string;
      content: ReadableStream<Uint8Array>;
    }) =>
      writeBinaryFile({
        path: target,
        content: new Uint8Array(await new Response(content).arrayBuffer()),
      }),
  } as unknown as SandboxSession;

  const endpoint = async ({
    port: asked,
    protocol,
  }: {
    port: number;
    protocol?: "http" | "https" | "ws";
  }) => {
    if (asked !== port) throw new HostSandboxError(`port ${asked} is not the chat bridge's`);
    return { url: `${protocol ?? "http"}://127.0.0.1:${port}` };
  };

  const stop = async () => {
    stopped = true;
    const orphaned = [...groups].flatMap(([child, group]) =>
      !children.has(child) && group.alive() ? [group] : [],
    );
    for (const group of orphaned) group.signal("SIGTERM");
    await Promise.all([
      ...[...children].map(([child, exited]) => end(child, exited)),
      ...(orphaned.length > 0 ? [delay(STOP_GRACE_MS)] : []),
    ]);
    for (const group of orphaned) group.signal("SIGKILL");
    for (const group of groups.values()) group.release();
    groups.clear();
    claimedPorts.delete(port);
    await removeHome(home);
  };

  return {
    ...restricted,
    id: `studio-chat-${path.basename(home)}`,
    home,
    port,
    defaultWorkingDirectory: workDir,
    ports: [port],
    getPortEndpoint: endpoint,
    getPortUrl: async (request: { port: number; protocol?: "http" | "https" | "ws" }) =>
      (await endpoint(request)).url,
    stop,
    destroy: stop,
    restricted: () => restricted,
  } as unknown as HostSandbox;
}

/** The link goes first, so that no removal reaches through it into the bridges it leads to. */
async function removeHome(home: string): Promise<void> {
  await unlink(path.join(home, BOOTSTRAP_LINK)).catch(() => {});
  await rm(home, { recursive: true, force: true });
}

/** A Windows symbolic link needs an administrator or Developer Mode; a junction does not. */
export function folderLinkType(platform: NodeJS.Platform = process.platform): "junction" | "dir" {
  return platform === "win32" ? "junction" : "dir";
}

async function prepareHome(
  home: string,
  cache: string,
  workDir: string,
  platform: NodeJS.Platform,
) {
  await mkdir(path.join(home, path.dirname(BOOTSTRAP_LINK)), { recursive: true });
  await symlink(cache, path.join(home, BOOTSTRAP_LINK), folderLinkType(platform));
  await mkdir(path.join(home, ".claude"));
  await writeFile(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ disableSkillShellExecution: true }),
  );
  const [realWorkDir, realHome, realCache] = [workDir, home, cache].map(physicalPath) as [
    string,
    string,
    string,
  ];
  const port = await claimBridgePort();
  return { port, realWorkDir, realHome, realCache };
}
