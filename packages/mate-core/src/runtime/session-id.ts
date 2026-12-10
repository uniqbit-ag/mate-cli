import type { SessionRuntime } from "./session-registry";

/** Runtimes whose session id Mate reads; pi and agy sessions are not stored in the session list. */
export type AgentSessionRuntime = SessionRuntime | "pi" | "agy";

/**
 * Set by Claude Code and OpenCode (undocumented), pi (documented) and Antigravity CLI
 * (undocumented, reported by agent detectors) for the processes their sessions start.
 */
const SESSION_ID_VARIABLES = [
  ["CLAUDE_CODE_SESSION_ID", "claude"],
  ["OPENCODE_SESSION_ID", "opencode"],
  ["PI_SESSION_ID", "pi"],
  ["ANTIGRAVITY_TRAJECTORY_ID", "agy"],
] as const satisfies readonly (readonly [string, AgentSessionRuntime])[];

export function currentSession(
  env: Record<string, string | undefined>,
): { id: string; runtime: AgentSessionRuntime } | null {
  for (const [name, runtime] of SESSION_ID_VARIABLES) {
    const value = env[name]?.trim();
    if (value) return { id: value, runtime };
  }
  return null;
}

/** For a process Mate starts itself, which must not count as the agent's command. */
export function withoutSessionIds(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...env };
  for (const [name] of SESSION_ID_VARIABLES) delete rest[name];
  return rest;
}
