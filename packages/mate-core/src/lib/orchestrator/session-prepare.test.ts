import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { getActiveDistribution, setActiveDistribution } from "../../distribution";
import { FRAMEWORK_NAME } from "../../framework";
import type { CapabilityPlugin } from "../../tools/setup/plugin";
import { PluginRegistry } from "../../tools/setup/registry";
import { initRepo } from "../../../test/git-checkouts";
import { missingFoldersError, missingSettingsError } from "./companion-unavailable";
import { runtimeDocumentDeps } from "./projection-runtime-documents";
import { writeRepoLocalRegistryEntry } from "./repository-link";
import type { UnattendedSyncOutcome } from "../../runtime/companion-sync";
import { EMPTY_MANIFEST } from "../../runtime/runtime-document-manifest";
import { parsePrepareOutput } from "../../runtime/session-prepare-runner";
import { wrapStateOf } from "../../runtime/wrap-state";
import { publishClaudePluginFolders } from "../../tools/setup/providers/claude-plugin-folders";
import { prepareSession, sessionPrepareDeps } from "./session-prepare";
import { LaunchPreflightError, type FrameworkConfig } from "./types";
import { makeFolderUnwritable, makeFolderWritable } from "../../../test/folder-access";

const original = { ...sessionPrepareDeps };
const calls: string[] = [];
const lockOptions: Array<{ wait?: boolean; timeoutMs?: number }> = [];
const repository = { id: "acme", path: "/work/acme" };
const companionPath = "/companions/acme";
const passWrapState = wrapStateOf(EMPTY_MANIFEST);
const config = { allowedAgents: ["opencode", "claude"], capabilities: [], git: "auto" } as never;
const NO_PLUGIN_FOLDERS = { launch: [], loadWarnings: [], published: [], report: [] };

function unattended(outcome: Partial<UnattendedSyncOutcome>) {
  return mock(async () => {
    calls.push("unattended");
    return {
      status: "complete",
      changed: false,
      companionPath,
      ...outcome,
    } as UnattendedSyncOutcome;
  });
}

function stub(overrides: Partial<FrameworkConfig> = {}): void {
  sessionPrepareDeps.requireSettings = () => {};
  sessionPrepareDeps.readCompanionConfig = mock(async () => {
    calls.push("config");
    return { ...(config as object), ...overrides } as never;
  });
  sessionPrepareDeps.syncCompanionGit = mock(async () => {
    calls.push("git");
    return { skipped: false, changed: false, companionPath };
  });
  sessionPrepareDeps.syncCompanionUnattended = unattended({});
  sessionPrepareDeps.recordCompanionSyncUnfinished = mock(() => true);
  sessionPrepareDeps.syncCompanionFiles = mock(async () => {
    calls.push("files");
    return NO_PLUGIN_FOLDERS;
  });
  sessionPrepareDeps.projectLaunch = mock(async () => {
    calls.push("launch");
    return { root: "", scope: "launch" as const, outcomes: [], warnings: [] };
  });
  sessionPrepareDeps.refreshProjectionRoot = mock(async () => {
    calls.push("projection-root");
    return { kind: "current" } as never;
  });
  sessionPrepareDeps.runWrapPass = mock(async () => {
    calls.push("wrap");
    return {
      kind: "current" as const,
      projectionRoot: "",
      companionPath,
      documents: [],
      writtenDocuments: [],
      changed: { written: [], removed: [] },
      warnings: ["acme shadowed"],
      runtimes: new Set<"claude" | "opencode">(),
      wrapState: passWrapState,
    };
  });
  sessionPrepareDeps.reconcileServingClaudeWrap = mock(async () => null);
  sessionPrepareDeps.runCapabilityPreflight = mock(async () => {
    calls.push("preflight");
  });
  sessionPrepareDeps.isInteractiveTerminal = () => false;
  sessionPrepareDeps.withCompanionLock = (async (
    _companion: string,
    options: { wait?: boolean; timeoutMs?: number },
    task: () => Promise<unknown>,
  ) => {
    lockOptions.push(options);
    return { acquired: true, value: await task() };
  }) as never;
}

beforeEach(() => {
  calls.length = 0;
  lockOptions.length = 0;
  stub();
});

afterEach(() => {
  Object.assign(sessionPrepareDeps, original);
});

describe("attended", () => {
  test("waits for the lock, runs the full sync, then one wrap pass for OpenCode", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(calls).toEqual(["config", "git", "files", "wrap", "preflight"]);
    expect(lockOptions[0]?.wait).not.toBe(false);
    expect(lockOptions[0]?.timeoutMs).toBe(Number.POSITIVE_INFINITY);
    expect(sessionPrepareDeps.syncCompanionGit).toHaveBeenCalledWith(
      companionPath,
      repository.path,
      false,
    );
    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => step.step)).toEqual([
      "git-sync",
      "file-sync",
      "working-target",
      "preflight",
    ]);
    expect(result.warnings).toEqual(["acme shadowed"]);
  });

  test("prepares pi as its own runtime: one wrap pass and one preflight, both for pi", async () => {
    const result = await prepareSession({
      runtime: "pi",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(calls).toEqual(["config", "git", "files", "wrap", "preflight"]);
    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(
      companionPath,
      repository,
      expect.objectContaining({ runtimes: ["pi"] }),
    );
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "pi" }),
    );
    expect(result.runtime).toBe("pi");
    expect(result.runtimes).toEqual(["pi"]);
    expect(result.steps.find((step) => step.step === "working-target")?.runtimes).toEqual(["pi"]);
  });

  test("lets Git prompt when a terminal is attached", async () => {
    sessionPrepareDeps.isInteractiveTerminal = () => true;

    await prepareSession({ runtime: "opencode", companionPath, repository, mode: "attended" });

    expect(sessionPrepareDeps.syncCompanionGit).toHaveBeenCalledWith(
      companionPath,
      repository.path,
      true,
    );
  });

  test("a failed sync fails the prepare before anything local runs", async () => {
    const error = new Error("merge conflict in acme.md");
    sessionPrepareDeps.syncCompanionGit = mock(async () => {
      throw error;
    });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(result.ok).toBe(false);
    expect(result.steps).toEqual([
      { step: "git-sync", outcome: "failed", detail: "merge conflict in acme.md" },
    ]);
    expect(result.failure).toBe(error);
    expect(calls).toEqual(["config"]);
  });

  test("stops at the first failed local step", async () => {
    sessionPrepareDeps.syncCompanionFiles = mock(async () => {
      throw new Error("acme unreadable");
    });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(result.ok).toBe(false);
    expect(calls).toEqual(["config", "git"]);
    expect((result.failure as Error).message).toBe("acme unreadable");
  });

  test("--no-git skips only the Git sync", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
      skipGit: true,
    });

    expect(calls).toEqual(["config", "files", "wrap", "preflight"]);
    expect(result.steps[0]).toMatchObject({ step: "git-sync", outcome: "skipped" });
  });

  test("a companion without auto Git skips the Git step", async () => {
    stub({ git: undefined });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(result.steps[0]).toMatchObject({ step: "git-sync", outcome: "skipped" });
    expect(calls).not.toContain("git");
  });

  test("reads a given config only again after a sync changed the companion", async () => {
    await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
      config,
    });
    expect(calls).not.toContain("config");

    calls.length = 0;
    sessionPrepareDeps.syncCompanionGit = mock(async () => {
      calls.push("git");
      return { skipped: false, changed: true, companionPath };
    });
    await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
      config,
    });
    expect(calls).toEqual(["git", "config", "files", "wrap", "preflight"]);
  });

  test("reports the paths the wrap pass changed in the working-target step", async () => {
    sessionPrepareDeps.runWrapPass = mock(async () => ({
      kind: "written" as const,
      projectionRoot: "",
      companionPath,
      documents: [".opencode/opencode.json"],
      writtenDocuments: [".opencode/opencode.json"],
      changed: { written: [".opencode/commands/a.md"], removed: [".opencode/commands/c.md"] },
      warnings: [],
      runtimes: new Set(["opencode" as const]),
      wrapState: passWrapState,
    }));

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
    });

    expect(result.steps.find((step) => step.step === "working-target")?.detail).toBe(
      "updated (wrote .opencode/opencode.json, .opencode/commands/a.md; withdrew .opencode/commands/c.md)",
    );
    expect(result.warnings).toEqual([]);
  });

  test("hands the wrap pass the config it already read", async () => {
    await prepareSession({ runtime: "opencode", companionPath, repository, mode: "attended" });

    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["opencode"],
      config: expect.objectContaining({ git: "auto" }),
    });
  });
});

describe("attended Claude", () => {
  test("every launch runs the Claude wrap pass after the launch scope", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual(["git", "files", "launch", "projection-root", "wrap", "preflight"]);
    expect(sessionPrepareDeps.projectLaunch).toHaveBeenCalledWith({
      repoPath: repository.path,
      companionPath,
      config,
    });
    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["claude"],
      config,
    });
    expect(result.steps.find((step) => step.step === "working-target")).toMatchObject({
      outcome: "ok",
      runtimes: ["claude"],
    });
    expect(result.wrapState).toBe(passWrapState);
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "claude", repository }),
    );
  });

  test("a failed Claude wrap pass fails the launch naming the entry", async () => {
    sessionPrepareDeps.runWrapPass = mock(async () => ({
      kind: "failed" as const,
      message: "failed to write .claude/settings.local.json for acme: EACCES",
    }));

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.failure).toBeInstanceOf(LaunchPreflightError);
    expect((result.failure as Error).message).toContain(".claude/settings.local.json");
    expect(calls).not.toContain("preflight");
  });

  test("a degradable projection failure warns and the prepare proceeds", async () => {
    sessionPrepareDeps.projectLaunch = mock(async () => ({
      root: "",
      scope: "launch" as const,
      warnings: [],
      outcomes: [
        {
          id: "companion-link" as const,
          path: ".mate/companion",
          kind: "owned" as const,
          state: "failed" as const,
          error: new Error("EPERM"),
          degradable: true,
        },
      ],
    }));

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      "failed to write .mate/companion for acme: EPERM",
      "acme shadowed",
    ]);
  });

  test("a Claude launch reports the launch pass's manifest warnings once", async () => {
    sessionPrepareDeps.projectLaunch = mock(async () => ({
      root: "",
      scope: "launch" as const,
      outcomes: [],
      warnings: ["acme ignored record", "acme shadowed"],
    }));

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.warnings).toEqual(["acme ignored record", "acme shadowed"]);
  });

  test("a non-degradable projection failure fails the prepare", async () => {
    sessionPrepareDeps.projectLaunch = mock(async () => ({
      root: "",
      scope: "launch" as const,
      warnings: [],
      outcomes: [
        {
          id: "claude-working-settings" as const,
          path: ".claude/settings.local.json",
          kind: "merged" as const,
          state: "failed" as const,
          error: new Error("EACCES"),
        },
      ],
    }));

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.failure).toBeInstanceOf(LaunchPreflightError);
    expect((result.failure as Error).message).toBe(
      "mate: failed to write .claude/settings.local.json for acme: EACCES",
    );
    expect(calls).not.toContain("preflight");
  });

  test("a companion-scope launch syncs the companion and skips the projection", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual(["git", "files", "preflight"]);
    expect(sessionPrepareDeps.runWrapPass).not.toHaveBeenCalled();
    expect(sessionPrepareDeps.syncCompanionGit).toHaveBeenCalledWith(
      companionPath,
      undefined,
      false,
    );
    expect(sessionPrepareDeps.syncCompanionFiles).toHaveBeenCalledWith(companionPath, config);
  });
});

describe("local", () => {
  test("only tries the lock and runs no Git", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "local",
    });

    expect(lockOptions[0]?.wait).toBe(false);
    expect(calls).toEqual(["config", "files", "wrap", "preflight"]);
    expect(result.ok).toBe(true);
  });

  test.each(["local", "sync"] as const)(
    "a %s prepare names a companion path that is a file as a missing folder",
    async (mode) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "prepare-companion-file-"));
      const companion = path.join(root, "acme-companion");
      await fs.writeFile(companion, "", "utf8");
      const { readCompanionConfig, requireSettings } = original;
      Object.assign(sessionPrepareDeps, { readCompanionConfig, requireSettings });
      try {
        const result = await prepareSession({
          runtime: "claude",
          companionPath: companion,
          repository,
          mode,
        });

        expect(result.warnings).toEqual([missingFoldersError([companion]).message]);
        expect(calls).toEqual([]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each(["local", "sync"] as const)(
    "a %s prepare without framework.yaml warns and projects nothing",
    async (mode) => {
      const companion = await fs.mkdtemp(path.join(os.tmpdir(), "prepare-no-settings-"));
      const { readCompanionConfig, requireSettings, syncCompanionUnattended } = original;
      Object.assign(sessionPrepareDeps, {
        readCompanionConfig,
        requireSettings,
        syncCompanionUnattended,
      });
      try {
        const result = await prepareSession({
          runtime: "claude",
          companionPath: companion,
          repository,
          mode,
        });

        const configPath = path.join(companion, ".mate", "config", "framework.yaml");
        expect(result.ok).toBe(true);
        expect(result.warnings).toEqual([missingSettingsError(configPath).message]);
        expect(calls).toEqual([]);
        expect(await fs.readdir(companion)).toEqual([]);
      } finally {
        await fs.rm(companion, { recursive: true, force: true });
      }
    },
  );

  test("a held lock skips at once without a warning", async () => {
    sessionPrepareDeps.withCompanionLock = (async () => ({ acquired: false })) as never;

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "local",
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.steps).toEqual([expect.objectContaining({ step: "lock", outcome: "skipped" })]);
  });

  test("a failed step fails the result while the rest still runs", async () => {
    sessionPrepareDeps.syncCompanionFiles = mock(async () => {
      throw new Error("acme unreadable");
    });
    sessionPrepareDeps.runCapabilityPreflight = mock(async () => {
      throw new Error("tokensave index missing");
    });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "local",
    });

    expect(result.ok).toBe(false);
    expect(calls).toEqual(["config", "wrap"]);
    expect(result.steps.at(-1)).toMatchObject({ step: "preflight", outcome: "failed" });
  });
});

describe("wrapped runtimes", () => {
  test("one wrap pass for every wrapped runtime, then a preflight each", async () => {
    const result = await prepareSession({
      runtime: "claude",
      runtimes: ["claude", "opencode"],
      companionPath,
      repository,
      mode: "local",
    });

    expect(calls).toEqual(["config", "files", "wrap", "preflight", "preflight"]);
    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["claude", "opencode"],
      config: expect.anything(),
    });
    expect(sessionPrepareDeps.projectLaunch).not.toHaveBeenCalled();
    expect(result.runtimes).toEqual(["claude", "opencode"]);
    expect(
      result.steps.filter((step) => step.step === "preflight").map((step) => step.runtimes),
    ).toEqual([["claude"], ["opencode"]]);
  });

  test("a Claude-only wrap reconciles only Claude", async () => {
    await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "local",
    });

    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["claude"],
      config: expect.anything(),
    });
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledTimes(1);
  });

  test("an unfinished sync names the Claude launch for a Claude wrap", async () => {
    sessionPrepareDeps.syncCompanionUnattended = unattended({
      status: "unfinished",
      reason: "remote unreachable",
    });

    const result = await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "sync",
    });

    expect(result.warnings.join("\n")).toContain("`mate claude`");
    expect(result.warnings.join("\n")).not.toContain("mate opencode");
  });
});

describe("adopted runtimes (share-repository-link-across-worktrees)", () => {
  test("a Claude launch wraps the adopted OpenCode too, and preflights only Claude", async () => {
    const result = await prepareSession({
      runtime: "claude",
      adoptedRuntimes: ["claude", "opencode"],
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["claude", "opencode"],
      config,
    });
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledTimes(1);
    expect(result.runtimes).toEqual(["claude"]);
  });

  test("an OpenCode launch in a worktree of a Claude-wrapped clone wraps both", async () => {
    await prepareSession({
      runtime: "opencode",
      adoptedRuntimes: ["claude"],
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalledWith(companionPath, repository, {
      runtimes: ["opencode", "claude"],
      config,
    });
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledTimes(1);
    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "opencode" }),
    );
  });
});

describe("the serving Claude wrap (share-repository-link-across-worktrees)", () => {
  function served(kind: "current" | "failed") {
    return mock(async () => {
      calls.push("serving-wrap");
      return {
        repository: { id: "acme", path: "/acme/main" },
        result:
          kind === "failed"
            ? { kind: "failed" as const, message: "acme broke" }
            : {
                kind: "current" as const,
                projectionRoot: "",
                companionPath,
                documents: [],
                writtenDocuments: [],
                changed: { written: [], removed: [] },
                warnings: [],
                runtimes: new Set<"claude" | "opencode">(["claude"]),
                wrapState: passWrapState,
              },
      };
    });
  }

  test("a local prepare reconciles an existing serving wrap first and never creates one", async () => {
    sessionPrepareDeps.reconcileServingClaudeWrap = served("current");

    await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "local",
    });

    expect(calls).toEqual(["config", "files", "serving-wrap", "wrap", "preflight"]);
    expect(sessionPrepareDeps.reconcileServingClaudeWrap).toHaveBeenCalledWith(
      companionPath,
      repository,
      expect.objectContaining({ create: false }),
    );
  });

  test("a Claude launch creates the serving wrap when it is missing", async () => {
    sessionPrepareDeps.reconcileServingClaudeWrap = served("current");

    await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(sessionPrepareDeps.reconcileServingClaudeWrap).toHaveBeenCalledWith(
      companionPath,
      repository,
      expect.objectContaining({ create: true }),
    );
  });

  test("an OpenCode-only prepare leaves the serving Claude wrap alone", async () => {
    sessionPrepareDeps.reconcileServingClaudeWrap = served("current");

    await prepareSession({
      runtime: "opencode",
      runtimes: ["opencode"],
      companionPath,
      repository,
      mode: "local",
    });

    expect(sessionPrepareDeps.reconcileServingClaudeWrap).not.toHaveBeenCalled();
  });

  test("a failed serving wrap fails the launch, naming the main worktree", async () => {
    sessionPrepareDeps.reconcileServingClaudeWrap = served("failed");

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.steps.find((step) => step.step === "working-target")?.detail).toContain(
      "/acme/main",
    );
    expect(sessionPrepareDeps.runWrapPass).not.toHaveBeenCalled();
  });
});

describe("sync", () => {
  test("waits for the lock and fetches regardless of the freshness interval", async () => {
    await prepareSession({ runtime: "opencode", companionPath, repository, mode: "sync" });

    expect(lockOptions[0]?.wait).not.toBe(false);
    expect(Number.isFinite(lockOptions[0]?.timeoutMs)).toBe(true);
    expect(sessionPrepareDeps.syncCompanionUnattended).toHaveBeenCalledWith(companionPath, {
      ttlMs: 0,
    });
  });

  test("an unchanged companion skips the local phase", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "sync",
    });

    expect(calls).toEqual(["unattended"]);
    expect(result.ok).toBe(true);
    expect(result.steps).toEqual([
      expect.objectContaining({ step: "git-sync", outcome: "ok", detail: "current" }),
    ]);
  });

  test("a changed companion is re-read and re-projected", async () => {
    sessionPrepareDeps.syncCompanionUnattended = unattended({ changed: true });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "sync",
    });

    expect(calls).toEqual(["unattended", "config", "files", "wrap", "preflight"]);
    expect(result.ok).toBe(true);
    expect(result.companionChanged).toBe(true);
  });

  test("an unfinished sync is a warning pointing OpenCode at mate opencode", async () => {
    sessionPrepareDeps.syncCompanionUnattended = unattended({
      status: "unfinished",
      reason: "history has diverged from origin/main",
    });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "sync",
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual(["unattended"]);
    expect(result.steps[0]).toMatchObject({ step: "git-sync", outcome: "warning" });
    expect(result.warnings.join("\n")).toContain("diverged");
    expect(result.warnings.join("\n")).toContain("mate opencode");
    expect(result.warnings.join("\n")).not.toContain("mate companion sync");
  });

  test("a sync that throws is stored, so the TUI lines carry it", async () => {
    sessionPrepareDeps.syncCompanionUnattended = mock(async () => {
      throw new Error("acme exploded");
    });

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "sync",
    });

    expect(result.ok).toBe(true);
    expect(sessionPrepareDeps.recordCompanionSyncUnfinished).toHaveBeenCalledWith(
      companionPath,
      "acme exploded",
    );
    expect(result.warnings.join("\n")).toContain("acme exploded");
  });

  test("a lock not released in time gives up with a warning", async () => {
    sessionPrepareDeps.withCompanionLock = (async () => ({ acquired: false })) as never;

    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "sync",
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(result.steps).toEqual([expect.objectContaining({ step: "lock", outcome: "warning" })]);
    expect(result.warnings).toHaveLength(1);
  });
});

describe("Claude plugin folders", () => {
  const folder = "/companions/acme/.mate/plugins/acme-plugin";
  const leftOut =
    "acme: Claude plugin folder /nowhere holds no .claude-plugin/plugin.json; it was left out.";

  beforeEach(() => {
    sessionPrepareDeps.syncCompanionFiles = mock(async () => {
      calls.push("files");
      return { ...NO_PLUGIN_FOLDERS, launch: [folder], loadWarnings: [leftOut] };
    });
  });

  test("an attended prepare hands the launch its folders and reports what it left out", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.claudePluginDirectories).toEqual([folder]);
    expect(result.warnings).toEqual([leftOut, "acme shadowed"]);
  });

  test("a companion-scoped launch gets its folders too", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      mode: "attended",
      config,
    });

    expect(result.claudePluginDirectories).toEqual([folder]);
    expect(result.warnings).toEqual([leftOut]);
  });

  test("an OpenCode launch reports no Claude plugin-folder warning", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  test("a plain session's local prepare reports no plugin-folder warning", async () => {
    const result = await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "local",
    });

    expect(result.warnings).toEqual(["acme shadowed"]);
  });

  test("the notes a plain session's prepare hook prints name no plugin folder", async () => {
    const {
      failure: _failure,
      wrapState: _wrapState,
      ...reported
    } = await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "local",
    });

    const { notes } = parsePrepareOutput(JSON.stringify(reported), 0);

    expect(notes).toEqual(["acme shadowed"]);
  });

  test("a plain session's sync prepare reports no plugin-folder warning", async () => {
    sessionPrepareDeps.syncCompanionUnattended = unattended({ changed: true });

    const result = await prepareSession({
      runtime: "claude",
      runtimes: ["claude"],
      companionPath,
      repository,
      mode: "sync",
    });

    expect(calls).toContain("files");
    expect(result.warnings).toEqual(["acme shadowed"]);
  });
});

describe.skipIf(process.getuid?.() === 0)("a Claude plugin folder Mate cannot write", () => {
  let root: string;
  let folder: string;

  const publish = () =>
    publishClaudePluginFolders(
      [
        {
          pluginId: "acme-cap",
          enabled: true,
          contributions: { pluginDirectories: [{ path: folder }] },
        },
      ],
      { bundledPluginRoot: path.join(root, "bundled"), userMarketplaces: new Map() },
    );

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "prepare-plugin-folder-")));
    folder = path.join(root, "acme");
    await fs.mkdir(path.join(folder, ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(folder, ".claude-plugin", "plugin.json"), `{"name":"acme"}\n`);
    await makeFolderUnwritable(path.join(folder, ".claude-plugin"));
    sessionPrepareDeps.syncCompanionFiles = mock(async () => publish());
    sessionPrepareDeps.runWrapPass = mock(async () => ({
      kind: "current" as const,
      projectionRoot: "",
      companionPath,
      documents: [],
      writtenDocuments: [],
      changed: { written: [], removed: [] },
      warnings: [],
      runtimes: new Set<"claude" | "opencode">(["claude"]),
      wrapState: passWrapState,
      claudePluginFolders: await publish(),
    }));
  });

  afterEach(async () => {
    await makeFolderWritable(path.join(folder, ".claude-plugin"));
    await fs.rm(root, { recursive: true, force: true });
  });

  const naming = (warnings: string[]) => warnings.filter((warning) => warning.includes(folder));

  test("a managed launch in a Working Repository names it once, and passes it", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(naming(result.warnings)).toEqual([
      expect.stringContaining("acme-cap: Claude plugin folder"),
    ]);
    expect(result.claudePluginDirectories).toEqual([folder]);
  });

  test("a companion-scoped launch names it once", async () => {
    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      mode: "attended",
      config,
    });

    expect(naming(result.warnings)).toHaveLength(1);
  });

  test.each(["local", "sync"] as const)(
    "a plain session's %s prepare names it not at all",
    async (mode) => {
      sessionPrepareDeps.syncCompanionUnattended = unattended({ changed: true });

      const result = await prepareSession({
        runtime: "claude",
        runtimes: ["claude"],
        companionPath,
        repository,
        mode,
      });

      expect(sessionPrepareDeps.syncCompanionFiles).toHaveBeenCalled();
      expect(sessionPrepareDeps.runWrapPass).toHaveBeenCalled();
      expect(naming(result.warnings)).toEqual([]);
    },
  );

  test("an OpenCode launch names it not at all", async () => {
    const result = await prepareSession({
      runtime: "opencode",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(naming(result.warnings)).toEqual([]);
  });
});

describe("preflight session kind", () => {
  test.each([
    ["attended", "with a repository", "managed-repo"],
    ["attended", "without a repository", "managed-companion"],
    ["local", "with a repository", "unmanaged"],
  ] as const)("a %s prepare %s preflights a %s session", async (mode, scope, kind) => {
    await prepareSession({
      runtime: "claude",
      companionPath,
      ...(scope === "with a repository" ? { repository } : {}),
      mode,
      config,
    });

    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "claude", sessionKind: kind }),
    );
  });

  test("a sync prepare preflights an unmanaged session", async () => {
    sessionPrepareDeps.syncCompanionUnattended = unattended({ changed: true });

    await prepareSession({ runtime: "opencode", companionPath, repository, mode: "sync" });

    expect(sessionPrepareDeps.runCapabilityPreflight).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "opencode", sessionKind: "unmanaged" }),
    );
  });
});

describe("a prepare under an audience", () => {
  const originalHomeDir = runtimeDocumentDeps.homeDir;
  const originalAudience = process.env.MATE_AUDIENCE;
  const previousDistribution = getActiveDistribution();
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-prepare-audience-"));
    runtimeDocumentDeps.homeDir = () => path.join(root, "home");
  });

  afterEach(async () => {
    runtimeDocumentDeps.homeDir = originalHomeDir;
    setActiveDistribution(previousDistribution);
    if (originalAudience === undefined) delete process.env.MATE_AUDIENCE;
    else process.env.MATE_AUDIENCE = originalAudience;
    await fs.rm(root, { recursive: true, force: true });
  });

  function contributing(id: string): CapabilityPlugin {
    const contributions = {
      mcpServers: [{ name: `${id}-docs`, command: `${id}-mcp` }],
      permissionEntries: [`Bash(${id}:*)`],
      guidanceSections: [{ content: `${id} guidance` }],
    };
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled: () => true,
      async apply() {},
      async teardown() {},
      getRuntimeContributions: () => ({ claude: contributions, opencode: contributions }),
    };
  }

  async function filesContaining(dir: string, needle: string): Promise<string[]> {
    const hits: string[] = [];
    for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (!entry.isFile() || file.includes(`${path.sep}.git${path.sep}`)) continue;
      if ((await fs.readFile(file, "utf8")).includes(needle)) hits.push(file);
    }
    return hits;
  }

  const withAudience = {
    ...(config as object),
    mcpManager: {
      servers: {
        "acme-docs": { command: "acme-docs-mcp" },
        "acme-api": { command: "acme-api-mcp" },
      },
      enabled: { servers: ["acme-docs"] },
    },
    audiences: { ba: { mcpManager: { enable: { servers: ["acme-api"] } } } },
  } as never;

  test("an attended Claude prepare carries the servers the audience adds to the base set", async () => {
    process.env.MATE_AUDIENCE = "ba";

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      mode: "attended",
      config: withAudience,
    });

    expect(result.audienceClaudeMcpServers).toEqual({ "acme-api": { command: "acme-api-mcp" } });
  });

  test.each(["local", "sync"] as const)("a %s prepare carries none", async (mode) => {
    process.env.MATE_AUDIENCE = "ba";
    sessionPrepareDeps.readCompanionConfig = mock(async () => withAudience);
    sessionPrepareDeps.syncCompanionUnattended = unattended({ changed: true });

    const result = await prepareSession({
      runtime: "claude",
      companionPath,
      repository,
      mode,
      config: withAudience,
    });

    expect(result.steps.some((step) => step.step === "file-sync")).toBe(true);
    expect(result.audienceClaudeMcpServers).toBeUndefined();
  });

  test("renders the wrap and the companion sync from base only", async () => {
    const companion = path.join(root, "companion");
    const working = { id: "acme", path: path.join(root, "working") };
    await fs.mkdir(path.join(companion, `.${FRAMEWORK_NAME}`, "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      "allowedAgents:\n  - claude\n  - opencode\ncapabilities: []\naudiences:\n  ba: {}\n",
    );
    initRepo(working.path);
    await writeRepoLocalRegistryEntry(working.path, companion, working, "git");
    const registry = new PluginRegistry([
      ...previousDistribution.registry.getEntries(),
      contributing("acme-base"),
    ]);
    registry.register({
      plugin: contributing("acme-reader"),
      policy: "optional",
      origin: { kind: "audience", name: "ba" },
    });
    setActiveDistribution({ ...previousDistribution, registry });
    process.env.MATE_AUDIENCE = "ba";
    for (const dep of [
      "readCompanionConfig",
      "syncCompanionFiles",
      "projectLaunch",
      "refreshProjectionRoot",
      "runWrapPass",
    ] as const) {
      Object.assign(sessionPrepareDeps, { [dep]: original[dep] });
    }

    const result = await prepareSession({
      runtime: "claude",
      adoptedRuntimes: ["opencode"],
      companionPath: companion,
      repository: working,
      mode: "attended",
    });

    expect(result.failure).toBeUndefined();
    expect(await fs.readFile(path.join(root, "home", ".claude.json"), "utf8")).toContain(
      "acme-base-docs",
    );
    expect(await filesContaining(working.path, "acme-base")).toEqual(
      expect.arrayContaining([
        path.join(working.path, ".claude", "settings.local.json"),
        path.join(working.path, ".opencode", "opencode.json"),
      ]),
    );
    expect(await filesContaining(root, "acme-reader")).toEqual([]);
  });
});
