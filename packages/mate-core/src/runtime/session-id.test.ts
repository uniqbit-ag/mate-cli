import { describe, expect, test } from "bun:test";

import { currentSession, withoutSessionIds } from "./session-id";

describe("the agent session a command runs in", () => {
  test("is read from pi's PI_SESSION_ID and named pi", () => {
    expect(currentSession({ PI_SESSION_ID: "pi-acme-1" })).toEqual({
      id: "pi-acme-1",
      runtime: "pi",
    });
  });

  test("keeps Claude Code and OpenCode ahead of pi", () => {
    expect(currentSession({ CLAUDE_CODE_SESSION_ID: "c", PI_SESSION_ID: "p" })).toEqual({
      id: "c",
      runtime: "claude",
    });
    expect(currentSession({ OPENCODE_SESSION_ID: "o", PI_SESSION_ID: "p" })).toEqual({
      id: "o",
      runtime: "opencode",
    });
  });

  test("reads the session-id variables in registry order", () => {
    expect(currentSession({ OPENCODE_SESSION_ID: "s1", PI_SESSION_ID: "s2" })).toEqual({
      id: "s1",
      runtime: "opencode",
    });
  });

  test("is read from Antigravity CLI's ANTIGRAVITY_TRAJECTORY_ID and named agy", () => {
    expect(currentSession({ ANTIGRAVITY_TRAJECTORY_ID: "agy-acme-1" })).toEqual({
      id: "agy-acme-1",
      runtime: "agy",
    });
  });

  test("keeps pi and the earlier runtimes ahead of agy", () => {
    expect(currentSession({ PI_SESSION_ID: "p", ANTIGRAVITY_TRAJECTORY_ID: "a" })).toEqual({
      id: "p",
      runtime: "pi",
    });
    expect(currentSession({ CLAUDE_CODE_SESSION_ID: "c", ANTIGRAVITY_TRAJECTORY_ID: "a" })).toEqual(
      {
        id: "c",
        runtime: "claude",
      },
    );
  });

  test("ignores a blank PI_SESSION_ID", () => {
    expect(currentSession({ PI_SESSION_ID: "  " })).toBeNull();
  });

  test("withoutSessionIds strips the pi id with the others", () => {
    const env = withoutSessionIds({
      CLAUDE_CODE_SESSION_ID: "c",
      OPENCODE_SESSION_ID: "o",
      PI_SESSION_ID: "p",
      ANTIGRAVITY_TRAJECTORY_ID: "a",
      PATH: "/bin",
    });

    expect(env).toEqual({ PATH: "/bin" });
  });
});
