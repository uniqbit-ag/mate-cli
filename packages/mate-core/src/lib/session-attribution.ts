import fs from "node:fs/promises";

import { currentSession } from "../runtime/session-id";
import {
  patchSession,
  type RegisteredSession,
  type WriteOptions,
} from "../runtime/session-registry";

export { currentSession };

export function currentSessionId(env: Record<string, string | undefined>): string | null {
  return currentSession(env)?.id ?? null;
}

export interface Attribution {
  change: string;
  /** The worktree the session is about to move to, with its branch. */
  move?: { cwd: string; branch: string };
}

/**
 * Records the change against the agent session the command runs in. Null and no
 * write outside an agent session or for an unregistered id. Never throws.
 */
export async function attributeCurrentSession(
  attribution: Attribution,
  env: Record<string, string | undefined> = process.env,
  options: WriteOptions = { lock: { waitMs: 2000 } },
): Promise<RegisteredSession | null> {
  const id = currentSessionId(env);
  if (!id) return null;
  try {
    const cwd = attribution.move ? await fs.realpath(attribution.move.cwd) : undefined;
    return await patchSession(
      id,
      {
        change: attribution.change,
        ...(attribution.move ? { cwd, branch: attribution.move.branch } : {}),
      },
      options,
    );
  } catch {
    return null;
  }
}
