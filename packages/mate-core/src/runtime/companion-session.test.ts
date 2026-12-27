import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir, withEnv } from "../../../../test/fixtures";
import { buildOpenCodeGuidance } from "./companion-guidance";
import {
  applyCompanionShellEnv,
  buildSystemPrompt,
  materializeCompanionGuidance,
  resolveWrapperBinPath,
  type CompanionSessionContext,
} from "./companion-session";
import { runtimeWrapperBinPath } from "./runtime-directory";
import { currentSession } from "./session-id";
import { turnSession } from "./turn-state.mjs";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const context: CompanionSessionContext = {
  frameworkName: "mate",
  companionPath: "/work/companion",
  repositoryPath: "/work/app",
  repositoryId: "app",
  policyJson: '{"allowedAgents":["pi"]}',
  gitAutoModeEnabled: false,
  agentsMd: "",
};

const WRAPPER_BIN = "/work/companion/wrappers/bin";

describe("materializeCompanionGuidance", () => {
  test("fills every placeholder the guidance payload carries", () => {
    const text =
      "repo $MATE_REPO_PATH ($MATE_REPO_ID) companion $MATE_ARTIFACT_PATH bin $MATE_WRAPPER_BIN_PATH";

    expect(materializeCompanionGuidance(text, context, WRAPPER_BIN)).toBe(
      `repo /work/app (app) companion /work/companion bin ${WRAPPER_BIN}`,
    );
  });

  test("fills a placeholder every time it occurs", () => {
    expect(materializeCompanionGuidance("$MATE_REPO_ID/$MATE_REPO_ID", context, WRAPPER_BIN)).toBe(
      "app/app",
    );
  });
  test("on Windows gives a wrapper command forward slashes and keeps the folder path native", () => {
    const bin = "C:\\Users\\acme\\.mate\\runtime\\wrappers\\bin";
    const { companionGuidance } = buildOpenCodeGuidance([{ name: "openspec" }]);

    const text = materializeCompanionGuidance(companionGuidance, context, bin, "win32");

    expect(text).toContain('invokeAs="C:/Users/acme/.mate/runtime/wrappers/bin/openspec"');
    expect(text).toContain("Correct: C:/Users/acme/.mate/runtime/wrappers/bin/openspec status");
    expect(text).toContain(`env="MATE_WRAPPER_BIN_PATH">${bin}</path>`);
    expect(text).not.toContain("\\bin/");
  });
});

describe("buildSystemPrompt", () => {
  const guidance = {
    companionGuidance: '<companion-policy framework="mate">in $MATE_REPO_PATH</companion-policy>',
    codebaseExplorationGuidance: "",
  };

  test("starts with the filled policy block", () => {
    expect(buildSystemPrompt(context, guidance, WRAPPER_BIN)).toEqual([
      '<companion-policy framework="mate">in /work/app</companion-policy>',
    ]);
  });

  test("adds exploration rules and the companion's AGENTS.md when present", () => {
    const lines = buildSystemPrompt(
      { ...context, agentsMd: "\n# Team rules\n" },
      {
        ...guidance,
        codebaseExplorationGuidance: "<codebase-exploration-rules>x</codebase-exploration-rules>",
      },
      WRAPPER_BIN,
    );

    expect(lines).toEqual([
      '<companion-policy framework="mate">in /work/app</companion-policy>',
      "",
      "<codebase-exploration-rules>x</codebase-exploration-rules>",
      "",
      "<agents.md># Team rules</agents.md>",
    ]);
  });
});

describe("applyCompanionShellEnv", () => {
  test("sets the session variables a spawned shell reads", () => {
    const target: Record<string, string | undefined> = { PATH: "/usr/bin" };

    applyCompanionShellEnv(context, target, WRAPPER_BIN, { MATE_VERSION: "1.2.3" }, "pi");

    expect(target).toMatchObject({
      MATE_NAME: "mate",
      MATE_VERSION: "1.2.3",
      MATE_ARTIFACT_PATH: "/work/companion",
      MATE_WRAPPER_BIN_PATH: WRAPPER_BIN,
      MATE_REPO_PATH: "/work/app",
      MATE_REPO_ID: "app",
      MATE_POLICY_JSON: '{"allowedAgents":["pi"]}',
      MATE_GIT_AUTO_MODE: "0",
      MATE_AGENT_RUNTIME: "pi",
    });
  });

  test("a pi shell started from a Claude or OpenCode shell resolves to the pi session", () => {
    const target: Record<string, string | undefined> = {
      CLAUDE_CODE_SESSION_ID: "outer-claude",
      OPENCODE_SESSION_ID: "outer-opencode",
      PI_SESSION_ID: "acme-pi-1",
    };

    applyCompanionShellEnv(context, target, WRAPPER_BIN, {}, "pi");

    expect(turnSession(target)).toBe("acme-pi-1");
    expect(currentSession(target)).toEqual({ id: "acme-pi-1", runtime: "pi" });
  });

  test("an OpenCode shell keeps its own session id", () => {
    const target: Record<string, string | undefined> = { OPENCODE_SESSION_ID: "acme-oc-1" };

    applyCompanionShellEnv(context, target, WRAPPER_BIN, {}, "opencode");

    expect(turnSession(target)).toBe("acme-oc-1");
  });

  test("masks the guidance payload so no shell inherits it", () => {
    const target: Record<string, string | undefined> = { MATE_GUIDANCE_JSON: '{"big":true}' };

    applyCompanionShellEnv(context, target, WRAPPER_BIN, {}, "pi");

    expect(target.MATE_GUIDANCE_JSON).toBe("");
  });

  test("a companion-scope session carries no repository variables", () => {
    const target: Record<string, string | undefined> = {
      MATE_REPO_PATH: "/stale",
      MATE_REPO_ID: "stale",
    };

    applyCompanionShellEnv(
      { ...context, repositoryPath: "", repositoryId: "" },
      target,
      WRAPPER_BIN,
      {},
      "pi",
    );

    expect("MATE_REPO_PATH" in target).toBe(false);
    expect("MATE_REPO_ID" in target).toBe(false);
  });

  test("puts the wrapper directory first on PATH without repeating it", () => {
    const previous = process.env.PATH;
    process.env.PATH = `/usr/bin${path.delimiter}${WRAPPER_BIN}`;
    try {
      const target: Record<string, string | undefined> = {};

      applyCompanionShellEnv(context, target, WRAPPER_BIN, {}, "pi");

      expect(target.PATH).toBe(`${WRAPPER_BIN}${path.delimiter}/usr/bin`);
    } finally {
      process.env.PATH = previous;
    }
  });
});

describe("resolveWrapperBinPath", () => {
  test("prefers the launch environment", () => {
    expect(resolveWrapperBinPath({ MATE_WRAPPER_BIN_PATH: WRAPPER_BIN })).toBe(WRAPPER_BIN);
  });

  test("falls back to the runtime directory a `mate` run keeps current", async () => {
    const home = await createTempDir("companion-session-home-");
    tempRoots.push(home);
    await withEnv("HOME", home, async () => {
      await fs.mkdir(runtimeWrapperBinPath(), { recursive: true });

      expect(resolveWrapperBinPath({})).toBe(runtimeWrapperBinPath());
    });
  });

  test("is null when neither exists", async () => {
    const home = await createTempDir("companion-session-empty-home-");
    tempRoots.push(home);

    await withEnv("HOME", home, () => {
      expect(resolveWrapperBinPath({})).toBeNull();
    });
  });
});
