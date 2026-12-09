import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { appendTurnNote, sessionFileName } from "../runtime/turn-state.mjs";
import type { PrintedHandoff } from "../runtime/workflow/turn";
import { registerTurnHook, type TurnHookDeps } from "./turn-hook";

const DECLARED = `version: 1
stages:
  - id: security-review
    steps: [{ skill: acme-security-review }]
  - id: apply
    steps: [{ skill: mate-apply-change }]
  - id: submit
    artifact: openspec
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

const HANDOFF: PrintedHandoff = {
  handoff: "## Next steps\n1. @mate-submit-change acme-fix",
  actions: [{ skill: "mate-submit-change", change: "acme-fix" }],
};

const SESSION = "acme-session-1";
const REPORT = "mate workflow done mate-apply-change acme-fix";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A pi that only records the handlers registered on it, so a test fires the events itself. */
function fakePi(sessionId = SESSION) {
  let current = sessionId;
  const handlers = new Map<string, Handler>();
  const notices: string[] = [];
  const ctx = {
    cwd: "/acme/app",
    ui: { notify: (message: string) => void notices.push(message) },
    sessionManager: { getSessionId: () => current },
  };
  const pi = { on: (name: string, handler: Handler) => void handlers.set(name, handler) };
  const fire = async (name: string, event: unknown) => handlers.get(name)?.(event, ctx);
  return {
    pi: pi as never,
    handlers,
    notices,
    /** Switches the session the next events belong to, as a fork or resume does in one pi runtime. */
    switchTo: (next: string) => void (current = next),
    input: (text: string, source = "interactive", streamingBehavior?: "steer" | "followUp") =>
      fire("input", { type: "input", text, source, streamingBehavior }),
    bash: (command: string, isError = false) =>
      fire("tool_result", { type: "tool_result", toolName: "bash", input: { command }, isError }),
    settle: (response: string, outcome = "completed") =>
      fire("agent_before_settle", {
        type: "agent_before_settle",
        outcome,
        continue: false,
        entries: [],
        context: {
          llmMessages: [
            { role: "user", content: "go" },
            { role: "assistant", content: [{ type: "text", text: response }] },
          ],
        },
      }) as Promise<{ entries?: { content?: string }[]; continue?: boolean } | undefined>,
  };
}

let root: string;
let companion: string;
let stateDir: string;
let asked: string[];
let deps: TurnHookDeps;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-pi-turn-"));
  companion = path.join(root, "companion");
  stateDir = path.join(root, "state");
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.writeFile(path.join(companion, ".mate", "config", "workflow.yaml"), DECLARED);
  await fs.mkdir(path.join(companion, "openspec", "changes", "acme-fix"), { recursive: true });
  asked = [];
  deps = {
    env: {},
    companionPath: () => companion,
    stateDir,
    nextHandoff: async (change, _folder, after) => {
      asked.push(`${change}|${after ?? ""}`);
      return change === "acme-fix" ? HANDOFF : null;
    },
  };
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("the pi turn hook", () => {
  test("sends a reported step without a final section back once, then shows the notice", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);

    await session.input("go");
    await session.bash(REPORT);
    const first = await session.settle("all done");

    expect(first?.continue).toBe(true);
    const added = first?.entries?.at(-1) as Record<string, unknown>;
    expect(added).toMatchObject({ type: "custom_message", display: true });
    expect(String(added.content)).toContain("## Next steps");
    expect(String(added.content)).toContain("mate-submit-change acme-fix");
    expect(asked).toContain("acme-fix|mate-apply-change");

    const second = await session.settle("still nothing");

    expect(second).toBeUndefined();
    expect(session.notices).toHaveLength(1);
    expect(session.notices[0]).toStartWith("Mate hand-off:");
  });

  test("passes every turn of a companion without a workflow", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, { ...deps, readWorkflow: () => ({ ok: true, workflow: null }) });
    await session.input("go");
    await session.bash(REPORT);
    expect(await session.settle("all done")).toBeUndefined();
    expect(asked).toEqual([]);
    expect(session.notices).toEqual([]);
  });

  test("never sends a turn back twice", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await session.bash(REPORT);
    expect((await session.settle("a"))?.continue).toBe(true);
    expect(await session.settle("b")).toBeUndefined();

    // The turn ended with the notice; a settle with no new prompt has nothing to judge.
    expect(await session.settle("c")).toBeUndefined();
    expect(session.notices).toHaveLength(1);
  });

  test("lets the turn settle once the reply carries the section", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await session.bash(REPORT);
    expect((await session.settle("done"))?.continue).toBe(true);

    const second = await session.settle(
      "done\n\n## Next steps\n1. /skill:mate-submit-change acme-fix",
    );

    expect(second).toBeUndefined();
    expect(session.notices).toEqual([]);
  });

  test("reads the steps `mate workflow done` recorded for the session", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await appendTurnNote(path.join(stateDir, sessionFileName(SESSION)), {
      recorded: [{ skill: "mate-apply-change", change: "acme-fix" }],
    });

    const verdict = await session.settle("done");

    expect(verdict?.continue).toBe(true);
  });

  test("a new prompt drops the notes an earlier turn left", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await appendTurnNote(path.join(stateDir, sessionFileName(SESSION)), {
      recorded: [{ skill: "mate-apply-change", change: "acme-fix" }],
    });

    await session.input("go");

    expect(await session.settle("done")).toBeUndefined();
  });

  test("passes a Mate stage skill that did not report, and a turn that listed its next steps", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);

    await session.input("/skill:mate-explore-change acme-fix");
    expect(await session.settle("what do you want to explore?")).toBeUndefined();

    await session.input("/skill:mate-apply-change acme-fix");
    await session.bash(REPORT);
    const verdict = await session.settle(
      "done\n\n## Next steps\n1. /skill:mate-submit-change acme-fix",
    );

    expect(verdict).toBeUndefined();
    expect(session.notices).toEqual([]);
  });

  test("does nothing when MATE_TURN_HOOKS is off", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, { ...deps, env: { MATE_TURN_HOOKS: "off" } });

    expect(session.handlers.size).toBe(0);
    await session.input("go");
    await session.bash(REPORT);
    expect(await session.settle("done")).toBeUndefined();
    expect(asked).toEqual([]);
  });

  test("does nothing in an unmanaged session and writes no turn state", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, { ...deps, companionPath: () => undefined });

    await session.input("go");
    await session.bash(REPORT);
    expect(await session.settle("done")).toBeUndefined();

    expect(asked).toEqual([]);
    expect(session.notices).toEqual([]);
    expect(await fs.readdir(root)).not.toContain("state");
  });

  test("drops a turn that ended in an error or an abort", async () => {
    for (const outcome of ["error", "aborted"]) {
      const session = fakePi();
      registerTurnHook(session.pi, deps);
      await session.input("go");
      await session.bash(REPORT);

      expect(await session.settle("done", outcome)).toBeUndefined();
      // Dropped, not postponed: a later completed settle without a new prompt has no turn.
      expect(await session.settle("done")).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  test("an input an extension sent does not start a new turn", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await session.bash(REPORT);

    await session.input("/skill:mate-explore-change acme-fix", "extension");

    expect((await session.settle("done"))?.continue).toBe(true);
  });

  test("ignores a failed command, and commands that report nothing", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await session.bash(REPORT, true);
    await session.bash("ls");

    expect(await session.settle("done")).toBeUndefined();
  });

  test("keeps each session's turn apart", async () => {
    const session = fakePi("acme-session-1");
    registerTurnHook(session.pi, deps);

    await session.input("go");
    await session.bash(REPORT);
    session.switchTo("acme-session-2");

    expect(await session.settle("done")).toBeUndefined();

    session.switchTo("acme-session-1");

    expect((await session.settle("done"))?.continue).toBe(true);
  });

  test("a message queued while the agent runs keeps the turn's step and notes", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);
    await session.input("go");
    await appendTurnNote(path.join(stateDir, sessionFileName(SESSION)), {
      recorded: [{ skill: "mate-apply-change", change: "acme-fix" }],
    });

    await session.input("also update the README", "interactive", "steer");
    await session.input("and the changelog", "interactive", "followUp");

    expect((await session.settle("done"))?.continue).toBe(true);
  });

  test("a queued message starts a turn when none is running", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, deps);

    await session.input("go", "interactive", "steer");
    await session.bash(REPORT);

    expect((await session.settle("done"))?.continue).toBe(true);
  });

  test("a settle's cleanup does not delete a turn a new prompt started meanwhile", async () => {
    const session = fakePi();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    registerTurnHook(session.pi, {
      ...deps,
      nextHandoff: async (change, folder, after) => {
        if (calls++ === 0) {
          await gate;
          return null;
        }
        return deps.nextHandoff?.(change, folder, after) ?? null;
      },
    });
    await session.input("go");
    await session.bash(REPORT);

    const first = session.settle("done");
    await session.input("next prompt");
    release();
    await first;
    await session.bash(REPORT);

    expect((await session.settle("done"))?.continue).toBe(true);
  });

  test("never throws into pi when the hand-off lookup fails", async () => {
    const session = fakePi();
    registerTurnHook(session.pi, {
      ...deps,
      nextHandoff: async () => {
        throw new Error("acme boom");
      },
    });
    await session.input("go");
    await session.bash(REPORT);

    expect(await session.settle("done")).toBeUndefined();
    expect(session.notices.join("\n")).toContain("acme boom");
  });
});
