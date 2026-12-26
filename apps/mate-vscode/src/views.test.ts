import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { countTasks, readOpenChanges, readyToSubmit } from "./changes";
import {
  MateNotFoundError,
  pendingArtifacts,
  prepareWorkspace,
  runMateJson,
  shellQuote,
  worksetBranchNames,
} from "./mate";
import { toPendingItems } from "./pending";
import { resolveRepository, umbrellaWorktrees } from "./repository";
import { umbrellaFixture } from "./umbrella.fixture";
import { parseWorktrees, worksetBranchTest } from "./worktrees";

describe("umbrellaWorktrees", () => {
  test("mirrored worktrees with their branch, then each child's own worktrees by child", async () => {
    const acme = await umbrellaFixture();
    try {
      const repository = await resolveRepository(acme.umbrella);
      if (repository?.kind !== "umbrella") throw new Error("Fixture must be an umbrella");
      expect(await umbrellaWorktrees(repository)).toEqual({
        mirrored: [{ path: acme.mirrored, branch: "workset/acme-fix", workset: true }],
        children: [
          { name: "api", worktrees: [{ path: acme.scratch, branch: "spike", workset: false }] },
        ],
      });
      expect(
        (await umbrellaWorktrees(repository, worksetBranchTest(new Set(["spike"])))).children[0]!
          .worktrees[0]!.workset,
      ).toBe(true);
    } finally {
      await fs.rm(acme.root, { recursive: true, force: true });
    }
  });

  test("a mirrored worktree window lists neither the main checkouts nor its own children", async () => {
    const acme = await umbrellaFixture();
    try {
      const repository = await resolveRepository(acme.mirrored);
      if (repository?.kind !== "umbrella") throw new Error("Fixture must be an umbrella");
      expect(await umbrellaWorktrees(repository)).toEqual({
        mirrored: [],
        children: [
          { name: "api", worktrees: [{ path: acme.scratch, branch: "spike", workset: false }] },
        ],
      });
    } finally {
      await fs.rm(acme.root, { recursive: true, force: true });
    }
  });
});

describe("parseWorktrees", () => {
  test("marks branches an open change records, whatever their name", () => {
    const porcelain = [
      "worktree /work/acme.worktrees/team",
      "branch refs/heads/feature/ABC-123-acme",
      "",
      "worktree /work/acme.worktrees/other",
      "branch refs/heads/feature/acme-other",
      "",
    ].join("\n");
    expect(parseWorktrees(porcelain, worksetBranchTest(new Set(["feature/ABC-123-acme"])))).toEqual(
      [
        {
          path: path.normalize("/work/acme.worktrees/team"),
          branch: "feature/ABC-123-acme",
          workset: true,
        },
        {
          path: path.normalize("/work/acme.worktrees/other"),
          branch: "feature/acme-other",
          workset: false,
        },
      ],
    );
  });

  test("marks branches whose pattern holds a known Workset id, beside workset/", async () => {
    const reply = (value: unknown) => async () => ({
      code: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    const names = await worksetBranchNames(
      "/work/acme",
      reply({
        ok: true,
        paths: [],
        worksetBranches: ["^feature/([a-z-]+)$"],
        worksetIds: ["acme"],
      }),
    );
    const isWorksetBranch = worksetBranchTest(new Set(), names);
    expect(["feature/acme", "workset/acme", "feature/spike", "spike"].map(isWorksetBranch)).toEqual(
      [true, true, false, false],
    );
    expect(await worksetBranchNames("/work/acme", reply({ ok: true, paths: [] }))).toEqual({
      patterns: [],
      ids: [],
    });
  });

  test("lists worktrees, marks Workset branches, skips bare entries", () => {
    const porcelain = [
      "worktree /work/acme",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /work/acme.worktrees/queue",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/workset/acme-queue",
      "",
      "worktree /work/acme.worktrees/detached",
      "HEAD 3333333333333333333333333333333333333333",
      "detached",
      "",
      "worktree /work/acme.git",
      "bare",
      "",
    ].join("\n");
    expect(parseWorktrees(porcelain)).toEqual([
      { path: path.normalize("/work/acme"), branch: "main", workset: false },
      {
        path: path.normalize("/work/acme.worktrees/queue"),
        branch: "workset/acme-queue",
        workset: true,
      },
      { path: path.normalize("/work/acme.worktrees/detached"), workset: false },
    ]);
  });
});

describe("open changes", () => {
  let repo: string;
  afterEach(async () => {
    if (repo) await fs.rm(repo, { recursive: true, force: true });
  });

  test("counts task checkboxes", () => {
    expect(countTasks("- [x] 1.1 a\n- [ ] 1.2 b\n  - [X] 1.3 c\n- not a task")).toEqual({
      done: 2,
      total: 3,
    });
  });

  test("is ready to submit only when every task of at least one is checked", () => {
    expect(readyToSubmit({ done: 5, total: 5 })).toBe(true);
    expect(readyToSubmit({ done: 2, total: 7 })).toBe(false);
    expect(readyToSubmit({ done: 0, total: 0 })).toBe(false);
  });

  test("lists active changes with progress and skips archive", async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "acme-repo-"));
    const changes = path.join(repo, ".mate", "companion", "openspec", "changes");
    await fs.mkdir(path.join(changes, "archive", "2026-01-01-old"), { recursive: true });
    await fs.mkdir(path.join(changes, "acme-queue"), { recursive: true });
    await fs.writeFile(path.join(changes, "acme-queue", "proposal.md"), "# acme");
    await fs.writeFile(
      path.join(changes, "acme-queue", "tasks.md"),
      "- [x] a\n- [x] b\n- [x] c\n- [ ] d\n- [ ] e\n",
    );
    await fs.mkdir(path.join(changes, "acme-tasks-only"));
    await fs.writeFile(path.join(changes, "acme-tasks-only", "tasks.md"), "- [ ] a\n");

    expect(await readOpenChanges(repo)).toEqual({
      linked: true,
      changes: [
        {
          name: "acme-queue",
          done: 3,
          total: 5,
          file: path.join(changes, "acme-queue", "proposal.md"),
        },
        {
          name: "acme-tasks-only",
          done: 0,
          total: 1,
          file: path.join(changes, "acme-tasks-only", "tasks.md"),
        },
      ],
    });
  });

  test("reports an unlinked repository", async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "acme-repo-"));
    expect(await readOpenChanges(repo)).toEqual({ linked: false });
  });
});

describe("toPendingItems", () => {
  test("marks archives waiting for merge", () => {
    expect(
      toPendingItems({
        pending: [
          { name: "acme-queue", anchor: "2026-01-01-acme-queue", delivery: { status: "waiting" } },
          { name: "acme-done", anchor: "2026-01-02-acme-done", delivery: { status: "merged" } },
        ],
      }),
    ).toEqual([
      { name: "acme-queue", anchor: "2026-01-01-acme-queue", waitingForMerge: true },
      { name: "acme-done", anchor: "2026-01-02-acme-done", waitingForMerge: false },
    ]);
  });
});

describe("runMateJson", () => {
  test("quotes arguments and parses JSON after profile noise", async () => {
    let command = "";
    const result = await runMateJson<{ ok: boolean }>(
      ["session", "remove", "it's"],
      "/work",
      async (line) => {
        command = line;
        return { code: 0, stdout: 'motd\n{"ok": true}\n', stderr: "" };
      },
    );
    expect(command).toBe(`mate 'session' 'remove' ${shellQuote("it's")}`);
    expect(result).toEqual({ ok: true });
  });

  test("exit 127 means mate was not found and names setup", async () => {
    const error = await runMateJson(["session", "list"], "/work", async () => ({
      code: 127,
      stdout: "",
      stderr: "zsh: command not found: mate",
    })).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(MateNotFoundError);
    expect((error as Error).message).toContain("mate vscode setup");
  });

  test("other failures surface the last stderr line", async () => {
    const error = await runMateJson(["artifact", "pending"], "/work", async () => ({
      code: 1,
      stdout: "",
      stderr: "warning\nmate: no companion is linked\n",
    })).catch((caught: Error) => caught);
    expect((error as Error).message).toBe("mate: no companion is linked");
  });
});

describe("pendingArtifacts", () => {
  test("skips the merge check, which fetches into the Working Repository", async () => {
    let command = "";
    await pendingArtifacts("/work", async (line) => {
      command = line;
      return { code: 0, stdout: "{}", stderr: "" };
    });
    expect(command).toContain("'--no-merge-check'");
  });
});

describe("prepareWorkspace", () => {
  test("checks CLI support before preparing, without a launch marker", async () => {
    const calls: unknown[][] = [];
    const result = await prepareWorkspace("/work/acme", async (...args) => {
      calls.push(args);
      return {
        code: 0,
        stdout:
          calls.length === 1
            ? "mate companion open [--no-open] [--json]\n"
            : '{"workspacePath":"/work/acme/.mate/acme.mate.code-workspace"}',
        stderr: "",
      };
    });
    expect(result.workspacePath).toBe("/work/acme/.mate/acme.mate.code-workspace");
    expect(calls).toEqual([
      ["mate '--help'", "/work/acme"],
      ["mate 'companion' 'open' '--no-open' '--json'", "/work/acme"],
    ]);
  });

  test("never runs an old CLI's open command when it silently ignores unknown flags", async () => {
    const calls: string[] = [];
    await expect(
      prepareWorkspace("/work/acme", async (command) => {
        calls.push(command);
        return { code: 0, stdout: "mate companion open\n", stderr: "" };
      }),
    ).rejects.toThrow("Update Mate");
    expect(calls).toEqual(["mate '--help'"]);
  });

  test("reports an absent CLI without a preparation attempt", async () => {
    await expect(
      prepareWorkspace("/work/acme", async () => ({ code: 127, stdout: "", stderr: "not found" })),
    ).rejects.toBeInstanceOf(MateNotFoundError);
  });
});
