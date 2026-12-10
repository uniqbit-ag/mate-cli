import { sessionIdVariables, type SessionIdRuntime } from "./agent-runtimes";

/** Runtimes whose session id Mate reads; only some keep a session list (`sessionList`). */
export type AgentSessionRuntime = SessionIdRuntime;

/**
 * Set by Claude Code and OpenCode (undocumented), pi (documented) and Antigravity CLI
 * (undocumented, reported by agent detectors) for the processes their sessions start.
 */
const SESSION_ID_VARIABLES = sessionIdVariables();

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
