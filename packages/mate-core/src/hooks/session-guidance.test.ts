import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { writeFrictionSwitch } from "../runtime/friction-switch";
import { writeProjectionPair } from "../runtime/projection";
import { repoLocalRegistryPath } from "../runtime/repo-local";
import { umbrellaChildrenBlock } from "../runtime/umbrella-children";
import { buildSessionGuidance } from "./session-guidance";

const tempRoots: string[] = [];
const REGISTRY_CONTENT = "companions: []\n";

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** A wrapped Working Repository beside a companion with `capabilities` enabled. */
function wrapRepo(capabilities: string[] = []): { repoRoot: string; companionPath: string } {
  const root = makeTempDir("session-guidance-");
  const repoRoot = path.join(root, "working");
  const companionPath = path.join(root, "companion");

  const configPath = path.join(companionPath, ".mate", "config", "framework.yaml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    `capabilities:\n${capabilities.map((name) => `  - name: ${name}\n`).join("")}`,
    "utf8",
  );

  const registryPath = repoLocalRegistryPath(repoRoot);
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  fs.writeFileSync(registryPath, REGISTRY_CONTENT, "utf8");
  writeProjectionPair(repoRoot, {
    stamp: "stamp",
    projection: {
      version: "0.0.0",
      companionPath,
      repositoryPath: repoRoot,
      repositoryId: "acme",
      wrapperBinPath: path.join(companionPath, ".mate", "wrappers", "bin"),
      reactDoctorBinPath: path.join(companionPath, "react-doctor"),
      graphifyOut: path.join(companionPath, ".graphify", "acme", "graphify-out"),
    },
  });

  return { repoRoot, companionPath };
}

function additionalContext(stdout: string): string {
  return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } })
    .hookSpecificOutput.additionalContext;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("session-guidance hook module", () => {
  test("follows a changed Friction Switch in the next session, with no sync", () => {
    const { repoRoot } = wrapRepo();
    const env = { HOME: makeTempDir("session-guidance-home-") };

    writeFrictionSwitch(true, env.HOME);
    expect(additionalContext(buildSessionGuidance(env, repoRoot).stdout)).toContain("## Friction");
    writeFrictionSwitch(false, env.HOME);
    expect(additionalContext(buildSessionGuidance(env, repoRoot).stdout)).not.toContain(
      "## Friction",
    );
  });

  test("emits the companion policy as SessionStart additionalContext", () => {
    const { repoRoot, companionPath } = wrapRepo();

    const result = buildSessionGuidance({}, repoRoot);

    expect(result.exitCode).toBe(0);
    const context = additionalContext(result.stdout);
    expect(context).toContain("<companion-policy ");
    expect(context).toContain(companionPath);
    expect(context).toContain(repoRoot);
    expect(JSON.parse(result.stdout).hookSpecificOutput.hookEventName).toBe("SessionStart");
  });

  test("appends the children block in an Umbrella Repository, none in a checkout", () => {
    const { repoRoot } = wrapRepo();
    expect(additionalContext(buildSessionGuidance({}, repoRoot).stdout)).not.toContain(
      "<umbrella-children",
    );
    for (const name of ["api", "web"]) {
      fs.mkdirSync(path.join(repoRoot, name, ".git"), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, name, ".git", "config"),
        `[remote "origin"]\n\turl = git@github.com:acme/${name}.git\n`,
      );
    }

    const context = additionalContext(buildSessionGuidance({}, repoRoot).stdout);

    expect(context).toEndWith(`</companion-policy>\n\n${umbrellaChildrenBlock(repoRoot)}`);
    expect(context).toContain('<child repository="acme/api" folder="api" />');
    // Claude's hook cwd follows `cd`; SessionStart runs again on clear and compact.
    expect(additionalContext(buildSessionGuidance({}, path.join(repoRoot, "api")).stdout)).toBe(
      context,
    );
  });

  test("names the projected wrapper bin, not the running installation's", () => {
    const { repoRoot, companionPath } = wrapRepo(["openspec"]);

    const context = additionalContext(buildSessionGuidance({}, repoRoot).stdout);

    expect(context).toContain(path.join(companionPath, ".mate", "wrappers", "bin", "openspec"));
  });

  /** Predicates are read live, so a capability toggled after the wrap crosses over. */
  test("reflects capabilities enabled after the wrap without a re-wrap", () => {
    const { repoRoot } = wrapRepo(["tokensave", "openspec"]);

    const context = additionalContext(buildSessionGuidance({}, repoRoot).stdout);

    expect(context).toContain("<codebase-exploration-rules ");
    expect(context).toContain('rule id="openspec-publish"');
  });

  test("omits exploration rules when no exploration capability is enabled", () => {
    const { repoRoot } = wrapRepo(["react-doctor"]);

    const context = additionalContext(buildSessionGuidance({}, repoRoot).stdout);

    expect(context).not.toContain("<codebase-exploration-rules ");
  });

  /**
   * The launch appended the guidance already. Emitting here too would double it
   * in exactly the session that is configured correctly.
   */
  test("emits nothing for a managed session", () => {
    const { repoRoot, companionPath } = wrapRepo();

    const result = buildSessionGuidance({ MATE_ARTIFACT_PATH: companionPath }, repoRoot);

    expect(result).toEqual({ exitCode: 0, stdout: "" });
  });

  test("a Capability variable alone is no launch: the guidance is emitted", () => {
    const { repoRoot, companionPath } = wrapRepo();

    const result = buildSessionGuidance(
      { MATE_REACT_DOCTOR_BIN_PATH: "/opt/acme/react-doctor" },
      repoRoot,
    );

    expect(additionalContext(result.stdout)).toContain(companionPath);
  });

  test("emits nothing in an unwrapped repository", () => {
    const result = buildSessionGuidance({}, makeTempDir("session-guidance-bare-"));

    expect(result).toEqual({ exitCode: 0, stdout: "" });
  });
});
