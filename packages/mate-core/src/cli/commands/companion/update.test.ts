import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { parse } from "yaml";

import { createStartupProgress } from "../../../lib/components/startup-progress";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { skillsCliDeps } from "../../../lib/skills-cli";
import type { GitOps } from "../artifact/finish/git";
import { defaultGitOps } from "../artifact/finish/git";
import { skillIgnoreEntries, untrackSkillCopies } from "../../../tools/setup/mate-skill-copies";
import type { ManagedOutputEntry, ManagedOutputReport } from "../../../tools/setup/plugin";
import {
  companionUpdateDeps,
  diffChangedPaths,
  DELETED,
  ownerOf,
  runCompanionUpdateCommand,
  snapshotChangedPaths,
} from "./update";
import { channels } from "../../print";

const original = { ...companionUpdateDeps };
const originalSkillsCli = { ...skillsCliDeps };
const COMPANION = "/tmp/acme-companion";
const CONFIG: FrameworkConfig = { type: "companion", allowedAgents: ["claude"] };

interface World {
  changed: Set<string>;
  content: Map<string, string>;
}

function write(world: World, filePath: string, content: string): void {
  world.changed.add(filePath);
  world.content.set(filePath, content);
}

function fakeGit(world: World, overrides: Partial<GitOps> = {}): GitOps {
  return {
    currentBranch: async () => "main",
    defaultBranch: async () => "main",
    changedPaths: async () => [...world.changed],
    stagedPaths: async () => [],
    add: mock(async () => {}),
    hasStagedChanges: async () => false,
    commit: mock(async () => {}),
    hasUpstream: async () => true,
    fetch: async () => {},
    rebaseOntoUpstream: async () => ({ ok: true, conflictedPaths: [] }),
    push: mock(async () => ({ ok: true, error: "" })),
    ...overrides,
  };
}

interface Setup {
  world: World;
  git: GitOps;
  sync: ReturnType<typeof mock>;
  skills: ReturnType<typeof mock>;
  floor: ReturnType<typeof mock>;
  confirm: ReturnType<typeof mock>;
  untrack: ReturnType<typeof mock>;
}

function setup(
  options: {
    current?: string;
    latest?: string | Error;
    sync?: (world: World) => void | ManagedOutputReport | Promise<void | ManagedOutputReport>;
    floorWrites?: boolean;
    skillsLock?: boolean;
    skills?: () => Promise<void>;
    answers?: boolean[];
    interactive?: boolean;
    git?: Partial<GitOps>;
    world?: World;
    untracked?: string[];
  } = {},
): Setup {
  const world = options.world ?? { changed: new Set(), content: new Map() };
  const git = fakeGit(world, options.git);
  const sync = mock(async (companionPath: string, config: FrameworkConfig) => ({
    companionPath,
    config,
    report: (await options.sync?.(world)) ?? [],
  }));
  const skills = mock(options.skills ?? (async () => {}));
  const floor = mock(async () => {
    if (options.floorWrites === false) return false;
    write(world, ".mate/config/framework.yaml", "engines-bumped");
    return true;
  });
  const answers = [...(options.answers ?? [])];
  const confirm = mock(async () => answers.shift() ?? false);
  const untrack = mock(async () => options.untracked ?? []);
  Object.assign(companionUpdateDeps, {
    resolveCompanionPath: async () => COMPANION,
    resolveProjectedCompanionPath: () => undefined,
    getCurrentVersion: () => options.current ?? "0.17.0",
    fetchLatestVersion: async () => {
      const latest = options.latest ?? "0.17.0";
      if (latest instanceof Error) throw latest;
      return latest;
    },
    readEngineRange: async () => undefined,
    loadConfig: async () => CONFIG,
    syncCompanionFiles: sync,
    untrackSkillCopies: untrack,
    refreshWorkingClaudeLinks: async () => [],
    writeEngineFloor: floor,
    hasSkillsLock: async () => options.skillsLock ?? false,
    runSkillsUpdate: skills,
    createGitOps: () => git,
    snapshotPath: async (_companion: string, filePath: string) =>
      world.content.get(filePath) ?? DELETED,
    confirm,
    isInteractive: () => options.interactive ?? true,
    createProgress: (title: string) => createStartupProgress(title, { interactive: false }),
  });
  return { world, git, sync, skills, floor, confirm, untrack };
}

function captureOutput(): { out: () => string; err: () => string; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    spyOn(channels, "out").mockImplementation((text) => void out.push(`${text}\n`)),
    spyOn(process.stdout, "write").mockImplementation((chunk) => out.push(String(chunk)) > 0),
  ];
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      process.stderr.write = originalErr;
    },
  };
}

async function run(argv: string[] = []): Promise<{ out: string; err: string }> {
  const captured = captureOutput();
  try {
    await runCompanionUpdateCommand(argv);
  } finally {
    captured.restore();
  }
  return { out: captured.out(), err: captured.err() };
}

const mateSkill = (skillPath: string): ManagedOutputEntry => ({
  path: skillPath,
  change: "written",
  owner: "mate",
});
const removed = (
  removedPath: string,
  owner: ManagedOutputEntry["owner"] = "openspec",
): ManagedOutputEntry => ({ path: removedPath, change: "removed", owner });

const regenerateSkill = (world: World): ManagedOutputReport => {
  write(world, ".claude/skills/mate-grill-me/SKILL.md", "new skill");
  return [mateSkill(".claude/skills/mate-grill-me")];
};

afterEach(() => {
  Object.assign(companionUpdateDeps, original);
  Object.assign(skillsCliDeps, originalSkillsCli);
});

describe("mate companion update — progress", () => {
  test("prints every phase before the change report and the commit prompt", async () => {
    setup({ sync: regenerateSkill, answers: [false] });
    const { out } = await run();

    expect(
      out.startsWith(
        [
          "mate · Updating companion",
          "  ✓ Checking registry",
          "  ✓ Reading companion config",
          "  ✓ Syncing companion files",
          "",
        ].join("\n"),
      ),
    ).toBe(true);
    expect(out.indexOf("Syncing companion files")).toBeLessThan(out.indexOf("The update changed"));
    expect(out).toContain("changes left uncommitted");
  });

  test("a failed sync ends with ✗ before the error", async () => {
    setup({
      sync: () => {
        throw new Error("acme broke");
      },
    });
    const { out, err } = await run();

    expect(out).toContain("  ✗ Syncing companion files failed\n");
    expect(err).toContain("companion file synchronization failed: acme broke");
    expect(process.exitCode).toBe(1);
  });

  test("an unreadable config fails its own step and starts no sync", async () => {
    const { sync, floor } = setup();
    Object.assign(companionUpdateDeps, {
      loadConfig: async () => {
        throw new Error("acme is invalid");
      },
    });
    const { out, err } = await run();

    expect(out).toContain("  ✗ Reading companion config failed\n");
    expect(err).toContain("could not read the companion config: acme is invalid");
    expect(err).not.toContain("synchronization");
    expect(process.exitCode).toBe(1);
    expect(sync).not.toHaveBeenCalled();
    expect(floor).not.toHaveBeenCalled();
  });
});

describe("mate companion update — engines.mate floor", () => {
  const withFloor = (mate: string) =>
    Object.assign(companionUpdateDeps, { readEngineRange: async () => mate });

  test.each([">=0.18.0-canary.2", "^1.0.0", "0.16.0 || >=0.18.0-canary.1"])(
    "refuses a companion that requires %s and writes nothing",
    async (range) => {
      const { sync, floor, git } = setup({ sync: regenerateSkill });
      withFloor(range);
      const { err } = await run(["--yes"]);

      expect(err).toContain(`this companion requires mate ${range}`);
      expect(err).toContain("once a stable mate meets or passes that range");
      expect(process.exitCode).toBe(1);
      expect(sync).not.toHaveBeenCalled();
      expect(floor).not.toHaveBeenCalled();
      expect(git.commit).not.toHaveBeenCalled();
    },
  );

  test("names the required mate before it validates the config", async () => {
    setup();
    withFloor(">=0.18.0-canary.2");
    const loadConfig = mock(async () => {
      throw new Error("unknown key");
    });
    Object.assign(companionUpdateDeps, { loadConfig });
    const { err } = await run();

    expect(err).toContain("this companion requires mate >=0.18.0-canary.2");
    expect(loadConfig).not.toHaveBeenCalled();
  });

  test.each([">=0.17.0", "^0.15.0", "0.15.0 || 0.16.0", "not-a-range"])(
    "replaces %s",
    async (range) => {
      const { floor } = setup();
      withFloor(range);
      await run(["--yes"]);

      expect(floor).toHaveBeenCalledWith(COMPANION, ">=0.17.0");
    },
  );

  test.each([
    ["0.17.0 || >=0.19.0-canary.1", "0.17.0 || >=0.19.0-canary.1"],
    ["0.16.0 || 0.17.0 || >=0.19.0", "0.17.0 || >=0.19.0"],
    [">=0.15.0 <0.18.0 || >=0.19.0", ">=0.17.0 <0.18.0 || >=0.19.0"],
    [">=0.15.0 || >=0.19.0-canary.1", ">=0.17.0"],
    ["* || >=0.19.0", ">=0.17.0"],
  ])("raises %s to %s", async (range, raised) => {
    const { floor } = setup();
    withFloor(range);
    await run(["--yes"]);

    expect(floor).toHaveBeenCalledWith(COMPANION, raised);
  });
});

describe("mate companion update — companion resolution", () => {
  test("updates the companion the repo-local resolver answers", async () => {
    const { sync } = setup({ sync: regenerateSkill });
    await run();
    expect(sync).toHaveBeenCalledWith(COMPANION, CONFIG, { regenerateOpenSpec: true });
  });

  test("falls back to the Projection Root for a Wrapped Repository", async () => {
    const { sync } = setup({ sync: regenerateSkill });
    Object.assign(companionUpdateDeps, {
      resolveCompanionPath: async () => undefined,
      resolveProjectedCompanionPath: () => "/tmp/acme-projected",
    });
    await run();
    expect(sync).toHaveBeenCalledWith("/tmp/acme-projected", CONFIG, {
      regenerateOpenSpec: true,
    });
  });

  test("requests OpenSpec regeneration from the companion file sync", async () => {
    const { sync } = setup({ sync: regenerateSkill });
    await run();
    expect(sync).toHaveBeenCalledWith(COMPANION, CONFIG, { regenerateOpenSpec: true });
  });

  test("refuses with link guidance when no companion resolves", async () => {
    const { sync } = setup();
    Object.assign(companionUpdateDeps, {
      resolveCompanionPath: async () => undefined,
      resolveProjectedCompanionPath: () => undefined,
    });
    const { err } = await run();
    expect(err).toContain("companion link");
    expect(sync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("rejects unknown arguments", async () => {
    const { sync } = setup();
    await expect(run(["--acme"])).rejects.toThrow("Unknown option: --acme");
    expect(sync).not.toHaveBeenCalled();
  });
});

describe("mate companion update — version precondition", () => {
  test("proceeds when the running version is the newest stable", async () => {
    const { sync } = setup({ sync: regenerateSkill });
    await run();
    expect(sync).toHaveBeenCalled();
  });

  test("refuses when behind, naming both versions and `mate update`", async () => {
    const { sync, floor } = setup({ current: "0.16.2", latest: "0.17.0" });
    const { err } = await run();
    expect(err).toContain("0.16.2");
    expect(err).toContain("0.17.0");
    expect(err).toContain("mate update");
    expect(sync).not.toHaveBeenCalled();
    expect(floor).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("refuses a canary without consulting the registry", async () => {
    const fetchLatest = mock(async () => "0.17.0");
    const { sync } = setup({ current: "0.17.0-canary.11" });
    companionUpdateDeps.fetchLatestVersion = fetchLatest;
    const { err } = await run();
    expect(err).toContain("requires a stable mate");
    expect(fetchLatest).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("refuses when the registry is unreachable", async () => {
    const { sync, floor } = setup({ latest: new Error("ENOTFOUND registry.acme.test") });
    const { err } = await run();
    expect(err).toContain("could not check the registry");
    expect(sync).not.toHaveBeenCalled();
    expect(floor).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

describe("mate companion update — regeneration", () => {
  test.each(["js", "mjs", "missing"])("runs the pinned skills CLI: %s", async (kind) => {
    const runCli = mock(async () => {});
    skillsCliDeps.run = runCli;
    skillsCliDeps.locate = () =>
      kind === "missing"
        ? { missing: "the skills CLI that mate pins is missing. Reinstall mate to restore it." }
        : { bin: `/acme/skills/cli.${kind}`, version: "1.0.0" };

    if (kind === "missing") {
      await expect(companionUpdateDeps.runSkillsUpdate("/acme-companion")).rejects.toThrow(
        "Reinstall mate",
      );
      expect(runCli).not.toHaveBeenCalled();
    } else {
      await companionUpdateDeps.runSkillsUpdate("/acme-companion");
      expect(runCli).toHaveBeenCalledWith(
        process.execPath,
        [`/acme/skills/cli.${kind}`, "update", "-p", "-y"],
        { cwd: "/acme-companion" },
      );
    }
  });

  test("a failed synchronization offers no commit and does not raise the floor", async () => {
    const { git, floor, confirm } = setup({
      sync: () => {
        throw new Error("openspec update failed");
      },
    });
    const { err } = await run();
    expect(err).toContain("openspec update failed");
    expect(floor).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("refreshes third-party skills when skills-lock.json exists and commits their output", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    const { skills, git } = setup({
      world,
      floorWrites: false,
      skillsLock: true,
      skills: async () => {
        write(world, ".claude/skills/acme-skill/SKILL.md", "refreshed");
        write(world, "skills-lock.json", "relocked");
      },
      answers: [true, true],
    });
    await run();
    expect(skills).toHaveBeenCalledWith(COMPANION);
    expect(git.commit).toHaveBeenCalledWith(
      "chore(mate): update companion to mate 0.17.0",
      [".claude/skills/acme-skill/SKILL.md", "skills-lock.json"],
      { removed: [] },
    );
  });

  test("skips the skills CLI when skills-lock.json is absent", async () => {
    const { skills } = setup({ sync: regenerateSkill, skillsLock: false });
    await run();
    expect(skills).not.toHaveBeenCalled();
  });

  test("a failed skill refresh warns and continues to the floor and commit prompt", async () => {
    const { floor, confirm } = setup({
      skillsLock: true,
      skills: async () => {
        throw new Error("npx skills update exited with code 1");
      },
      answers: [false],
    });
    const { err } = await run();
    expect(err).toContain("warning");
    expect(err).toContain("exited with code 1");
    expect(floor).toHaveBeenCalledWith(COMPANION, ">=0.17.0");
    expect(confirm).toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe("mate companion update — commit scope", () => {
  test("excludes an unrelated local edit from the commit", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, "notes/acme.md", "local edit");
    const { git } = setup({ world, sync: regenerateSkill, answers: [true, false] });
    await run();
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toEqual([
      ".claude/skills/mate-grill-me/SKILL.md",
      ".mate/config/framework.yaml",
    ]);
    expect(committed).not.toContain("notes/acme.md");
  });

  test("refuses to commit when the update rewrote a locally edited file", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/acme-skill/SKILL.md", "local edit");
    const { git, confirm } = setup({
      world,
      sync: (w) => write(w, ".claude/skills/acme-skill/SKILL.md", "rewritten"),
    });
    const { err } = await run();
    expect(err).toContain(".claude/skills/acme-skill/SKILL.md");
    expect(err).toContain("can no longer be separated");
    expect(confirm).not.toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("commits rewritten OpenSpec skills and commands that were already uncommitted", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/openspec-propose/SKILL.md", "stale");
    write(world, ".opencode/commands/opsx-apply.md", "stale");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".claude/skills/openspec-propose/SKILL.md", "regenerated");
        write(w, ".opencode/commands/opsx-apply.md", "regenerated");
        return [
          removed(".claude/skills/openspec-propose"),
          removed(".opencode/commands/opsx-apply.md"),
        ];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toEqual([
      ".claude/skills/openspec-propose/SKILL.md",
      ".mate/config/framework.yaml",
      ".opencode/commands/opsx-apply.md",
    ]);
  });

  test("commits the removal of OpenSpec output that carried local edits", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/openspec-propose/SKILL.md", "local edit");
    write(world, ".claude/commands/opsx/propose.md", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".claude/skills/openspec-propose/SKILL.md", DELETED);
        write(w, ".claude/commands/opsx/propose.md", DELETED);
        return [removed(".claude/skills/openspec-propose"), removed(".claude/commands/opsx")];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toEqual([
      ".claude/commands/opsx/propose.md",
      ".claude/skills/openspec-propose/SKILL.md",
      ".mate/config/framework.yaml",
    ]);
  });

  test("does not report up to date while OpenSpec output is still uncommitted", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/openspec-propose/SKILL.md", "regenerated");
    const { git } = setup({
      world,
      floorWrites: false,
      sync: () => [removed(".claude/skills/openspec-propose")],
      answers: [true, false],
    });
    const { out } = await run();
    expect(out).not.toContain("already up to date");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toEqual([".claude/skills/openspec-propose/SKILL.md"]);
  });

  test("still excludes an unchanged unrelated local edit", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/acme-skill/SKILL.md", "local edit");
    const { git } = setup({
      world,
      sync: (w) => write(w, ".claude/skills/openspec-propose/SKILL.md", "regenerated"),
      answers: [true, false],
    });
    await run();
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).not.toContain(".claude/skills/acme-skill/SKILL.md");
  });

  test("commits stale shared-root OpenSpec output without a conflict", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".agents/skills/openspec-explore/SKILL.md", "stale");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".agents/skills/openspec-explore/SKILL.md", DELETED);
        return [removed(".agents/skills/openspec-explore")];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toContain(".agents/skills/openspec-explore/SKILL.md");
  });

  test("commits a rewritten Mate skill and warns that its local edit was overwritten", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".agents/skills/mate-grill-me/SKILL.md", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".agents/skills/mate-grill-me/SKILL.md", "new skill");
        return [mateSkill(".agents/skills/mate-grill-me")];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).toContain("overwrote local edits");
    expect(err).toContain(".agents/skills/mate-grill-me/SKILL.md");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toContain(".agents/skills/mate-grill-me/SKILL.md");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("commits already-uncommitted Mate skills the update regenerated identically", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/mate-grill-me/SKILL.md", "new skill");
    const { git } = setup({ world, sync: regenerateSkill, answers: [true, false] });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toContain(".claude/skills/mate-grill-me/SKILL.md");
  });

  test("migrates an earlier-layout companion in one run, deletions and additions", async () => {
    const legacy = [
      ".opencode/skills/openspec-explore/SKILL.md",
      ".opencode/skills/mate-grill-me/SKILL.md",
    ];
    const world: World = {
      changed: new Set(),
      content: new Map(legacy.map((file) => [file, "committed"])),
    };
    const { git } = setup({
      world,
      sync: (w) => {
        for (const file of legacy) {
          w.changed.add(file);
          w.content.delete(file);
        }
        write(w, ".agents/skills/openspec-explore/SKILL.md", "shared");
        write(w, ".agents/skills/mate-grill-me/SKILL.md", "shared");
      },
      answers: [true, false],
    });
    const { out, err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toEqual([
      ".agents/skills/mate-grill-me/SKILL.md",
      ".agents/skills/openspec-explore/SKILL.md",
      ".mate/config/framework.yaml",
      ...legacy.toSorted(),
    ]);
    for (const file of legacy) expect(out).toContain(file);
  });

  test("refuses to commit an edited .gitignore whose managed block the update rewrote", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".gitignore", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".gitignore", "managed block rewritten");
        return regenerateSkill(w);
      },
    });
    const { err } = await run();
    expect(err).toContain(".gitignore");
    expect(err).toContain("can no longer be separated");
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("commits a removed Mate-authored retired skill without a conflict", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/mate-artifact-publish/SKILL.md", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".claude/skills/mate-artifact-publish/SKILL.md", DELETED);
        return [removed(".claude/skills/mate-artifact-publish", "mate")];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).not.toContain("can no longer be separated");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toContain(".claude/skills/mate-artifact-publish/SKILL.md");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("commits untracked Mate skill copies as deletions, never as a conflict", async () => {
    const proposeCopy = ".claude/skills/mate-propose-change/SKILL.md";
    const doctorCopy = ".agents/skills/mate-react-doctor/SKILL.md";
    const world: World = { changed: new Set(), content: new Map() };
    write(world, proposeCopy, "local edit");
    write(world, doctorCopy, "local edit");
    const { git, untrack, confirm } = setup({
      world,
      sync: (w) => {
        write(w, proposeCopy, "new skill");
        write(w, doctorCopy, "new skill");
        write(w, ".gitignore", "managed block with skill entries");
        return [mateSkill(".claude/skills/mate-propose-change")];
      },
      untracked: [proposeCopy, doctorCopy],
      answers: [false],
    });
    const { err } = await run();
    expect(untrack).toHaveBeenCalledWith({
      companionPath: COMPANION,
      config: CONFIG,
      report: [mateSkill(".claude/skills/mate-propose-change")],
    });
    expect(err).not.toContain("can no longer be separated");
    expect(err).toContain(`overwrote local edits to mate-managed skills:\n  ${proposeCopy}\n`);
    expect(err).not.toContain(doctorCopy);
    expect(confirm).toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a conflict says the untracked copies stay staged", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".gitignore", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".gitignore", "managed block rewritten");
        w.changed.add(".claude/skills/mate-propose-change/SKILL.md");
      },
      untracked: [".claude/skills/mate-propose-change/SKILL.md"],
    });
    const { err } = await run();
    expect(err).toContain("can no longer be separated");
    expect(err).toContain("stay staged as deletions");
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("offers the untracked copies with the .gitignore change in one commit", async () => {
    const copy = ".claude/skills/mate-propose-change/SKILL.md";
    const { git } = setup({
      sync: (w) => {
        w.changed.add(copy);
        write(w, ".gitignore", "managed block with skill entries");
      },
      untracked: [copy],
      answers: [true, false],
    });
    await run();
    const [, committed, options] = (git.commit as ReturnType<typeof mock>).mock.calls[0] ?? [];
    expect(committed).toEqual([".gitignore", copy, ".mate/config/framework.yaml"].toSorted());
    expect(options).toEqual({ removed: [copy] });
  });

  test("excludes a user skill with a retired name that the sync left in place", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/mate-openspec-backfill/SKILL.md", "user edit");
    const { git } = setup({ world, sync: regenerateSkill, answers: [true, false] });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).not.toContain(".claude/skills/mate-openspec-backfill/SKILL.md");
  });

  test("commits a removed OpenSpec-authored skill with an unknown name", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/openspec-onboard/SKILL.md", "local edit");
    const { git } = setup({
      world,
      sync: (w) => {
        write(w, ".claude/skills/openspec-onboard/SKILL.md", DELETED);
        return [removed(".claude/skills/openspec-onboard")];
      },
      answers: [true, false],
    });
    const { err } = await run();
    expect(err).toBe("");
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).toContain(".claude/skills/openspec-onboard/SKILL.md");
  });

  test("excludes an edited user openspec-* skill the sync did not report", async () => {
    const world: World = { changed: new Set(), content: new Map() };
    write(world, ".claude/skills/openspec-acme/SKILL.md", "user edit");
    const { git } = setup({ world, sync: regenerateSkill, answers: [true, false] });
    await run();
    const committed = (git.commit as ReturnType<typeof mock>).mock.calls[0]?.[1] as string[];
    expect(committed).not.toContain(".claude/skills/openspec-acme/SKILL.md");
  });

  test("reports up to date without prompting when nothing was written", async () => {
    const { confirm, git } = setup({ floorWrites: false });
    const { out } = await run();
    expect(out).toContain("already up to date with mate 0.17.0");
    expect(confirm).not.toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe("mate companion update — commit and push prompts", () => {
  test("commits with the conventional message and pushes on confirmation", async () => {
    const { git, confirm } = setup({ sync: regenerateSkill, answers: [true, true] });
    const { out } = await run();
    expect(out).toContain(".claude/skills/mate-grill-me/SKILL.md");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(git.commit).toHaveBeenCalledWith(
      "chore(mate): update companion to mate 0.17.0",
      [".claude/skills/mate-grill-me/SKILL.md", ".mate/config/framework.yaml"],
      { removed: [] },
    );
    expect(git.push).toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("declining the commit asks no push question", async () => {
    const { git, confirm } = setup({ sync: regenerateSkill, answers: [false] });
    await run();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(git.commit).not.toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("never consults the companion's git policy", async () => {
    const { confirm } = setup({ sync: regenerateSkill, answers: [true, true] });
    await run();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  test("--yes answers both prompts", async () => {
    const { git, confirm } = setup({ sync: regenerateSkill, interactive: false });
    await run(["--yes"]);
    expect(confirm).not.toHaveBeenCalled();
    expect(git.commit).toHaveBeenCalled();
    expect(git.push).toHaveBeenCalled();
  });

  test("a non-interactive shell without --yes leaves changes uncommitted", async () => {
    const { git, confirm } = setup({ sync: regenerateSkill, interactive: false });
    const { out } = await run();
    expect(out).toContain("left uncommitted");
    expect(confirm).not.toHaveBeenCalled();
    expect(git.commit).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("no upstream keeps the local commit", async () => {
    const { git } = setup({
      sync: regenerateSkill,
      answers: [true, true],
      git: { hasUpstream: async () => false },
    });
    const { err } = await run();
    expect(err).toContain("no upstream");
    expect(git.commit).toHaveBeenCalled();
    expect(git.push).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a rejected push reports and exits non-zero", async () => {
    setup({
      sync: regenerateSkill,
      answers: [true, true],
      git: { push: async () => ({ ok: false, error: "rejected (fetch first)" }) },
    });
    const { err } = await run();
    expect(err).toContain("push failed");
    expect(err).toContain("rejected (fetch first)");
    expect(process.exitCode).toBe(1);
  });
});

describe("ownerOf", () => {
  const report: ManagedOutputReport = [
    mateSkill(".claude/skills/mate-grill-me"),
    removed(".agents/skills/.openspec-target"),
  ];

  test.each([
    [".claude/skills/mate-grill-me/SKILL.md", "mate"],
    [".claude/skills/mate-grill-me/", "mate"],
    [".claude/skills/mate-grill-me", "mate"],
    [".agents/skills/.openspec-target", "openspec"],
    [".claude/skills/", undefined],
    [".claude/skills/mate-grill-me-acme/SKILL.md", undefined],
    [".gitignore", undefined],
  ] as const)("%s → %s", (changedPath, owner) => {
    expect(ownerOf(changedPath, report)).toBe(owner);
  });
});

describe("mate companion update — real working tree", () => {
  let root: string;

  function git(...args: string[]): void {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-companion-"));
    git("init", "-q");
    git("config", "user.email", "acme@example.test");
    git("config", "user.name", "Acme");
    await fs.mkdir(path.join(root, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".mate", "config", "framework.yaml"),
      "type: companion\nallowedAgents:\n  - claude\n",
    );
    await fs.writeFile(path.join(root, "tracked.md"), "v1\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test("detects writes inside an untracked directory and deletions, and flags rewritten local edits", async () => {
    await fs.mkdir(path.join(root, "skills", "acme"), { recursive: true });
    await fs.writeFile(path.join(root, "skills", "acme", "SKILL.md"), "local\n");
    await fs.writeFile(path.join(root, "notes.md"), "untouched\n");
    const ops = defaultGitOps(root, undefined);
    const before = await snapshotChangedPaths(root, ops);

    await fs.writeFile(path.join(root, "skills", "acme", "SKILL.md"), "regenerated\n");
    await fs.rm(path.join(root, "tracked.md"));
    await fs.mkdir(path.join(root, "fresh"), { recursive: true });
    await fs.writeFile(path.join(root, "fresh", "SKILL.md"), "new\n");

    const changes = await diffChangedPaths(root, ops, before, [mateSkill("skills/acme")]);
    expect(changes.written).toEqual(["fresh/", "skills/", "tracked.md"]);
    expect(changes.conflict).toEqual(["skills/"]);
  });

  test("a removed OpenSpec-authored skill is generated output, a kept user skill with a retired name is not Mate's", async () => {
    const onboard = path.join(root, ".claude", "skills", "openspec-onboard");
    const retired = path.join(root, ".claude", "skills", "mate-openspec-backfill");
    await fs.mkdir(onboard, { recursive: true });
    await fs.mkdir(retired, { recursive: true });
    await fs.writeFile(path.join(onboard, "SKILL.md"), "---\nmetadata:\n  author: openspec\n---\n");
    await fs.writeFile(path.join(retired, "SKILL.md"), "mine\n");
    git("add", ".");
    git("commit", "-q", "-m", "skills");
    await fs.appendFile(path.join(onboard, "SKILL.md"), "edited\n");
    await fs.appendFile(path.join(retired, "SKILL.md"), "edited\n");
    const ops = defaultGitOps(root, undefined);
    const before = await snapshotChangedPaths(root, ops);

    await fs.rm(onboard, { recursive: true });

    const changes = await diffChangedPaths(root, ops, before, [
      removed(".claude/skills/openspec-onboard"),
    ]);
    expect(changes).toEqual({
      written: [".claude/skills/openspec-onboard/SKILL.md"],
      conflict: [],
      overwritten: [],
    });
  });

  test("untracked Mate skill copies are committed as deletions and stay on disk", async () => {
    const write = async (relative: string, content: string) => {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fs.writeFile(path.join(root, relative), content);
    };
    const propose = ".claude/skills/mate-propose-change/SKILL.md";
    const shared = ".agents/skills/mate-propose-change/SKILL.md";
    const retired = ".claude/skills/mate-artifact-publish/SKILL.md";
    const team = ".agents/skills/acme/SKILL.md";
    for (const file of [propose, shared, team]) await write(file, "v1\n");
    await write(retired, "---\nmetadata:\n  author: mate\n---\n");
    git("add", ".");
    git("commit", "-q", "-m", "skills");
    await write(propose, "local edit\n");
    const ops = defaultGitOps(root, undefined);
    const before = await snapshotChangedPaths(root, ops);

    await write(propose, "v2\n");
    await write(shared, "v2\n");
    await fs.rm(path.dirname(path.join(root, retired)), { recursive: true });
    const entries = skillIgnoreEntries(["mate-propose-change"]);
    await write(".gitignore", `${entries.join("\n")}\n`);
    const untracked = await untrackSkillCopies(root, entries);

    const changes = await diffChangedPaths(
      root,
      ops,
      before,
      [
        mateSkill(".claude/skills/mate-propose-change"),
        removed(".claude/skills/mate-artifact-publish", "mate"),
      ],
      untracked,
    );
    expect(changes).toEqual({
      written: [
        ".agents/skills/mate-propose-change/SKILL.md",
        ".claude/skills/mate-artifact-publish/SKILL.md",
        ".claude/skills/mate-propose-change/SKILL.md",
        ".gitignore",
      ],
      conflict: [],
      overwritten: [propose],
    });
    await ops.add(changes.written);
    await ops.commit("update", changes.written, { removed: untracked });

    const show = spawnSync("git", ["show", "--format=", "--name-status", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(show.stdout.trim().split("\n")).toEqual([
      `D\t${shared}`,
      `D\t${retired}`,
      `D\t${propose}`,
      "A\t.gitignore",
    ]);
    const tracked = spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).stdout;
    expect(tracked).toContain(team);
    expect(tracked).not.toContain("mate-propose-change");
    expect(await fs.readFile(path.join(root, propose), "utf8")).toBe("v2\n");

    await write(shared, "local edit\n");
    expect(await ops.changedPaths()).toEqual([]);
  });

  test("raises engines.mate, preserves other keys, and leaves an equal floor untouched", async () => {
    const configPath = path.join(root, ".mate", "config", "framework.yaml");
    expect(await companionUpdateDeps.writeEngineFloor(root, ">=0.17.0")).toBe(true);
    const raised = parse(await fs.readFile(configPath, "utf8"));
    expect(raised).toEqual({
      type: "companion",
      allowedAgents: ["claude"],
      engines: { mate: ">=0.17.0" },
    });

    const stat = await fs.stat(configPath);
    expect(await companionUpdateDeps.writeEngineFloor(root, ">=0.17.0")).toBe(false);
    expect((await fs.stat(configPath)).mtimeMs).toBe(stat.mtimeMs);
  });

  test("reads engines.mate from a config with unknown keys", async () => {
    const configPath = path.join(root, ".mate", "config", "framework.yaml");
    await fs.writeFile(configPath, 'acme: true\nengines:\n  mate: ">=0.18.0"\n');
    expect(await companionUpdateDeps.readEngineRange(root)).toBe(">=0.18.0");
    await fs.writeFile(configPath, "type: companion\nengines: acme\n");
    expect(await companionUpdateDeps.readEngineRange(root)).toBeUndefined();
    await fs.rm(configPath);
    expect(await companionUpdateDeps.readEngineRange(root)).toBeUndefined();
  });

  test("replaces an older floor", async () => {
    const configPath = path.join(root, ".mate", "config", "framework.yaml");
    await fs.writeFile(
      configPath,
      'type: companion\nengines:\n  mate: ">=0.15.0"\n  acme: ">=1.0.0"\n',
    );
    await companionUpdateDeps.writeEngineFloor(root, ">=0.17.0");
    expect(parse(await fs.readFile(configPath, "utf8")).engines).toEqual({
      mate: ">=0.17.0",
      acme: ">=1.0.0",
    });
  });
});

describe("mate companion update — Working Repository Claude links", () => {
  const REPO = { id: "acme/shop", path: "/tmp/acme-shop" };

  test("refreshes the links with the companion's config", async () => {
    setup({ sync: regenerateSkill });
    const refresh = mock(async () => [{ repository: REPO, outcome: "written" as const }]);
    Object.assign(companionUpdateDeps, { refreshWorkingClaudeLinks: refresh });
    const { out } = await run(["--yes"]);
    expect(refresh).toHaveBeenCalledWith(COMPANION, CONFIG);
    expect(out).toContain("Refreshed Claude skill and command links in /tmp/acme-shop");
  });

  test("refreshes the links even when the companion is already up to date", async () => {
    setup({ floorWrites: false });
    const refresh = mock(async () => [{ repository: REPO, outcome: "written" as const }]);
    Object.assign(companionUpdateDeps, { refreshWorkingClaudeLinks: refresh });
    const { out } = await run();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(out).toContain("already up to date");
  });

  test("warns about a repository it could not refresh and still finishes", async () => {
    setup({ floorWrites: false });
    Object.assign(companionUpdateDeps, {
      refreshWorkingClaudeLinks: async () => [
        { repository: REPO, outcome: "failed" as const, error: "EACCES" },
      ],
    });
    const { err } = await run();
    expect(err).toContain("could not refresh Claude links in /tmp/acme-shop: EACCES");
    expect(process.exitCode).toBe(0);
  });

  test("reports a repository whose links are already current", async () => {
    setup({ floorWrites: false });
    Object.assign(companionUpdateDeps, {
      refreshWorkingClaudeLinks: async () => [{ repository: REPO, outcome: "current" as const }],
    });
    const { out } = await run();
    expect(out).toContain("Claude links already current in /tmp/acme-shop");
  });

  test("does not refresh when the companion sync fails", async () => {
    setup({
      sync: () => {
        throw new Error("boom");
      },
    });
    const refresh = mock(async () => []);
    Object.assign(companionUpdateDeps, { refreshWorkingClaudeLinks: refresh });
    await run();
    expect(refresh).not.toHaveBeenCalled();
  });
});
