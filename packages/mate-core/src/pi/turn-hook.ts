/**
 * The turn hook in pi: notes the step a prompt starts and each `mate workflow done` the bash tool
 * runs, and when a turn completes decides as the Claude `Stop` hook does. Where that hook blocks,
 * it appends one hand-off message and continues the agent. Records nothing; any failure leaves
 * the session alone.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { record, text } from "../runtime/json-fields";
import { mateHome } from "../runtime/runtime-directory";
import {
  isPrivateDir,
  readTurnNotes,
  sessionFileName,
  turnStateDir,
} from "../runtime/turn-state.mjs";
import type { WorkflowPathsVerdict } from "../runtime/workflow/declaration";
import {
  defaultMateBin,
  spawnNextHandoff,
  type NextHandoff,
} from "../runtime/workflow/next-handoff-process";
import {
  finishTurn,
  noteRecorded,
  noteShell,
  startTurn,
  turnHooksEnabled,
  type Turn,
} from "../runtime/workflow/turn";
import type { ExtensionAPI, PiBoundaryResult, PiHookContext, PiLlmMessage } from "./pi-api";

export const HANDOFF_CHECK = "mate-handoff-check";

export interface TurnHookDeps {
  env: Record<string, string | undefined>;
  /** The companion the session belongs to; undefined while unresolved or for an unmanaged session. */
  companionPath: () => string | undefined;
  /** `mate workflow next` through the session's `mate`, with pi named as the runtime, by default. */
  nextHandoff?: NextHandoff;
  readWorkflows?: (companionPath: string) => WorkflowPathsVerdict;
  /** Where `mate workflow done` notes a session's steps; `<mate home>/turn-hooks` by default. */
  stateDir?: string;
}

interface SessionTurn {
  turn: Turn;
  sentBack: boolean;
}

/** The assistant text after the last user message: the finished run's response. */
export function turnResponse(messages: readonly PiLlmMessage[]): string {
  const start = messages.findLastIndex((message) => message.role === "user");
  return messages
    .slice(start + 1)
    .filter((message) => message.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => message.content as unknown[])
    .filter((part) => record(part).type === "text")
    .map((part) => text(record(part).text))
    .join("\n");
}

/**
 * Runs a handler so that nothing it throws reaches pi's agent loop; the user is told instead,
 * and the handler's result is dropped.
 */
async function guarded<Result>(
  ctx: PiHookContext,
  name: string,
  handler: () => Promise<Result>,
): Promise<Result | undefined> {
  try {
    return await handler();
  } catch (error) {
    try {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Mate hand-off check failed in ${name}: ${reason}`, "warning");
    } catch {
      /* nothing left to tell */
    }
    return undefined;
  }
}

/**
 * Registers the turn hook. A turn is kept per session from its prompt to the first check that
 * does not send it back; a send-back continues the same turn, which is how the hook sees its
 * second check.
 */
export function registerTurnHook(pi: ExtensionAPI, deps: TurnHookDeps): void {
  if (!turnHooksEnabled(deps.env)) return;
  const stateDir = deps.stateDir ?? turnStateDir(mateHome());
  const stateFile = (sessionId: string) => path.join(stateDir, sessionFileName(sessionId));
  const nextHandoff: NextHandoff =
    deps.nextHandoff ??
    ((change, folder, after, workflow) =>
      spawnNextHandoff(defaultMateBin(deps.env), { ...deps.env, MATE_AGENT_RUNTIME: "pi" })(
        change,
        folder,
        after,
        workflow,
      ));
  const turns = new Map<string, SessionTurn>();

  /** Drops an earlier turn's notes; only in a private folder, as the Claude shim does. */
  const clearNotes = async (sessionId: string) => {
    const stat = await fs.lstat(stateDir).catch(() => null);
    if (!stat || !isPrivateDir(stat, process.getuid?.())) return;
    await fs.rm(stateFile(sessionId), { force: true });
  };

  pi.on("input", (event, ctx) =>
    guarded(ctx, "input", async () => {
      // The hook's own send-back is part of the turn it continues.
      if (event.source === "extension" || !deps.companionPath()) return;
      const sessionId = ctx.sessionManager.getSessionId();
      // A message queued into a running turn is part of it: starting over would lose its step and notes.
      if (event.streamingBehavior && turns.has(sessionId)) return;
      turns.set(sessionId, { turn: startTurn(event.text), sentBack: false });
      await clearNotes(sessionId);
    }).then(() => undefined),
  );

  pi.on("tool_result", (event, ctx) =>
    guarded(ctx, "tool_result", async () => {
      if (event.toolName !== "bash" || event.isError || !deps.companionPath()) return;
      const entry = turns.get(ctx.sessionManager.getSessionId());
      if (entry) entry.turn = noteShell(entry.turn, text(event.input.command));
    }).then(() => undefined),
  );

  pi.on("agent_before_settle", (event, ctx) =>
    guarded<PiBoundaryResult | undefined>(ctx, "agent_before_settle", async () => {
      const companionPath = deps.companionPath();
      const sessionId = ctx.sessionManager.getSessionId();
      const entry = turns.get(sessionId);
      if (!companionPath || !entry) return undefined;
      // A failed or interrupted run is the user's to handle.
      if (event.outcome !== "completed") {
        turns.delete(sessionId);
        return undefined;
      }
      // Ended unless sent back below, also when the check throws: a failed check is not retried.
      let sentBack = false;
      try {
        // Read afresh at each check, so a send-back's second check counts each record once.
        let turn: Turn = { ...entry.turn, recorded: [] };
        for (const note of await readTurnNotes(stateFile(sessionId))) {
          turn = noteRecorded(turn, note.recorded);
        }
        const verdict = await finishTurn(
          turn,
          {
            companionPath,
            again: entry.sentBack,
            runtime: "pi",
            response: async () => turnResponse(event.context.llmMessages),
            fetchHandoff: async (query) =>
              nextHandoff(query.change, ctx.cwd, query.after, query.workflow),
          },
          deps.readWorkflows ? { readWorkflows: deps.readWorkflows } : {},
        );
        if (verdict.kind === "sendBack" && !entry.sentBack) {
          entry.sentBack = sentBack = true;
          return {
            entries: [
              ...event.entries,
              {
                type: "custom_message",
                customType: HANDOFF_CHECK,
                content: verdict.reason,
                display: true,
              },
            ],
            continue: true,
          };
        }
        if (verdict.kind === "notice") ctx.ui.notify(verdict.text);
        return undefined;
      } finally {
        // A prompt that arrived during the check owns the entry now.
        if (!sentBack && turns.get(sessionId) === entry) turns.delete(sessionId);
      }
    }).then((result) => result ?? undefined),
  );
}
