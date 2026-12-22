import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isolatedTestEnv } from "./isolated-home";

describe("isolatedTestEnv", () => {
  test("drops the pi variables a suite run inside a pi session would inherit", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-home-"));
    try {
      const env = isolatedTestEnv(
        {
          PI_CODING_AGENT_DIR: "/dev/.pi/agent",
          PI_CODING_AGENT: "true",
          PI_SESSION_ID: "s1",
          PI_SESSION_FILE: "/dev/.pi/agent/sessions/s1.jsonl",
        },
        home,
        "/real-home",
      );

      for (const name of [
        "PI_CODING_AGENT_DIR",
        "PI_CODING_AGENT",
        "PI_SESSION_ID",
        "PI_SESSION_FILE",
      ]) {
        expect(env[name]).toBeUndefined();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("drops the session id a suite run inside a Claude Code session would inherit", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-home-"));
    try {
      const env = isolatedTestEnv({ CLAUDE_CODE_SESSION_ID: "s1" }, home, "/real-home");
      expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
