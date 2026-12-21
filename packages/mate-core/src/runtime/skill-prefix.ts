import {
  AGENT_RUNTIMES,
  isAgentRuntime,
  markedRuntime,
  runtimeDefinition,
  type AgentRuntimeId,
} from "./agent-runtimes";

export type AgentRuntime = AgentRuntimeId;

/** Set by Mate's runtime plugins in each shell they spawn. */
export const AGENT_RUNTIME_ENV = "MATE_AGENT_RUNTIME";

export function agentRuntime(env: Record<string, string | undefined>): AgentRuntime {
  const declared = env[AGENT_RUNTIME_ENV];
  if (isAgentRuntime(declared)) return declared;
  return markedRuntime(env) ?? "claude";
}

/** A skill invocation and the change it names; `change` is empty when it names none. */
export interface Invocation {
  skill: string;
  change: string;
}

/** `skill [change]` in the runtime's syntax. */
export function formatInvocation(
  runtime: AgentRuntime,
  skill: string,
  change?: string,
  workflow?: string,
): string {
  return `${runtimeDefinition(runtime).prefix}${skill}${change ? ` ${change}` : ""}${workflow ? ` --workflow ${workflow}` : ""}`;
}

const SKILL = "[a-z0-9][a-z0-9-]*";
const CHANGE = "[A-Za-z0-9][A-Za-z0-9._-]*";
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PREFIX = `(?:${[...new Set(AGENT_RUNTIMES.map((entry) => entry.prefix))]
  .toSorted((a, b) => b.length - a.length)
  .map(escape)
  .join("|")})`;
const PROMPT = new RegExp(`^\\s*${PREFIX}(${SKILL})\\s+["'\`]?(${CHANGE})`);
const ACTION = new RegExp(`^(?:\\d+\\.[ \\t]+)?${PREFIX}(${SKILL})[ \\t]+(${CHANGE})`, "gm");

const CHANGE_WORD = new RegExp(`^${CHANGE}$`);

/** Whether `value` is a change name as an invocation names one: never a flag or shell syntax. */
export function isInvocationChange(value: string): boolean {
  return CHANGE_WORD.test(value);
}

/** The invocation a prompt starts with, in any runtime's syntax, when it names a change. */
export function invokedSkill(prompt: string): Invocation | undefined {
  const match = PROMPT.exec(prompt);
  return match ? { skill: match[1]!, change: match[2]! } : undefined;
}

/** The skill actions of a written section, numbered or bare, that name a change, in any prefix; quotes dropped. */
export function parseInvocations(text: string): Invocation[] {
  return [...text.replace(/["'`]/g, "").matchAll(ACTION)].map((match) => ({
    skill: match[1]!,
    change: match[2]!,
  }));
}

/**
 * Whether `text` names `skill change` after any runtime's prefix, the change ending its word;
 * with no change, the skill alone, followed by anything.
 */
export function namesInvocation(text: string, { skill, change }: Invocation): boolean {
  const tail = change ? `\\s+${escape(change)}` : "";
  return new RegExp(`${PREFIX}${escape(skill)}${tail}(?![\\w-])`).test(text);
}
