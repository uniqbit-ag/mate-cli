import fs from "node:fs/promises";
import path from "node:path";

import type { Context } from "@opencode/plugin/promise/plugin";

import { changeFolderNames, changeFolders } from "../runtime/workflow/change-folders";
import type { NextHandoff } from "../runtime/workflow/next-handoff-process";
import {
  finishTurn,
  noteRecorded,
  noteShell,
  noteSkill,
  startTurn,
  turnHooksEnabled,
  type Turn,
} from "../runtime/workflow/turn";
import { record, text } from "../runtime/json-fields";
import { companionHasOpenSpec } from "../runtime/policy";
import { mateHome } from "../runtime/runtime-directory";
import {
  isPrivateDir,
  readTurnNotes,
  sessionFileName,
  turnStateDir,
} from "../runtime/turn-state.mjs";
import {
  builtinWorkflow,
  pathWorkflows,
  readWorkflows,
  type WorkflowPathsVerdict,
} from "../runtime/workflow/declaration";

export { spawnNextHandoff } from "../runtime/workflow/next-handoff-process";

export const HANDOFF_CHECK = "Mate hand-off check";

export interface TurnHookDeps {
  companionPath: string;
  nextHandoff: NextHandoff;
  readWorkflows?: (companionPath: string) => WorkflowPathsVerdict;
  /** The names of the companion's change folders; as `mate workflow next` finds them by default. */
  workNames?: () => Promise<string[]>;
  switchEnv?: Record<string, string | undefined>;
  /** Where `mate workflow done` notes a session's steps; `<mate home>/turn-hooks` by default. */
  stateDir?: string;
  /** Told when a turn's check ends, whatever it decided. */
  checked?: (sessionID: string) => void;
}

interface SessionTurn {
  turn: Turn;
  prompt: string;
  sentBack: boolean;
  noting: Promise<void>;
  declared?: WorkflowPathsVerdict;
}

interface TurnEvent {
  type?: string;
  data?: {
    sessionID?: string;
    inboxID?: string;
    item?: { type?: string };
  };
}

interface ContextMessage {
  type?: string;
  content?: { type?: string; text?: unknown }[];
}

const SHELL_TOOLS = new Set(["shell", "bash"]);

function workflowsFor(declared: WorkflowPathsVerdict, companionPath: string) {
  if (!declared.ok) return companionHasOpenSpec(companionPath) ? [builtinWorkflow()] : [];
  return declared.paths ? pathWorkflows(declared.paths) : [];
}

/** The text a prompt carries; OpenCode quotes a `run` message. */
function promptText(prompt: unknown): string {
  return text(record(prompt).text).replace(/^"([\s\S]*)"$/, "$1");
}

/** The assistant text after the last user or synthetic message: the finished turn's response. */
export function turnResponse(messages: readonly ContextMessage[]): string {
  const start = messages.findLastIndex((m) => m.type === "user" || m.type === "synthetic");
  return messages
    .slice(start + 1)
    .filter((m) => m.type === "assistant")
    .flatMap((m) => (m.content ?? []).filter((part) => part.type === "text"))
    .map((part) => text(part.text))
    .join("\n");
}

/**
 * Registers the turn hook; returns the cleanup that ends its event subscription. Hooks fire for
 * this location's sessions only, so only a session with noted state is ever checked.
 */
export async function registerTurnHook(api: Context, deps: TurnHookDeps): Promise<() => void> {
  if (!turnHooksEnabled(deps.switchEnv ?? process.env)) return () => {};
  const directory = api.location.directory;
  const read = deps.readWorkflows ?? readWorkflows;
  const declaredFor = (entry: SessionTurn) => (entry.declared ??= read(deps.companionPath));
  const workNames = (entry: SessionTurn): Promise<string[]> => {
    if (deps.workNames) return deps.workNames();
    return Promise.all(
      workflowsFor(declaredFor(entry), deps.companionPath).map((workflow) =>
        changeFolderNames(deps.companionPath, changeFolders(workflow)),
      ),
    ).then((names) => [...new Set(names.flat())].toSorted());
  };

  const stateDir = deps.stateDir ?? turnStateDir(mateHome());
  const stateFile = (sessionID: string) => path.join(stateDir, sessionFileName(sessionID));
  const clearNotes = async (sessionID: string) => {
    if (!isPrivateDir(await fs.lstat(stateDir), process.getuid?.())) return;
    await fs.rm(stateFile(sessionID), { force: true });
  };

  const turns = new Map<string, SessionTurn>();
  const undeliveredPrompts = new Map<string, Set<string>>();

  await api.session.hook("prompt", async (event) => {
    const prompt = promptText(event.prompt);
    const entry: SessionTurn = {
      turn: startTurn(prompt),
      prompt,
      sentBack: false,
      noting: clearNotes(event.sessionID).catch(() => {}),
    };
    turns.set(event.sessionID, entry);
    await entry.noting;
  });

  const changeIn = async (entry: SessionTurn): Promise<string> => {
    const names = new Set(await workNames(entry));
    return entry.prompt.split(/[\s"'`]+/).find((word) => word && names.has(word)) ?? "";
  };

  await api.tool.hook("execute.after", async (event) => {
    const entry = turns.get(event.sessionID);
    if (!entry || event.status !== "completed") return;
    const input = record(event.input);
    entry.noting = entry.noting
      .then(async () => {
        if (SHELL_TOOLS.has(event.tool)) {
          entry.turn = noteShell(entry.turn, text(input.command));
        } else if (event.tool === "skill") {
          const skill = text(input.id).split(":").at(-1) ?? "";
          entry.turn = noteSkill(entry.turn, skill, await changeIn(entry));
        }
      })
      .catch(() => {});
    await entry.noting;
  });

  const check = async (sessionID: string) => {
    const entry = turns.get(sessionID);
    if (!entry) return;
    const finish = () => {
      if (turns.get(sessionID) === entry) turns.delete(sessionID);
    };
    await entry.noting;
    let turn: Turn = { ...entry.turn, recorded: [] };
    for (const note of await readTurnNotes(stateFile(sessionID))) {
      turn = noteRecorded(turn, note.recorded);
    }
    const verdict = await finishTurn(
      turn,
      {
        companionPath: deps.companionPath,
        again: entry.sentBack,
        runtime: "opencode",
        response: async () =>
          turnResponse((await api.session.context({ sessionID })) as unknown as ContextMessage[]),
        fetchHandoff: async (query) =>
          deps.nextHandoff(query.change, directory, query.after, query.workflow),
        judges: async () => {
          const session = await api.session.get({ sessionID });
          return !session.parentID && session.location?.directory === directory;
        },
      },
      { readWorkflows: () => declaredFor(entry) },
    );
    if (verdict.kind !== "sendBack") return finish();
    if ((undeliveredPrompts.get(sessionID)?.size ?? 0) > 0 || turns.get(sessionID) !== entry)
      return;
    entry.sentBack = true;
    entry.declared = undefined;
    await api.session.synthetic({
      sessionID,
      text: verdict.reason,
      description: HANDOFF_CHECK,
      resume: true,
    });
  };

  const controller = new AbortController();
  void (async () => {
    try {
      for await (const raw of api.event.subscribe({ signal: controller.signal })) {
        const event = raw as TurnEvent;
        const id = event.data?.sessionID;
        if (!id) continue;
        if (event.type === "session.inbox.enqueued" && event.data?.item?.type === "user") {
          const inbox = event.data.inboxID;
          if (inbox)
            undeliveredPrompts.set(id, (undeliveredPrompts.get(id) ?? new Set()).add(inbox));
        } else if (event.type === "session.inbox.delivered" && event.data?.inboxID) {
          undeliveredPrompts.get(id)?.delete(event.data.inboxID);
        } else if (event.type === "session.execution.succeeded") {
          void check(id)
            .catch(() => {})
            .finally(() => deps.checked?.(id));
        } else if (
          event.type?.startsWith("session.execution.") &&
          event.type !== "session.execution.started"
        ) {
          turns.delete(id);
        } else if (event.type === "session.deleted") {
          turns.delete(id);
          undeliveredPrompts.delete(id);
        }
      }
    } catch {}
  })();
  return () => controller.abort();
}
