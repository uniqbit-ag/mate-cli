/**
 * The guard hook of a runtime other than Claude Code: its translator turns the runtime's tool call
 * into the Claude tool call `validate-artifact-path` judges, so every runtime runs one set of
 * checks (secrets, commit attribution, artifact placement, forked companion). Fails closed inside
 * a Mate context.
 */
import { readCompanionRuntimeContext } from "../runtime/env";
import { errorMessage } from "../runtime/error-message";
import { FRAMEWORK_NAME } from "../runtime/framework";
import { guardLaunchEnvironment } from "../runtime/launch-env-guard";
import type { HookEnv } from "./hook-io";
import type { FrictionRuntime } from "../runtime/friction-log";
import { evaluate } from "./validate-artifact-path";

export type GuardArgs = Record<string, unknown>;

export interface ClaudeCall {
  tool_name: string;
  tool_input: GuardArgs;
}

/** A call whose arguments the guard cannot judge with certainty; it is denied. */
export class UnreadableCall extends Error {}

export interface RuntimeGuardTranslator<Decision = unknown> {
  /** The runtime friction is recorded under. */
  readonly runtime: FrictionRuntime;
  /** Runtime state folders the artifact check treats as outside the repository. */
  stateRoots(env: HookEnv): string[];
  /** The runtime's tool call in a hook payload; `null` when it has none. */
  toolCall(payload: Record<string, unknown>): { name: string; args: GuardArgs } | null;
  sessionId(payload: Record<string, unknown> | null): string;
  /** The Claude call to judge, `null` for a tool the guard does not judge. */
  translate(name: string, args: GuardArgs, cwd: string): ClaudeCall | null;
  /** The target when the call changes Mate's own hook wiring for this runtime. */
  touchesWiring(call: ClaudeCall): string | null;
  /** The refusal for a call that changes `target`, Mate's hook wiring. */
  wiringRefusal(target: string): string;
  /** The runtime's refusal on stdout. */
  respond(reason: string): Decision;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function guardFailure<Decision>(
  translator: RuntimeGuardTranslator<Decision>,
  detail: string,
): Decision {
  return translator.respond(
    `${FRAMEWORK_NAME} guard failed: ${detail}; run \`${FRAMEWORK_NAME} doctor\``,
  );
}

/** Whether a Mate context covers `folder`; an error reading it counts as covered. */
function servedBy(env: HookEnv, folder: string): boolean {
  try {
    return Boolean(readCompanionRuntimeContext(env, folder).companionPath);
  } catch {
    return true;
  }
}

export interface RuntimeGuardDeps {
  evaluate?: typeof evaluate;
}

/**
 * The verdict for one tool-call payload, `null` to let the call run. Fails open only where no
 * Mate context resolves; inside one, a payload it cannot read or an evaluation that throws denies
 * the call.
 */
export async function decideRuntimeToolCall<Decision>(
  translator: RuntimeGuardTranslator<Decision>,
  payload: unknown,
  env: HookEnv,
  processCwd: string,
  deps: RuntimeGuardDeps = {},
): Promise<Decision | null> {
  const input = isRecord(payload) ? payload : null;
  const cwd = input && typeof input.cwd === "string" && input.cwd ? input.cwd : processCwd;
  /**
   * The launch environment is judged against the hook's own folder, as Claude's
   * hook does: a payload `cwd` elsewhere must not strip it and turn the guard off.
   */
  guardLaunchEnvironment(env, processCwd);
  if (!env.MATE_ARTIFACT_PATH && !servedBy(env, cwd) && !servedBy(env, processCwd)) return null;
  const toolCall = input ? translator.toolCall(input) : null;
  if (!toolCall) return guardFailure(translator, "the hook payload has no readable tool call");

  try {
    const call = translator.translate(toolCall.name, toolCall.args, cwd);
    if (!call) return null;
    const wiring = translator.touchesWiring(call);
    if (wiring) return translator.respond(translator.wiringRefusal(wiring));
    // A search is judged once per include glob: the Claude check reads one glob per call.
    const searches =
      call.tool_name === "Grep" && Array.isArray(call.tool_input.globs)
        ? (call.tool_input.globs as string[]).map((glob) => ({
            ...call,
            tool_input: { path: call.tool_input.path, glob },
          }))
        : [];
    for (const search of searches.slice(1)) {
      const refused = await judge(translator, search, input, env, cwd, deps);
      if (refused) return refused;
    }
    const first =
      searches[0] ??
      (call.tool_name === "Grep"
        ? { ...call, tool_input: { path: call.tool_input.path, glob: "" } }
        : call);
    return await judge(translator, first, input, env, cwd, deps);
  } catch (error) {
    return guardFailure(translator, errorMessage(error));
  }
}

async function judge<Decision>(
  translator: RuntimeGuardTranslator<Decision>,
  call: ClaudeCall,
  input: Record<string, unknown> | null,
  env: HookEnv,
  cwd: string,
  deps: RuntimeGuardDeps,
): Promise<Decision | null> {
  const outcome = await (deps.evaluate ?? evaluate)(
    { ...call, cwd, session_id: translator.sessionId(input) },
    env,
    cwd,
    { runtime: translator.runtime, stateRoots: translator.stateRoots(env) },
  );
  if (outcome.exitCode === 0) return null;
  return translator.respond(outcome.stderr.trim() || `${FRAMEWORK_NAME} refused this tool call.`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Shim entry: always exits zero, so the verdict travels only on stdout. */
export async function runRuntimeGuard<Decision>(
  translator: RuntimeGuardTranslator<Decision>,
): Promise<number> {
  const raw = await readStdin();
  let payload: unknown = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }
  let decision: Decision | null;
  try {
    decision = await decideRuntimeToolCall(translator, payload, process.env, process.cwd());
  } catch (error) {
    decision = guardFailure(translator, errorMessage(error));
  }
  if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`);
  return 0;
}
