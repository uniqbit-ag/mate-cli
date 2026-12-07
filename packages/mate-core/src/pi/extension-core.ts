import fs from "node:fs";
import path from "node:path";

import { readContext, type CompanionContext } from "../opencode/companion-policy";
import { resolveOpenCodeGuidance } from "../opencode/projected-guidance";
import {
  applyCompanionShellEnv,
  buildSystemPrompt,
  materializeCompanionGuidance,
  missingRuntimeDirectoryMessage,
  resolveWrapperBinPath,
} from "../runtime/companion-session";
import { MATE_ENV } from "../runtime/env-names";
import { SESSION_VARIABLES } from "../runtime/session-variables";
import type { MateGuidanceFile } from "../runtime/guidance";
import type { SessionContextResult } from "../runtime/session-context";
import { guardPiToolCall } from "./companion-hooks";
import type { ExtensionAPI, PiContextFile } from "./pi-api";
import { registerTurnHook } from "./turn-hook";

export type ContextFile = PiContextFile;

type Environment = Record<string, string | undefined>;

export interface ActivationDeps {
  /** The environment the extension runs in; in production `process.env`, mutated for pi's shells. */
  env: Environment;
  cwd: string;
  argv: readonly string[];
  /** The registry-checked context of a plain pi session; defaults to mate's own query. */
  querySessionContext?: (dir: string) => Promise<SessionContextResult>;
  /** Told when the resolved runtime failed, so the entry can answer other extensions' status probes. */
  onFailed?: () => void;
}

export const MATE_STATUS_KEY = "mate";

/** The footer text of a session that could not start; the companion folder name is shown when known. */
export function failedStatusText(companionPath: string | undefined): string {
  return companionPath
    ? `mate: ${path.basename(companionPath)} · off (could not start)`
    : "mate: off (could not start)";
}

/**
 * The environment mate may treat as a launch: `env` itself when `mate pi`
 * started the session, `{}` otherwise. Inherited `MATE_*` variables prove
 * nothing, since every shell under a mate session carries them; only the
 * guidance payload does, and the extension masks it in every shell it configures.
 */
export function piLaunchEnvironment(env: Environment): Environment {
  return env[MATE_ENV.guidanceJson]?.trim() ? env : {};
}

export function contextFilesDisabled(argv: readonly string[]): boolean {
  return argv.includes("--no-context-files") || argv.includes("-nc");
}

function realPathOf(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** Replaces pi's own copy of the same file (by real path) or appends; never duplicates. */
export function upsertContextFile(contextFiles: ContextFile[], file: ContextFile): void {
  const real = realPathOf(file.path);
  const index = contextFiles.findIndex((existing) => realPathOf(existing.path) === real);
  if (index === -1) contextFiles.push(file);
  else contextFiles[index] = file;
}

/**
 * The launch resolution of this process, kept past the masking of the payload:
 * pi runs the extension again for every new, resumed, forked or reloaded session,
 * and a `mate pi` session must stay managed after that.
 */
const LAUNCH = Symbol.for("mate.pi-extension.launch");

/**
 * Always a copy, the first activation's included: every in-process session shares
 * `process.env`, so a session that reads the live environment as its launch would
 * see another session's withdrawal as the end of the launch.
 */
function launchResolution(live: Environment): Environment {
  const globals = globalThis as Record<symbol, Environment | undefined>;
  if (piLaunchEnvironment(live) === live) globals[LAUNCH] = { ...live };
  return globals[LAUNCH] ?? {};
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(realPathOf(root), realPathOf(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Whether a session in `cwd` belongs to the launch that started this process: its
 * repository, or the companion for a companion-scoped launch. A resumed session in
 * another folder is judged by the registry like any plain pi session.
 */
function launchCovers(launchEnv: Environment, cwd: string): boolean {
  const scope = launchEnv[MATE_ENV.repositoryPath] || launchEnv[MATE_ENV.companionPath];
  return Boolean(scope) && isInside(scope!, cwd);
}

/**
 * What this process's environment carries for the companion of the last managed
 * runtime, so the next runtime can take it back: pi's shells inherit the
 * environment, and a session in another folder must not see the previous
 * companion's paths or its wrapper directory.
 */
interface AppliedSession {
  key: string;
  wrapperBinPath: string;
  /** Variables outside the `MATE_` prefix the launch set, with the value it set. */
  foreign: Record<string, string>;
}

/**
 * Kept on the process, beside the once-guard and the launch: pi imports an
 * extension's modules afresh (no module cache) on a reload and when the folder
 * changes, and a new module instance must still withdraw what the old one applied.
 */
const APPLIED = Symbol.for("mate.pi-extension.applied");

/**
 * Which session owns `process.env`: only the owner applies or withdraws the session
 * variables and the wrapper `PATH` entry. pi-subagents runs sub-agents in-process on
 * the same environment and never emits `session_shutdown` for them (pi's own
 * `dispose()` does not either), so a hold-count scheme would never be released.
 * Accepted limitation: an in-process sub-agent's shells see the owner's variables,
 * even in another companion's folder; its guard still uses its own resolved context.
 */
const OWNER = Symbol.for("mate.pi-extension.owner");

function owners(): WeakMap<Environment, symbol> {
  const globals = globalThis as Record<symbol, WeakMap<Environment, symbol> | undefined>;
  return (globals[OWNER] ??= new WeakMap());
}

function appliedSessions(): WeakMap<Environment, AppliedSession> {
  const globals = globalThis as Record<symbol, WeakMap<Environment, AppliedSession> | undefined>;
  return (globals[APPLIED] ??= new WeakMap());
}

/**
 * Removes what the last activation set: the session variables, and the wrapper
 * directory it put on `PATH` (only that entry). A variable that is not `MATE_`-prefixed
 * (`GRAPHIFY_OUT`) goes only while it still holds the value the launch set, so one the
 * user set themselves survives. The payload stays masked, never restored.
 */
function withdrawSession(env: Environment): void {
  const sessions = appliedSessions();
  const previous = sessions.get(env);
  if (!previous) return;
  for (const name of SESSION_VARIABLES) {
    if (name.startsWith("MATE_")) delete env[name];
    else if (previous.foreign[name] !== undefined && env[name] === previous.foreign[name]) {
      delete env[name];
    }
  }
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(path.delimiter)
      .filter((entry) => entry !== previous.wrapperBinPath)
      .join(path.delimiter);
  }
  sessions.delete(env);
}

/** What the extension resolved for one runtime: a companion to serve, a notice, or a failure. */
interface ManagedRuntime {
  kind: "managed";
  context: CompanionContext;
  launchEnv: Environment;
  section: string;
  agentsMd: string;
  agentsMdPath: string;
  skillsPath: string;
}

type Runtime =
  | ManagedRuntime
  | { kind: "notice"; message: string }
  | { kind: "inert" }
  | { kind: "failed"; reason: string };

export function startFailure(detail: string): string {
  return `mate could not start: ${detail}; run \`mate doctor\``;
}

const NOT_RESOLVED = startFailure("this session's folder is not resolved yet");

async function defaultQuery(dir: string): Promise<SessionContextResult> {
  const { querySessionContext } = await import("../lib/orchestrator/session-context-link");
  return querySessionContext(dir);
}

/**
 * Launch payload first, registry-checked projection second, both for the folder
 * of the runtime. Errors thrown here (an unreadable registry, an invalid payload,
 * a missing runtime directory) become a failed runtime that blocks every tool.
 */
async function resolve(
  deps: ActivationDeps,
  cwd: string,
  mayMutate: () => boolean,
): Promise<Runtime> {
  const launch = launchResolution(deps.env);
  // pi starts a session resumed from another project in that project's folder, so even the
  // first activation can sit outside the launch; the folder decides, not the order.
  const launched = Boolean(launch[MATE_ENV.guidanceJson]?.trim()) && launchCovers(launch, cwd);
  const launchEnv: Environment = launched ? launch : {};

  let context: CompanionContext;
  let guidance: MateGuidanceFile | null;
  if (launched) {
    context = readContext(launchEnv, cwd);
    if (!context.companionPath) return { kind: "inert" };
    const resolved = resolveOpenCodeGuidance(launchEnv, cwd);
    if (resolved.errors.length > 0) throw new Error(resolved.errors.join("; "));
    guidance = resolved.guidance;
  } else {
    const result = await (deps.querySessionContext ?? defaultQuery)(cwd);
    if (!result.ok) return { kind: "notice", message: result.error.message };
    context = {
      ...readContext({}, cwd),
      companionPath: result.context.companionPath,
      repositoryPath: result.context.repositoryPath,
      repositoryId: result.context.repositoryId,
      policyJson: result.context.policyJson,
    };
    const resolved = resolveOpenCodeGuidance({}, cwd);
    if (resolved.errors.length > 0) throw new Error(resolved.errors.join("; "));
    guidance = resolved.guidance;
  }
  if (!guidance) return { kind: "inert" };

  const wrapperBinPath = resolveWrapperBinPath(launchEnv);
  if (!wrapperBinPath) throw new Error(missingRuntimeDirectoryMessage());
  const key = [context.companionPath, context.repositoryPath, context.repositoryId].join("\0");
  if (mayMutate()) {
    if (appliedSessions().get(deps.env)?.key !== key) withdrawSession(deps.env);
    applyCompanionShellEnv(context, deps.env, wrapperBinPath, launchEnv, "pi");
    // The launch's other variables (OpenSpec, React Doctor, Graphify) are not part of the
    // companion context: put back the ones a withdrawal removed in another folder.
    for (const name of SESSION_VARIABLES) {
      if (launchEnv[name] !== undefined && deps.env[name] === undefined) {
        deps.env[name] = launchEnv[name];
      }
    }
    appliedSessions().set(deps.env, {
      key,
      wrapperBinPath,
      foreign: Object.fromEntries(
        SESSION_VARIABLES.filter(
          (name) => !name.startsWith("MATE_") && deps.env[name] !== undefined,
        )
          .filter((name) => launchEnv[name] !== undefined)
          .map((name) => [name, launchEnv[name]!]),
      ),
    });
  }
  return {
    kind: "managed",
    context,
    launchEnv,
    section: buildSystemPrompt({ ...context, agentsMd: "" }, guidance, wrapperBinPath).join("\n"),
    agentsMd: context.agentsMd.trim()
      ? materializeCompanionGuidance(context.agentsMd, context, wrapperBinPath)
      : "",
    agentsMdPath: path.join(context.companionPath, "AGENTS.md"),
    skillsPath: path.join(context.companionPath, ".agents", "skills"),
  };
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function footerStatus(resolved: Runtime, env: Environment): string | undefined {
  if (resolved.kind === "managed") {
    return `mate: ${path.basename(resolved.context.companionPath)} · on`;
  }
  return resolved.kind === "failed" ? failedStatusText(env[MATE_ENV.companionPath]) : undefined;
}

/**
 * Registers mate's session behavior on pi: the policy section and the
 * companion `AGENTS.md` as a context file, the companion's skills, the shared
 * guards, and the session variables for pi's shells.
 *
 * Registration is immediate; what the session belongs to is resolved once per
 * runtime, from the first event that carries the runtime's own folder (pi's
 * `session_start`, `resources_discover` and `before_agent_start` all do). pi never
 * changes the process's working directory, so a resumed session in another folder
 * is only visible there. Until then every tool call is blocked.
 */
export async function activateMatePi(pi: ExtensionAPI, deps: ActivationDeps): Promise<void> {
  let runtime: Promise<Runtime> | undefined;
  let noticeShown = false;
  /**
   * The companion of this activation's session. pi runs the extension again for a switched,
   * resumed or forked session, so a session never reads another's companion.
   */
  let companionPath: string | undefined;
  /** This activation's identity, and whether pi has ended its session. */
  const self = Symbol("mate.pi-session");
  let ended = false;
  const mayMutate = () => !ended && owners().get(deps.env) === self;

  const ensure = (cwd: string | undefined): Promise<Runtime> => {
    if (!runtime && !ended && !owners().has(deps.env)) owners().set(deps.env, self);
    runtime ??= resolve(deps, cwd ?? deps.cwd, mayMutate)
      .then((resolved) => {
        if (resolved.kind !== "managed") {
          if (mayMutate()) withdrawSession(deps.env);
        } else companionPath = resolved.context.companionPath;
        return resolved;
      })
      .catch((error: unknown): Runtime => {
        if (mayMutate()) withdrawSession(deps.env);
        return {
          kind: "failed",
          reason: startFailure(error instanceof Error ? error.message : String(error)),
        };
      });
    return runtime;
  };

  registerTurnHook(pi, { env: deps.env, companionPath: () => companionPath });

  pi.on("session_start", async (_event, ctx) => {
    const resolved = await ensure(ctx.cwd);
    if (resolved.kind === "failed") deps.onFailed?.();
    // Only the interactive session has a footer; other modes would send a UI request nobody shows.
    const status = ctx.mode === "tui" ? footerStatus(resolved, deps.env) : undefined;
    if (status) ctx.ui.setStatus(MATE_STATUS_KEY, status);
    if (noticeShown) return;
    if (resolved.kind === "notice") {
      noticeShown = true;
      ctx.ui.notify(resolved.message, "warning");
    } else if (resolved.kind === "failed") {
      noticeShown = true;
      ctx.ui.notify(resolved.reason, "error");
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    // The variables stay for the next runtime to take over; only ownership ends.
    ended = true;
    if (owners().get(deps.env) === self) owners().delete(deps.env);
    if (ctx?.mode === "tui") ctx.ui.setStatus(MATE_STATUS_KEY, undefined);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const resolved = await ensure(ctx?.cwd ?? event.systemPromptOptions.cwd);
    if (resolved.kind !== "managed") return;
    const options = event.systemPromptOptions;
    options.sections.mate_companion = resolved.section;
    if (resolved.agentsMd && !contextFilesDisabled(deps.argv)) {
      upsertContextFile(options.contextFiles, {
        path: realPathOf(resolved.agentsMdPath),
        content: resolved.agentsMd,
      });
    }
  });

  pi.on("resources_discover", async (event) => {
    const resolved = await ensure(event.cwd);
    return resolved.kind === "managed" && isDirectory(resolved.skillsPath)
      ? { skillPaths: [resolved.skillsPath] }
      : undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!runtime) return { block: true, reason: NOT_RESOLVED };
    const resolved = await runtime;
    if (resolved.kind === "failed") return { block: true, reason: resolved.reason };
    if (resolved.kind !== "managed") return undefined;
    const reason = await guardPiToolCall(resolved.context, event.toolName, event.input, {
      cwd: ctx.cwd,
      env: resolved.launchEnv,
    });
    return reason === null ? undefined : { block: true, reason };
  });
}
