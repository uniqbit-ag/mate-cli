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

  test("ignores a blank PI_SESSION_ID", () => {
    expect(currentSession({ PI_SESSION_ID: "  " })).toBeNull();
  });

  test("withoutSessionIds strips the pi id with the others", () => {
    const env = withoutSessionIds({
      CLAUDE_CODE_SESSION_ID: "c",
      OPENCODE_SESSION_ID: "o",
      PI_SESSION_ID: "p",
      PATH: "/bin",
    });

    expect(env).toEqual({ PATH: "/bin" });
  });
});
