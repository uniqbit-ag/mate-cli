/**
 * Antigravity CLI's `PreToolUse` guard translator for `runRuntimeGuard`: an `agy` tool call as
 * the Claude tool call `validate-artifact-path` judges. A refusal is
 * `{"decision":"deny","reason":…}` on stdout.
 */
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../runtime/framework";
import type { HookEnv } from "./hook-io";
import {
  decideRuntimeToolCall,
  isRecord,
  runRuntimeGuard,
  UnreadableCall,
  type ClaudeCall,
  type GuardArgs as Args,
  type RuntimeGuardDeps,
  type RuntimeGuardTranslator,
} from "./runtime-guard";

export interface AgyDecision {
  decision: "deny";
  reason: string;
}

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

export const agyGuardTranslator: RuntimeGuardTranslator<AgyDecision> = {
  runtime: "agy",
  stateRoots: (env) => [path.join(env.HOME || os.homedir(), ".gemini")],
  toolCall(payload) {
    const call = isRecord(payload.toolCall) ? payload.toolCall : null;
    if (!call || typeof call.name !== "string") return null;
    return { name: call.name, args: isRecord(call.args) ? call.args : {} };
  },
  sessionId: (payload) =>
    typeof payload?.conversationId === "string" ? payload.conversationId : "",
  translate: toClaudeCall,
  touchesWiring: touchesGuardWiring,
  wiringRefusal: (target) =>
    `${FRAMEWORK_NAME} guardrail: ${target} wires ${FRAMEWORK_NAME}'s guard into Antigravity CLI; an agent may not change it. Ask the user to change it, or run \`${FRAMEWORK_NAME} wrap\` to restore it.`,
  respond: (reason) => ({ decision: "deny", reason }),
};

/** The verdict for one `PreToolUse` payload, `null` to let the call run. */
export function decideAgyToolCall(
  payload: unknown,
  env: HookEnv,
  processCwd: string,
  deps: RuntimeGuardDeps = {},
): Promise<AgyDecision | null> {
  return decideRuntimeToolCall(agyGuardTranslator, payload, env, processCwd, deps);
}

/** Shim entry: always exits zero, so the verdict travels only on stdout. */
export function run(): Promise<number> {
  return runRuntimeGuard(agyGuardTranslator);
}
