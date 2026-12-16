import fs2 from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { FRAMEWORK_NAME } from "../../framework";
import { runtimeDocumentDeps } from "../../lib/orchestrator/projection-runtime-documents";
import { writeRepoLocalRegistryEntry } from "../../lib/orchestrator/repository-link";
import type { LinkedRepository } from "../../lib/orchestrator/types";
import { managedRuntimes } from "../../runtime/agent-runtimes";
import { readWrapState } from "../../runtime/wrap-state";
import { renderSecretDenyEntries } from "../../tools/setup/providers/claude";
import { runUnwrapCommand } from "./unwrap";
import { runWrapCommand } from "./wrap";
import { channels } from "../logger";

const tempRoots: string[] = [];
const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
const originalHomeDir = runtimeDocumentDeps.homeDir;

beforeEach(() => {
  delete process.env.MATE_ARTIFACT_PATH;
  /** Local-scope MCP writes to the user's home; never the real one from a test. */
  const home = fs2.mkdtempSync(path.join(os.tmpdir(), "mate-unwrap-home-"));
  tempRoots.push(home);
  runtimeDocumentDeps.homeDir = () => home;
});

afterEach(async () => {
  runtimeDocumentDeps.homeDir = originalHomeDir;
  if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
  else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function makeLinkedRepo(prefix: string): Promise<{
  repoPath: string;
  companionPath: string;
  repository: LinkedRepository;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  const repoPath = path.join(root, "working");
  const companionPath = path.join(root, "companion");
  await fs.mkdir(repoPath, { recursive: true });
  await fs.mkdir(companionPath, { recursive: true });
  const repository: LinkedRepository = { id: "app", path: repoPath };
  await writeRepoLocalRegistryEntry(repoPath, companionPath, repository, "git");
  return { repoPath, companionPath, repository };
}

function capture(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(
    (...args: unknown[]) => void out.push(args.map(String).join(" ")),
  );
  const errorSpy = spyOn(channels, "err").mockImplementation(
    (...args: unknown[]) => void err.push(args.map(String).join(" ")),
  );
  return {
    out,
    err,
    restore: () => {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
}

const exists = (candidate: string) =>
  fs
    .access(candidate)
    .then(() => true)
    .catch(() => false);

describe("runUnwrapCommand for a pi wrap", () => {
  async function piWrappedRepo() {
    const linked = await makeLinkedRepo("mate-unwrap-pi-");
    const configDir = path.join(linked.companionPath, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, "framework.yaml"), "allowedAgents:\n  - pi\n");
    await fs.mkdir(path.join(linked.repoPath, ".pi"), { recursive: true });
    await fs.writeFile(path.join(linked.repoPath, ".pi", "settings.json"), "{}\n");
    const wrapped = capture();
    try {
      await runWrapCommand([], linked.repoPath);
    } finally {
      wrapped.restore();
    }
    return linked;
  }

  test("withdraws the shim, names it, and leaves the repository's own .pi files", async () => {
    const { repoPath } = await piWrappedRepo();
    expect((await readWrapState(repoPath)).runtimes.has("pi")).toBe(true);

    const unwrapped = capture();
    try {
      await runUnwrapCommand([], repoPath);
    } finally {
      unwrapped.restore();
    }

    const printed = unwrapped.out.join("\n");
    expect(process.exitCode ?? 0).toBe(0);
    expect(printed).toContain("Unwrapped app");
    expect(printed).toContain(".pi/extensions/mate.ts");
    expect(printed).not.toContain("under .opencode/");
    expect(await exists(path.join(repoPath, ".pi", "extensions", "mate.ts"))).toBe(false);
    expect(await exists(path.join(repoPath, ".pi", "settings.json"))).toBe(true);
    expect((await readWrapState(repoPath)).runtimes.has("pi")).toBe(false);
  });
});

describe("runUnwrapCommand", () => {
  /**
   * After a wrap the repository is wrapped, and after an unwrap it is not, with
   * the Repository Link intact so the next managed launch resolves and re-wraps.
   */
  test("withdraws what a wrap placed and leaves the link standing", async () => {
    const { repoPath, companionPath } = await makeLinkedRepo("mate-unwrap-roundtrip-");
    const skill = path.join(companionPath, ".claude", "skills", "acme");
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, "SKILL.md"), "acme skill\n", "utf8");
    const custom = path.join(repoPath, ".claude", "skills", "custom", "SKILL.md");
    await fs.mkdir(path.dirname(custom), { recursive: true });
    await fs.writeFile(custom, "user skill\n", "utf8");

    const wrapped = capture();
    try {
      await runWrapCommand([], repoPath);
    } finally {
      wrapped.restore();
    }
    expect((await readWrapState(repoPath)).runtimes.has("claude")).toBe(true);
    expect(await fs.realpath(path.join(repoPath, ".claude", "skills", "acme"))).toBe(
      await fs.realpath(skill),
    );

    const unwrapped = capture();
    try {
      await runUnwrapCommand([], repoPath);
    } finally {
      unwrapped.restore();
    }

    expect(process.exitCode ?? 0).toBe(0);
    expect(unwrapped.out.join("\n")).toContain("Unwrapped app");
    const rewrapHint = unwrapped.out.find((line) => line.includes("wraps this repository again"));
    for (const runtime of managedRuntimes()) {
      expect(rewrapHint).toContain(`\`${FRAMEWORK_NAME} ${runtime}\``);
    }
    expect((await readWrapState(repoPath)).runtimes.has("claude")).toBe(false);
    await expect(fs.access(path.join(repoPath, ".claude", "skills", "acme"))).rejects.toThrow();
    await expect(fs.readFile(path.join(skill, "SKILL.md"), "utf8")).resolves.toBe("acme skill\n");
    await expect(fs.readFile(custom, "utf8")).resolves.toBe("user skill\n");

    /** Everything a Managed Session resolves through survived the unwrap. */
    const projectionDir = path.join(repoPath, `.${FRAMEWORK_NAME}`);
    expect(await exists(path.join(projectionDir, "config", "registry.yaml"))).toBe(true);
    expect(await exists(path.join(projectionDir, "config", "framework.yaml"))).toBe(true);
    expect(await exists(path.join(projectionDir, "projection.yaml"))).toBe(true);
    expect(await exists(projectionDir)).toBe(true);
  });

  /**
   * `additionalDirectories` belongs to the Repository Link, which an unwrap
   * keeps, so the byte-for-byte restore is asserted where the regions are placed.
   */
  test("keeps a user's enableArtifact and deny entries through a wrap and an unwrap", async () => {
    const { repoPath } = await makeLinkedRepo("mate-unwrap-disabled-features-");
    const settingsPath = path.join(repoPath, ".claude", "settings.local.json");
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ enableArtifact: true, permissions: { deny: ["Bash(rm:*)"] } }),
      "utf8",
    );

    const wrapped = capture();
    try {
      await runWrapCommand([], repoPath);
    } finally {
      wrapped.restore();
    }
    const placed = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    expect(placed.enableArtifact).toBe(true);
    expect(placed.permissions.deny).toEqual([
      "Bash(rm:*)",
      "EnterPlanMode",
      "DesignSync",
      "SendFeedback",
      ...renderSecretDenyEntries(),
    ]);

    const unwrapped = capture();
    try {
      await runUnwrapCommand([], repoPath);
    } finally {
      unwrapped.restore();
    }
    const restored = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    expect(restored.enableArtifact).toBe(true);
    expect(restored.permissions.deny).toEqual(["Bash(rm:*)"]);
    expect("attribution" in restored).toBe(false);
  });

  test("a wrap without a user enableArtifact sets it to false", async () => {
    const { repoPath } = await makeLinkedRepo("mate-unwrap-enable-artifact-");

    const wrapped = capture();
    try {
      await runWrapCommand([], repoPath);
    } finally {
      wrapped.restore();
    }
    const placed = JSON.parse(
      await fs.readFile(path.join(repoPath, ".claude", "settings.local.json"), "utf8"),
    );
    expect(placed.enableArtifact).toBe(false);
    expect("feedbackDrafts" in placed).toBe(false);
    expect(placed.attribution).toEqual({ commit: "", pr: "", sessionUrl: false });
    expect(placed.permissions.deny).toEqual([
      "EnterPlanMode",
      "DesignSync",
      "SendFeedback",
      ...renderSecretDenyEntries(),
    ]);
  });

  test("reports a repository that was never wrapped without failing", async () => {
    const { repoPath } = await makeLinkedRepo("mate-unwrap-absent-");

    const captured = capture();
    try {
      await runUnwrapCommand([], repoPath);
    } finally {
      captured.restore();
    }

    expect(process.exitCode ?? 0).toBe(0);
    expect(captured.out.join("\n")).toContain("Not wrapped: app");
  });

  test("counts withdrawn Antigravity CLI copies apart from OpenCode's", async () => {
    const { repoPath, repository } = await makeLinkedRepo("mate-unwrap-agy-");

    const captured = capture();
    try {
      await runUnwrapCommand([], repoPath, {
        findRepoLocalLinkedRepository: async () => repository,
        unwrapWorkingRuntimeDocuments: async () => ({
          kind: "unwrapped",
          documents: [],
          copies: [".agents/rules/mate-companion.md", ".opencode/commands/acme.md"],
          kept: { lines: 0, keptFor: [] },
          warnings: [],
        }),
      });
    } finally {
      captured.restore();
    }

    expect(captured.out.join("\n")).toContain("  Withdrawn  1 companion copies under .agents/");
    expect(captured.out.join("\n")).toContain("  Withdrawn  1 companion copies under .opencode/");
  });

  test("says how many copy lines it kept and for which worktree", async () => {
    const { repoPath, repository } = await makeLinkedRepo("mate-unwrap-kept-");

    const captured = capture();
    try {
      await runUnwrapCommand([], repoPath, {
        findRepoLocalLinkedRepository: async () => repository,
        unwrapWorkingRuntimeDocuments: async () => ({
          kind: "unwrapped",
          documents: [],
          copies: [".opencode/commands/acme.md"],
          kept: { lines: 2, keptFor: ["/acme-feature"] },
          warnings: [],
        }),
      });
    } finally {
      captured.restore();
    }

    expect(captured.out.join("\n")).toContain(
      "  Kept       2 copy exclude lines still needed by /acme-feature",
    );
  });

  test("names kept copy lines even when this repository was not wrapped", async () => {
    const { repoPath, repository } = await makeLinkedRepo("mate-unwrap-absent-kept-");

    const captured = capture();
    try {
      await runUnwrapCommand([], repoPath, {
        findRepoLocalLinkedRepository: async () => repository,
        unwrapWorkingRuntimeDocuments: async () => ({
          kind: "absent",
          documents: [],
          copies: [],
          kept: { lines: 1, keptFor: ["/acme-feature"] },
          warnings: [],
        }),
      });
    } finally {
      captured.restore();
    }

    expect(captured.out).toContain("Not wrapped: app");
    expect(captured.out).toContain("  Kept  1 copy exclude lines still needed by /acme-feature");
  });

  test("refuses a directory that is not a linked working repository", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-unwrap-unlinked-"));
    tempRoots.push(root);

    const captured = capture();
    try {
      await runUnwrapCommand([], root);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBe(1);
    expect(captured.err.join("\n")).toContain("not a working repository");
  });

  test("rejects arguments", async () => {
    const { repoPath } = await makeLinkedRepo("mate-unwrap-args-");

    const captured = capture();
    try {
      await runUnwrapCommand(["--all"], repoPath);
    } finally {
      captured.restore();
    }

    expect(process.exitCode).toBe(1);
    expect(captured.err.join("\n")).toContain(`usage: ${FRAMEWORK_NAME} unwrap`);
  });
});
