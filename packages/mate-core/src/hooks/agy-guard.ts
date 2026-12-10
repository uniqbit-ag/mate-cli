/**
 * Antigravity CLI's `PreToolUse` guard: translates an `agy` tool call into the
 * Claude tool call `validate-artifact-path` judges, so both runtimes run one
 * set of checks (secrets, commit attribution, artifact placement, forked
 * companion). A refusal is `{"decision":"deny","reason":…}` on stdout.
 */
import os from "node:os";
import path from "node:path";

import { readCompanionRuntimeContext } from "../runtime/env";
import { errorMessage } from "../runtime/error-message";
import { FRAMEWORK_NAME } from "../runtime/framework";
import { guardLaunchEnvironment } from "../runtime/launch-env-guard";
import type { HookEnv } from "./hook-io";
import { evaluate } from "./validate-artifact-path";

export interface AgyDecision {
  decision: "deny";
  reason: string;
}

type Args = Record<string, unknown>;

interface ClaudeCall {
  tool_name: string;
  tool_input: Args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A call whose arguments the guard cannot judge with certainty; it is denied. */
class UnreadableCall extends Error {}

/**
 * The one string argument among `names`, matched case-insensitively. Two
 * aliases with different values, or a non-string value, leave it unclear which
 * one `agy` uses, so the call is refused rather than judged on a guess.
 */
function arg(args: Args, ...names: string[]): string {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const values = new Set<string>();
  for (const [key, value] of Object.entries(args)) {
    if (!wanted.has(key.toLowerCase())) continue;
    if (typeof value !== "string") throw new UnreadableCall(`argument \`${key}\` is not text`);
    values.add(value);
  }
  if (values.size > 1) {
    throw new UnreadableCall(`arguments ${names.join("/")} disagree`);
  }
  return [...values][0] ?? "";
}

/** Every string among `names`, from a string or an array of strings. */
function globs(args: Args, ...names: string[]): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const found: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (!wanted.has(key.toLowerCase())) continue;
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      if (typeof entry !== "string") throw new UnreadableCall(`argument \`${key}\` is not text`);
      found.push(entry);
    }
  }
  return found;
}

const PATH_KEYS = ["Path", "AbsolutePath", "FilePath", "TargetFile", "File", "file_path"];

/**
 * Relative paths resolve against the agent's folder. `~` is not expanded:
 * `agy` does not document expanding it, and a literal `~` folder judged as the
 * home folder would dodge the checks for a file that lands in the repository.
 */
function absolute(target: string, cwd: string): string {
  if (!target) return "";
  return path.isAbsolute(target) ? target : path.resolve(cwd, target);
}

/** A file tool's target; a call naming none is refused, never waved through. */
function requiredFile(args: Args, cwd: string): string {
  const target = absolute(arg(args, ...PATH_KEYS), cwd);
  if (!target) throw new UnreadableCall("the call names no file");
  return target;
}

/** The text an edit writes, for the secret guard's content checks. */
function editedText(args: Args): string {
  const direct = arg(args, "Replacement", "ReplacementContent", "new_string");
  if (direct) return direct;
  const chunks = Object.entries(args).find(([key]) => key.toLowerCase() === "replacementchunks");
  if (!chunks || !Array.isArray(chunks[1])) return "";
  return chunks[1]
    .map((chunk) => (isRecord(chunk) ? arg(chunk, "ReplacementContent", "Replacement") : ""))
    .join("\n");
}

/**
 * `agy`'s documented tools, plus the Antigravity names older builds still
 * use, as the Claude tool the guard knows. `null` for a tool it does not judge.
 */
export function toClaudeCall(name: string, args: Args, cwd: string): ClaudeCall | null {
  const file = () => requiredFile(args, cwd);
  switch (name) {
    case "run_command": {
      const command = arg(args, "CommandLine", "command");
      if (!command.trim()) throw new UnreadableCall("the call names no command");
      return { tool_name: "Bash", tool_input: { command } };
    }
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
      return { tool_name: "Read", tool_input: { file_path: file() } };
    case "write_file":
    case "write_to_file":
      return {
        tool_name: "Write",
        tool_input: { file_path: file(), content: arg(args, "Content", "CodeContent") },
      };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return {
        tool_name: "Edit",
        tool_input: {
          file_path: file(),
          old_string: arg(args, "Target", "TargetContent", "old_string"),
          new_string: editedText(args),
        },
      };
    case "grep_search":
    case "codebase_search": {
      const searchPath = absolute(arg(args, "SearchPath", "Path", "SearchDirectory"), cwd) || cwd;
      const patterns = globs(args, "Includes", "Include", "Glob", "TargetDirectories");
      return {
        tool_name: "Grep",
        tool_input: { path: searchPath, glob: patterns[0] ?? "", globs: patterns },
      };
    }
    default:
      return null;
  }
}

/** The tools the hook's matcher sends to the guard. */
export { AGY_GUARDED_TOOLS } from "../runtime/agy-tools";

function deny(reason: string): AgyDecision {
  return { decision: "deny", reason };
}

function failure(detail: string): AgyDecision {
  return deny(`${FRAMEWORK_NAME} guard failed: ${detail}; run \`${FRAMEWORK_NAME} doctor\``);
}

/**
 * Mate's own hook wiring: a session that rewrites it could switch its guard off
 * for the next call. Shell commands are matched best effort, by the names they
 * mention next to a writing operation.
 */
const GUARD_WIRING = [".agents/hooks.json", `${path.sep}agy-hooks${path.sep}`];
const WRITING_SHELL = />|\b(tee|rm|mv|cp|ln|truncate|chmod|install|dd)\b|\bsed\s+-i/;

function touchesGuardWiring(call: ClaudeCall): string | null {
  const { tool_name: tool, tool_input: input } = call;
  if (tool === "Write" || tool === "Edit") {
    const target = path.normalize(String(input.file_path ?? ""));
    if (target.endsWith(path.join(".agents", "hooks.json")) || target.includes(GUARD_WIRING[1]!)) {
      return target;
    }
  }
  if (tool === "Bash") {
    const command = String(input.command ?? "");
    const named = command.includes(".agents/hooks.json") || command.includes("agy-hooks");
    if (named && WRITING_SHELL.test(command)) return command;
  }
  return null;
}

/** Whether a Mate context covers `folder`; an error reading it counts as covered. */
function servedBy(env: HookEnv, folder: string): boolean {
  try {
    return Boolean(readCompanionRuntimeContext(env, folder).companionPath);
  } catch {
    return true;
  }
}

/**
 * The verdict for one `PreToolUse` payload, `null` to let the call run. Fails
 * open only where no Mate context resolves; inside one, a payload it cannot
 * read or an evaluation that throws denies the call.
 */
export async function decideAgyToolCall(
  payload: unknown,
  env: HookEnv,
  processCwd: string,
  deps: { evaluate?: typeof evaluate } = {},
): Promise<AgyDecision | null> {
  const input = isRecord(payload) ? payload : null;
  const cwd = input && typeof input.cwd === "string" && input.cwd ? input.cwd : processCwd;
  /**
   * The launch environment is judged against the hook's own folder, as Claude's
   * hook does: a payload `cwd` elsewhere must not strip it and turn the guard off.
   */
  guardLaunchEnvironment(env, processCwd);
  if (!env.MATE_ARTIFACT_PATH && !servedBy(env, cwd) && !servedBy(env, processCwd)) return null;
  const toolCall = input && isRecord(input.toolCall) ? input.toolCall : null;
  if (!toolCall || typeof toolCall.name !== "string") {
    return failure("the hook payload has no readable tool call");
  }

  try {
    const args = isRecord(toolCall.args) ? toolCall.args : {};
    const call = toClaudeCall(toolCall.name, args, cwd);
    if (!call) return null;
    const wiring = touchesGuardWiring(call);
    if (wiring) {
      return deny(
        `${FRAMEWORK_NAME} guardrail: ${wiring} wires ${FRAMEWORK_NAME}'s guard into Antigravity CLI; an agent may not change it. Ask the user to change it, or run \`${FRAMEWORK_NAME} wrap\` to restore it.`,
      );
    }
    // A search is judged once per include glob: the Claude check reads one glob per call.
    const searches =
      call.tool_name === "Grep" && Array.isArray(call.tool_input.globs)
        ? (call.tool_input.globs as string[]).map((glob) => ({
            ...call,
            tool_input: { path: call.tool_input.path, glob },
          }))
        : [];
    for (const search of searches.slice(1)) {
      const refused = await judge(search, input, env, cwd, deps);
      if (refused) return refused;
    }
    const first =
      searches[0] ??
      (call.tool_name === "Grep"
        ? { ...call, tool_input: { path: call.tool_input.path, glob: "" } }
        : call);
    return await judge(first, input, env, cwd, deps);
  } catch (error) {
    return failure(errorMessage(error));
  }
}

async function judge(
  call: ClaudeCall,
  input: Record<string, unknown> | null,
  env: HookEnv,
  cwd: string,
  deps: { evaluate?: typeof evaluate },
): Promise<AgyDecision | null> {
  const outcome = await (deps.evaluate ?? evaluate)(
    {
      ...call,
      cwd,
      session_id: typeof input?.conversationId === "string" ? input.conversationId : "",
    },
    env,
    cwd,
    {
      runtime: "agy",
      stateRoots: [path.join(env.HOME || os.homedir(), ".gemini")],
    },
  );
  if (outcome.exitCode === 0) return null;
  return deny(outcome.stderr.trim() || `${FRAMEWORK_NAME} refused this tool call.`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Shim entry: always exits zero, so the verdict travels only on stdout. */
export async function run(): Promise<number> {
  const raw = await readStdin();
  let payload: unknown = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    payload = null;
  }
  let decision: AgyDecision | null;
  try {
    decision = await decideAgyToolCall(payload, process.env, process.cwd());
  } catch (error) {
    decision = failure(errorMessage(error));
  }
  if (decision) process.stdout.write(`${JSON.stringify(decision)}\n`);
  return 0;
}
