import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WorkspaceInventoryV1 } from "../../../lib/orchestrator/workspace-inventory";
import type { WorksetRecord } from "../../../lib/workset/record";
import type { WorktreeResult } from "../../../lib/workset/worktree";
import { runWorkingWorktreeCommand, type WorkingWorktreeDeps } from "./worktree";
import { channels } from "../../print";

let root: string;
let out: string[];
let err: string[];
let restore: (() => void)[];

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mate-worktree-cmd-")));
  out = [];
  err = [];
  const stdout = spyOn(channels, "out").mockImplementation((text) => void out.push(`${text}\n`));
  const stderr = spyOn(channels, "err").mockImplementation((line: string) => void err.push(line));
  restore = [() => stdout.mockRestore(), () => stderr.mockRestore()];
});

afterEach(() => {
  for (const undo of restore) undo();
  fs.rmSync(root, { recursive: true, force: true });
});

function companionAt(name: string): string {
  const companion = path.join(root, name);
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
  fs.writeFileSync(path.join(companion, ".mate", "config", "framework.yaml"), "type: companion\n");
  return companion;
}

function inventory(...companions: string[]): WorkspaceInventoryV1 {
  return {
    schemaVersion: 1,
    companions: [],
    pairings: companions.map((companionPath) => ({
      companionPath,
      repository: { id: "web", path: path.join(root, "src", "web") },
      health: "ready",
      ambiguous: companions.length > 1,
    })),
  };
}

const created: WorktreeResult = {
  workset: "acme-login",
  ok: true,
  repositories: [
    {
      repository: "acme/web",
      checkout: "/src/web",
      path: "/src/web.worktrees/acme-login",
      branch: "workset/acme-login",
      action: "created",
      install: { command: "bun install", outcome: "ok" },
      wrap: { runtimes: ["claude"], outcome: "ok" },
      include: { sources: [], copied: [], failed: [] },
      missingEnv: [".env"],
    },
  ],
  diagnostics: [],
  warnings: [],
};

const included: WorktreeResult = {
  ...created,
  ok: false,
  repositories: [
    {
      ...created.repositories[0]!,
      include: {
        sources: [".worktreeinclude", ".worktreeinclude.local"],
        copied: [".env"],
        failed: [{ path: ".npmrc", reason: "EACCES" }],
      },
      missingEnv: [],
      error: "copying .npmrc failed",
    },
  ],
};

function deps(overrides: Partial<WorkingWorktreeDeps> = {}): WorkingWorktreeDeps {
  return {
    cwd: path.join(root, "src", "web"),
    checkoutRoots: async () => [path.join(root, "src", "web")],
    collectInventory: async () => inventory(companionAt("acme-companion")),
    create: async () => created,
    ...overrides,
  };
}

describe("mate working worktree", () => {
  test("refuses a second Workset and creates nothing", async () => {
    let called = false;
    await expect(
      runWorkingWorktreeCommand(
        ["acme-login", "extra"],
        deps({ create: async () => ((called = true), created) }),
      ),
    ).rejects.toThrow("Unexpected argument: extra");
    expect(called).toBe(false);
  });

  test.each([
    [[]],
    [["prune", "--no-install"]],
    [["acme-login", "--change", "acme-form"]],
    [["prune", "--change", "acme-form"]],
    [["acme-login", "--enter"]],
    [["prune", "--enter"]],
    [["acme-login", "--take-branch"]],
    [["prune", "--take-branch"]],
  ])("refuses %j with the usage", async (argv) => {
    let called = false;
    await runWorkingWorktreeCommand(
      argv,
      deps({
        create: async () => ((called = true), created),
        createForChange: async () => ((called = true), created),
      }),
    );
    expect(process.exitCode).toBe(1);
    expect(err[0]).toStartWith("mate: working worktree needs a Workset or --change;");
    expect(err[0]).toContain("Usage: mate working worktree <workset-id> [options]");
    expect(called).toBe(false);
  });

  test("an invalid workflow declaration creates nothing", async () => {
    const config = path.join(companionAt("acme-companion"), ".mate", "config");
    fs.writeFileSync(path.join(config, "workflow.yaml"), "version: 2\n");
    let called = false;
    await runWorkingWorktreeCommand(
      ["acme-login"],
      deps({ create: async () => ((called = true), created) }),
    );
    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toContain("workflow.yaml is invalid");
    expect(called).toBe(false);
  });

  test("--json reports an invalid workflow declaration as a failed result", async () => {
    const config = path.join(companionAt("acme-companion"), ".mate", "config");
    fs.writeFileSync(path.join(config, "workflow.yaml"), "version: 2\n");
    await runWorkingWorktreeCommand(["--change", "acme-form", "--enter", "--json"], deps());
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({
      workset: "acme-form",
      ok: false,
      repositories: [],
      diagnostics: [expect.stringContaining("workflow.yaml is invalid")],
    });
  });

  test("--take-branch reaches the change's worktree creation, and only when given", async () => {
    const seen: (boolean | undefined)[] = [];
    const createForChange = async (
      _companion: string,
      _change: string,
      options: { takeBranch?: boolean },
    ) => (seen.push(options.takeBranch), created);
    await runWorkingWorktreeCommand(
      ["--change", "acme-fix", "--take-branch", "--json"],
      deps({ createForChange }),
    );
    await runWorkingWorktreeCommand(["--change", "acme-fix", "--json"], deps({ createForChange }));
    expect(seen).toEqual([true, undefined]);
  });

  test("an ambiguous companion names both and creates nothing", async () => {
    const first = companionAt("acme-one");
    const second = companionAt("acme-two");
    let called = false;
    await runWorkingWorktreeCommand(
      ["acme-login"],
      deps({
        collectInventory: async () => inventory(first, second),
        create: async () => ((called = true), created),
      }),
    );
    expect(process.exitCode).toBe(1);
    expect(err.join("\n")).toContain(first);
    expect(err.join("\n")).toContain(second);
    expect(called).toBe(false);
  });

  describe("a stale companion registry entry", () => {
    function stale(companion: string): WorkspaceInventoryV1 {
      return {
        schemaVersion: 1,
        companions: [],
        pairings: [
          {
            companionPath: companion,
            repository: { id: "web", path: path.join(root, "src", "web.worktrees", "old") },
            health: "missing-repository",
            ambiguous: false,
          },
        ],
      };
    }

    function linkLocally(...companions: string[]): void {
      const config = path.join(root, "src", "web", ".mate", "config");
      fs.mkdirSync(config, { recursive: true });
      const pointers = companions.map((c) => `  - path: ${c}\n    repositoryId: web\n`).join("");
      fs.writeFileSync(path.join(config, "registry.yaml"), `companions:\n${pointers}`);
    }

    test("resolves the companion through the repo-local link", async () => {
      const companion = companionAt("acme-companion");
      linkLocally(companion);
      const seen: string[] = [];
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({
          collectInventory: async () => stale(companion),
          create: async (used) => (seen.push(used), created),
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([companion]);
    });

    test("a repo-local link to two companions names both and creates nothing", async () => {
      const first = companionAt("acme-one");
      const second = companionAt("acme-two");
      linkLocally(first, second);
      let called = false;
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({
          collectInventory: async () => stale(first),
          create: async () => ((called = true), created),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain(`${first}, ${second}`);
      expect(called).toBe(false);
    });

    test("no repo-local link asks for --companion", async () => {
      fs.mkdirSync(path.join(root, "src", "web"), { recursive: true });
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({ collectInventory: async () => stale(companionAt("acme-companion")) }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("is not linked to a companion; pass --companion <path>");
    });
  });

  describe("an Umbrella Repository", () => {
    const umbrella = () => path.join(root, "src", "acme");

    function linkUmbrella(companion: string): void {
      const config = path.join(umbrella(), ".mate", "config");
      fs.mkdirSync(config, { recursive: true });
      fs.mkdirSync(path.join(umbrella(), "api"), { recursive: true });
      fs.writeFileSync(
        path.join(config, "registry.yaml"),
        `companions:\n  - path: ${companion}\n    repositoryId: acme\n`,
      );
    }

    test("run in the umbrella folder, outside Git, uses its link", async () => {
      const companion = companionAt("acme-companion");
      linkUmbrella(companion);
      const seen: string[] = [];
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({
          cwd: umbrella(),
          checkoutRoots: async () => null,
          collectInventory: async () => inventory(),
          create: async (used) => (seen.push(used), created),
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([companion]);
    });

    test("run in the umbrella folder without a repo-local link pairs through the registry", async () => {
      const companion = companionAt("acme-companion");
      fs.mkdirSync(umbrella(), { recursive: true });
      const seen: string[] = [];
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({
          cwd: umbrella(),
          checkoutRoots: async () => null,
          collectInventory: async () => ({
            schemaVersion: 1,
            companions: [],
            pairings: [
              {
                companionPath: companion,
                repository: { id: "acme", path: umbrella() },
                health: "ready",
                ambiguous: false,
              },
            ],
          }),
          create: async (used) => (seen.push(used), created),
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([companion]);
    });

    test("run in a child without its own link walks up to the umbrella's", async () => {
      const companion = companionAt("acme-companion");
      linkUmbrella(companion);
      const seen: string[] = [];
      const child = path.join(umbrella(), "api");
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({
          cwd: child,
          checkoutRoots: async () => [child],
          collectInventory: async () => inventory(),
          create: async (used) => (seen.push(used), created),
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([companion]);
    });

    test("a folder outside Git without any link asks for --companion", async () => {
      const plain = path.join(root, "src", "plain");
      fs.mkdirSync(plain, { recursive: true });
      await runWorkingWorktreeCommand(
        ["acme-login"],
        deps({ cwd: plain, checkoutRoots: async () => null }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain(
        `${plain} is neither inside a Git working tree nor linked to a companion; pass --companion`,
      );
    });
  });

  test("--companion overrides the pairings", async () => {
    const explicit = companionAt("acme-explicit");
    const seen: string[] = [];
    await runWorkingWorktreeCommand(
      ["acme-login", "--companion", explicit, "--no-install"],
      deps({
        collectInventory: async () => inventory(companionAt("acme-one"), companionAt("acme-two")),
        create: async (companion, _id, options) => {
          seen.push(companion, String(options.install));
          return created;
        },
      }),
    );
    expect(process.exitCode).toBe(0);
    expect(seen).toEqual([explicit, "false"]);
  });

  test("--json prints one object with each repository's outcome", async () => {
    let stream: boolean | undefined;
    await runWorkingWorktreeCommand(
      ["acme-login", "--json"],
      deps({
        create: async (_companion, _id, options) => {
          stream = options.streamInstall;
          return created;
        },
      }),
    );
    expect(stream).toBe(false);
    const parsed = JSON.parse(out.join(""));
    expect(parsed).toEqual(created);
    expect(parsed.repositories[0]).toMatchObject({
      repository: "acme/web",
      branch: "workset/acme-login",
      action: "created",
      install: { command: "bun install", outcome: "ok" },
      missingEnv: [".env"],
    });
  });

  test("--change resolves through the change entry point with the same JSON", async () => {
    const seen: string[] = [];
    await runWorkingWorktreeCommand(
      ["--change", "acme-form", "--json"],
      deps({
        create: async () => {
          throw new Error("positional path used");
        },
        createForChange: async (_companion, change, options) => {
          seen.push(change, String(options.install), String(options.streamInstall));
          return created;
        },
      }),
    );
    expect(process.exitCode).toBe(0);
    expect(seen).toEqual(["acme-form", "true", "false"]);
    expect(JSON.parse(out.join(""))).toEqual(created);
  });

  test("failed checks exit non-zero and go to stderr, also with --json", async () => {
    await runWorkingWorktreeCommand(
      ["acme-login", "--json"],
      deps({
        create: async () => ({
          ...created,
          ok: false,
          repositories: [],
          diagnostics: ["acme/api: not linked"],
        }),
      }),
    );
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.join("")).diagnostics).toEqual(["acme/api: not linked"]);
    expect(err).toContain("mate: working worktree: acme/api: not linked");
  });

  test("text output names path, branch, install, and missing env files", async () => {
    await runWorkingWorktreeCommand(["acme-login"], deps());
    const text = out.join("");
    expect(text).toContain("acme/web: created /src/web.worktrees/acme-login on workset/acme-login");
    expect(text).toContain("install bun install ok");
    expect(text).toContain("(not copied): .env");
    expect(text).toContain("acme/web: wrapped for claude");
    expect(text).not.toContain("copied from");
  });

  test("text output names include files, copied and failed paths, and exits non-zero", async () => {
    await runWorkingWorktreeCommand(["acme-login"], deps({ create: async () => included }));
    const text = out.join("");
    expect(text).toContain(
      "acme/web: copied from .worktreeinclude, .worktreeinclude.local: .env\n",
    );
    expect(text).toContain("acme/web: copying .npmrc failed (EACCES)\n");
    expect(text.indexOf("copied from")).toBeLessThan(text.indexOf("acme/web: install"));
    expect(text).not.toContain("(not copied)");
    expect(process.exitCode).toBe(1);
  });

  test("--json carries the include result, empty without include files", async () => {
    await runWorkingWorktreeCommand(["acme-login", "--json"], deps());
    expect(JSON.parse(out.join("")).repositories[0].include).toEqual({
      sources: [],
      copied: [],
      failed: [],
    });
    out.length = 0;
    await runWorkingWorktreeCommand(
      ["acme-login", "--json"],
      deps({ create: async () => included }),
    );
    expect(JSON.parse(out.join("")).repositories[0].include).toEqual(
      included.repositories[0]!.include,
    );
  });

  test("prune passes only Done Worksets, with their changes, and exits 0 when it keeps one", async () => {
    const record = (id: string) => ({ id, changes: [id] }) as unknown as WorksetRecord;
    const passed: { id: string; changes: readonly string[] }[] = [];
    await runWorkingWorktreeCommand(
      ["prune", "--json"],
      deps({
        worksetStages: async () => ({
          worksets: [
            {
              record: record("acme-login"),
              derived: { stage: "done", label: "Done", turn: "none", problems: [] },
            },
            {
              record: record("acme-signup"),
              derived: {
                stage: "merge-wait",
                label: "Waiting for merge",
                turn: "human",
                problems: [],
              },
            },
          ],
          problems: [],
        }),
        prune: async (_companion, done) => {
          passed.push(...done);
          return {
            removed: [],
            kept: [
              {
                workset: "acme-login",
                repository: "acme/web",
                path: "/w",
                reason: "commits on no remote",
              },
            ],
            warnings: [],
          };
        },
      }),
    );
    expect(passed).toEqual([{ id: "acme-login", changes: ["acme-login"] }]);
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(out.join("")).kept[0].reason).toBe("commits on no remote");
  });

  describe("--enter", () => {
    const changed = (): WorktreeResult => ({
      ...created,
      workset: "acme-fix",
      repositories: [
        {
          ...created.repositories[0]!,
          path: "/src/web.worktrees/acme-fix",
          branch: "workset/acme-fix",
        },
      ],
      diagnostics: [],
      warnings: [],
    });
    const recorded = {
      repository: "acme/web",
      branch: "workset/acme-fix",
      path: "/src/web.worktrees/acme-fix",
    };

    async function enter(
      env: Record<string, string | undefined>,
      overrides: Partial<WorkingWorktreeDeps> = {},
    ): Promise<{ calls: string[] }> {
      const calls: string[] = [];
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--enter", "--json"],
        deps({
          env,
          createForChange: async () => changed(),
          recordBranch: async (_companion, change, result) => {
            calls.push(`${change} ${result.repositories[0]!.branch}`);
            return recorded;
          },
          ...overrides,
        }),
      );
      return { calls };
    }

    test("Claude: records the branch and names EnterWorktree", async () => {
      const { calls } = await enter({ CLAUDECODE: "1" });
      expect(process.exitCode).toBe(0);
      expect(calls).toEqual(["acme-fix workset/acme-fix"]);
      expect(JSON.parse(out.join("")).enter).toEqual({
        runtime: "claude",
        action: "tool",
        tool: "EnterWorktree",
        path: "/src/web.worktrees/acme-fix",
      });
    });

    test("Claude with RTK selected: the enter note names the RTK_DISABLED=1 git form", async () => {
      await enter({ CLAUDECODE: "1" }, { rtkSelected: () => true });
      const instruction = JSON.parse(out.join("")).enter;
      expect(instruction).toMatchObject({ action: "tool", tool: "EnterWorktree" });
      expect(instruction.reason).toContain("RTK_DISABLED=1 git");
    });

    test("RTK selected: OpenCode and other runtimes get no git note", async () => {
      await enter({ OPENCODE_SESSION_ID: "ses_acme" }, { rtkSelected: () => true });
      await enter({}, { rtkSelected: () => true });
      expect(out.join("")).not.toContain("RTK_DISABLED");
    });

    test("records the change and the worktree on the agent session", async () => {
      const attributed: unknown[] = [];
      await enter(
        { CLAUDE_CODE_SESSION_ID: "0b7c-acme" },
        {
          attribute: async (attribution, env) => {
            attributed.push([attribution, env?.CLAUDE_CODE_SESSION_ID]);
            return null;
          },
        },
      );
      expect(attributed).toEqual([
        [
          {
            change: "acme-fix",
            move: { cwd: "/src/web.worktrees/acme-fix", branch: "workset/acme-fix" },
          },
          "0b7c-acme",
        ],
      ]);
    });

    test("OpenCode: names mate_enter_worktree", async () => {
      await enter({ OPENCODE_SESSION_ID: "ses_acme" });
      expect(JSON.parse(out.join("")).enter).toEqual({
        runtime: "opencode",
        action: "tool",
        tool: "mate_enter_worktree",
        path: "/src/web.worktrees/acme-fix",
      });
    });

    test("Claude started by hand in a pi shell: names EnterWorktree", async () => {
      await enter({
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "acme-claude",
        PI_CODING_AGENT: "1",
        MATE_AGENT_RUNTIME: "pi",
      });
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "claude",
        tool: "EnterWorktree",
      });
    });

    test("pi started from an OpenCode shell keeps OPENCODE=1 and hands off", async () => {
      await enter({ PI_CODING_AGENT: "1", OPENCODE: "1", MATE_AGENT_RUNTIME: "pi" });
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "unknown",
        action: "handoff",
      });
    });

    test("Claude started from an OpenCode shell: an inherited MATE_AGENT_RUNTIME does not win", async () => {
      await enter({ CLAUDECODE: "1", MATE_AGENT_RUNTIME: "opencode" });
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "claude",
        tool: "EnterWorktree",
      });
    });

    test("Claude started from an OpenCode-started Studio: still names EnterWorktree", async () => {
      await enter({
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "acme-claude",
        OPENCODE: "1",
        OPENCODE_SESSION_ID: "ses_acme",
      });
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "claude",
        tool: "EnterWorktree",
      });
    });

    test("OpenCode started from a pi shell: names mate_enter_worktree", async () => {
      await enter({
        OPENCODE: "1",
        OPENCODE_SESSION_ID: "ses_acme",
        PI_CODING_AGENT: "1",
        MATE_AGENT_RUNTIME: "pi",
      });
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "opencode",
        tool: "mate_enter_worktree",
      });
    });

    test("another runtime: records the branch and hands off with a reason", async () => {
      const { calls } = await enter({});
      expect(calls).toHaveLength(1);
      expect(JSON.parse(out.join("")).enter).toMatchObject({
        runtime: "unknown",
        action: "handoff",
        path: "/src/web.worktrees/acme-fix",
        reason: "this Agent Runtime cannot move a running session",
      });
    });

    test("the current repository got no worktree: hand off with a reason", async () => {
      await enter(
        { CLAUDECODE: "1" },
        { recordBranch: async () => ({ skipped: "acme/api got no worktree for acme-fix" }) },
      );
      expect(process.exitCode).toBe(0);
      const { enter: instruction } = JSON.parse(out.join(""));
      expect(instruction).toMatchObject({
        action: "handoff",
        reason: "acme/api got no worktree for acme-fix",
      });
      expect(instruction.path).toBeUndefined();
    });

    test("an Umbrella Repository hands off to the mirrored worktree, even in Claude Code", async () => {
      const mirror = "/src/acme.worktrees/acme-fix";
      const reason = `${mirror} is a mirrored umbrella worktree, not a Git worktree`;
      const calls: unknown[] = [];
      await enter(
        { CLAUDECODE: "1" },
        {
          recordBranch: async () => ({
            handoff: reason,
            path: mirror,
            branch: "workset/acme-fix",
            repositories: ["acme/api", "acme/web"],
          }),
          attribute: async (attribution) => (calls.push(attribution), null),
        },
      );
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(out.join("")).enter).toEqual({
        runtime: "claude",
        action: "handoff",
        path: mirror,
        reason,
      });
      expect(calls).toEqual([{ change: "acme-fix" }]);
    });

    test("an Umbrella Repository moves an OpenCode session into the mirrored worktree", async () => {
      const mirror = "/src/acme.worktrees/acme-fix";
      const calls: unknown[] = [];
      await enter(
        { OPENCODE_SESSION_ID: "ses_acme" },
        {
          recordBranch: async () => ({
            handoff: `${mirror} is a mirrored umbrella worktree, not a Git worktree`,
            path: mirror,
            branch: "workset/acme-fix",
            repositories: ["acme/api", "acme/web"],
          }),
          attribute: async (attribution) => (calls.push(attribution), null),
        },
      );
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(out.join("")).enter).toEqual({
        runtime: "opencode",
        action: "tool",
        tool: "mate_enter_worktree",
        path: mirror,
      });
      expect(calls).toEqual([
        { change: "acme-fix", move: { cwd: mirror, branch: "workset/acme-fix" } },
      ]);
    });

    test("an Umbrella Repository hands off from an unknown runtime", async () => {
      const mirror = "/src/acme.worktrees/acme-fix";
      const reason = `${mirror} is a mirrored umbrella worktree, not a Git worktree`;
      await enter(
        {},
        {
          recordBranch: async () => ({
            handoff: reason,
            path: mirror,
            branch: "workset/acme-fix",
            repositories: ["acme/api"],
          }),
        },
      );
      expect(JSON.parse(out.join("")).enter).toEqual({
        runtime: "unknown",
        action: "handoff",
        path: mirror,
        reason,
      });
    });

    test("an umbrella child's failed record still hands off to the mirror and warns", async () => {
      const mirror = "/src/acme.worktrees/acme-fix";
      const reason = `${mirror} is a mirrored umbrella worktree, not a Git worktree`;
      await enter(
        { CLAUDECODE: "1" },
        {
          recordBranch: async () => ({
            handoff: reason,
            path: mirror,
            repositories: ["acme/api"],
            failed: ["acme/web: acme refused"],
          }),
        },
      );
      expect(process.exitCode).toBe(0);
      const parsed = JSON.parse(out.join(""));
      expect(parsed.enter).toEqual({ runtime: "claude", action: "handoff", path: mirror, reason });
      expect(parsed.warnings).toEqual(["acme/web: acme refused"]);
    });

    test("text output without a worktree to enter names no path", async () => {
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--enter"],
        deps({
          env: { CLAUDECODE: "1" },
          createForChange: async () => changed(),
          recordBranch: async () => ({ skipped: "acme/api got no worktree for acme-fix" }),
        }),
      );
      expect(out.join("")).toContain(
        "mate: enter: not entering (acme/api got no worktree for acme-fix)\n",
      );
    });

    test("records against the command's cwd", async () => {
      let seen = "";
      await enter(
        { CLAUDECODE: "1" },
        {
          cwd: "/src/web",
          recordBranch: async (_companion, _change, _result, cwd) => ((seen = cwd), recorded),
        },
      );
      expect(seen).toBe("/src/web");
    });

    test("a failed creation records nothing and has no enter", async () => {
      const { calls } = await enter(
        { CLAUDECODE: "1" },
        {
          createForChange: async () => ({
            ...changed(),
            ok: false,
            repositories: [],
            diagnostics: ["acme/web: workset/acme-fix is already checked out at /src/web"],
          }),
        },
      );
      expect(process.exitCode).toBe(1);
      expect(calls).toEqual([]);
      expect(JSON.parse(out.join("")).enter).toBeUndefined();
    });

    test("a failed recording keeps the worktree, warns and hands off", async () => {
      await enter(
        { CLAUDECODE: "1" },
        {
          recordBranch: async () => ({ failed: ["mate: workset/acme-fix is a protected branch"] }),
        },
      );
      expect(process.exitCode).toBe(0);
      const parsed = JSON.parse(out.join(""));
      expect(parsed.ok).toBe(true);
      expect(parsed.warnings).toEqual(["mate: workset/acme-fix is a protected branch"]);
      expect(parsed.repositories[0].path).toBe("/src/web.worktrees/acme-fix");
      expect(parsed.enter).toMatchObject({
        action: "handoff",
        reason:
          "recording the delivery branch failed: mate: workset/acme-fix is a protected branch",
      });
      expect(parsed.enter.path).toBeUndefined();
      expect(err.join("\n")).toContain("protected branch");
    });

    test("without --enter nothing is recorded", async () => {
      let called = false;
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--json"],
        deps({
          env: { CLAUDECODE: "1" },
          createForChange: async () => changed(),
          recordBranch: async () => ((called = true), recorded),
        }),
      );
      expect(called).toBe(false);
      expect(JSON.parse(out.join("")).enter).toBeUndefined();
    });

    test("text output prints one line for enter", async () => {
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--enter"],
        deps({
          env: { CLAUDECODE: "1" },
          createForChange: async () => changed(),
          recordBranch: async () => recorded,
        }),
      );
      expect(out.join("")).toContain(
        "mate: enter: call EnterWorktree with /src/web.worktrees/acme-fix\n",
      );
      expect(out.join("")).not.toContain("RTK_DISABLED");
    });

    test("text output with RTK selected appends the git form to the enter line", async () => {
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--enter"],
        deps({
          env: { CLAUDECODE: "1" },
          createForChange: async () => changed(),
          recordBranch: async () => recorded,
          rtkSelected: () => true,
        }),
      );
      expect(out.join("")).toContain(
        "mate: enter: call EnterWorktree with /src/web.worktrees/acme-fix; then run git as RTK_DISABLED=1 git ...",
      );
    });
  });

  describe("--ticket", () => {
    test("passes the normalised key to the worktree", async () => {
      const seen: Array<string | undefined> = [];
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--ticket", "abc-123", "--json"],
        deps({
          ticketFormat: async () => "jira",
          createForChange: async (_companion, _change, options) => {
            seen.push(options.ticket);
            return created;
          },
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual(["ABC-123"]);
    });

    test("a lower-case underscore key reaches the worktree upper-cased", async () => {
      const seen: Array<string | undefined> = [];
      await runWorkingWorktreeCommand(
        ["--change", "acme-login", "--ticket", "acme_x-123", "--json"],
        deps({
          ticketFormat: async () => "jira",
          createForChange: async (_companion, _change, options) => {
            seen.push(options.ticket);
            return created;
          },
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual(["ACME_X-123"]);
    });

    test("is refused while tickets are off and creates nothing", async () => {
      let called = false;
      await runWorkingWorktreeCommand(
        ["acme-login", "--ticket", "ABC-123"],
        deps({
          ticketFormat: async () => "none",
          create: async () => ((called = true), created),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("branch.ticket: jira");
      expect(called).toBe(false);
    });

    test("an invalid key names the format and creates nothing", async () => {
      let called = false;
      await runWorkingWorktreeCommand(
        ["acme-login", "--ticket", "abc123"],
        deps({
          ticketFormat: async () => "jira",
          create: async () => ((called = true), created),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("Jira key such as ABC-123");
      expect(called).toBe(false);
    });

    test("is refused with prune", async () => {
      await runWorkingWorktreeCommand(["prune", "--ticket", "ABC-123"], deps());
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("Usage: mate working worktree");
    });
  });

  describe("--kind", () => {
    test("passes a listed kind to the worktree, lower-cased", async () => {
      const seen: Array<string | undefined> = [];
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", "--kind", "BugFix", "--json"],
        deps({
          branchKinds: async () => ({ kinds: ["feature", "bugfix"], fallbackDiagnostic: null }),
          createForChange: async (_companion, _change, options) => {
            seen.push(options.kind);
            return created;
          },
        }),
      );
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual(["bugfix"]);
    });

    test("an unlisted kind names the kinds and creates nothing", async () => {
      let called = false;
      await runWorkingWorktreeCommand(
        ["acme-login", "--kind", "chore"],
        deps({
          branchKinds: async () => ({ kinds: ["feature", "bugfix"], fallbackDiagnostic: null }),
          create: async () => ((called = true), created),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain(
        "unknown kind chore; the branch template's kinds are feature, bugfix.",
      );
      expect(called).toBe(false);
    });

    test.each([
      [["--kind", "chore"], "unknown kind chore"],
      [["--ticket", "abc123"], "--ticket expects a Jira key"],
      [["--ticket", "ABC-123"], "branch.ticket: jira"],
    ])("--json reports refused %j as a failed result", async (flags, message) => {
      await runWorkingWorktreeCommand(
        ["--change", "acme-fix", ...flags, "--json"],
        deps({
          branchKinds: async () => ({ kinds: ["feature", "bugfix"], fallbackDiagnostic: null }),
          ticketFormat: async () => "none",
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(out.join(""))).toMatchObject({
        workset: "acme-fix",
        ok: false,
        repositories: [],
        diagnostics: [expect.stringContaining(message)],
      });
    });

    test("is refused without {kind} in the template", async () => {
      let called = false;
      await runWorkingWorktreeCommand(
        ["acme-login", "--kind", "bugfix"],
        deps({
          branchKinds: async () => ({ kinds: [], fallbackDiagnostic: null }),
          create: async () => ((called = true), created),
        }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("the branch template has no {kind}");
      expect(called).toBe(false);
    });

    test("names an invalid template's diagnostic when it leaves no kinds", async () => {
      const diagnostic =
        ".mate/config/workflow.yaml is invalid, so its branch naming is not used; workset/{ticket}-{workset} applies.";
      await runWorkingWorktreeCommand(
        ["acme-login", "--kind", "bugfix"],
        deps({ branchKinds: async () => ({ kinds: [], fallbackDiagnostic: diagnostic }) }),
      );
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain(`--kind bugfix names no branch: ${diagnostic}`);
      expect(err.join("\n")).not.toContain("set branch.template");
    });

    test("is refused with prune", async () => {
      await runWorkingWorktreeCommand(["prune", "--kind", "bugfix"], deps());
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("Usage: mate working worktree");
    });
  });
});
