import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { git, initRepo } from "../../../test/git-checkouts";
import { RESEARCH_FRAMEWORK, RESEARCH_PATH, RESEARCH_TYPES } from "../../../test/research-type";
import type { DeliveryRecord } from "../delivery/record";
import { ARTIFACT_REFUSAL_HEADLINE } from "../../runtime/artifact-refusal";
import { MATE_ENV } from "../../runtime/env-names";
import { readProjectionFile } from "../../runtime/projection";
import { refreshRuntimeDirectory } from "../runtime-directory-refresh";
import { runtimeDocumentDeps } from "../orchestrator/projection-runtime-documents";
import { findRepoLocalLinkTo, writeRepoLocalRegistryEntry } from "../orchestrator/repository-link";
import { umbrellaChildrenOf } from "../orchestrator/umbrella-checkouts";
import { runWrapPass } from "../orchestrator/wrap-pass";
import {
  claudeProjectKeys,
  EMPTY_MANIFEST,
  type WrapRuntime,
} from "../../runtime/runtime-document-manifest";
import { wrapStateOf } from "../../runtime/wrap-state";
import type { WorkingRepoCleanupResult } from "../../tools/setup/working-repo-cleanup";
import { writeWorkflowBranch } from "../../../test/workflow-branch";
import { readWorksets } from "./record";
import { deleteTrash } from "./trash";
import {
  createChangeWorktrees,
  createWorksetWorktrees,
  type GitRunner,
  type GitRunOptions,
  type InstallRunner,
  pruneWorksetWorktrees,
  type WorktreeDeps,
} from "./worktree";

const NOTHING_UNWRAPPED: WorkingRepoCleanupResult = {
  changed: false,
  removed: [],
  updated: [],
  retained: [],
  kept: [],
  warnings: [],
};

let root: string;
let companion: string;

beforeEach(() => {
  // Real path: macOS hands out /var/... for /private/var/...
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mate-worktree-")));
  companion = path.join(root, "acme-companion");
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
  fs.writeFileSync(path.join(companion, ".mate", "config", "framework.yaml"), "type: companion\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function checkout(
  name: string,
  files: Record<string, string> = {},
  main = path.join(root, "src", name),
): string {
  fs.mkdirSync(path.join(root, "sources"), { recursive: true });
  const source = initRepo(path.join(root, "sources", name));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), content);
  }
  if (Object.keys(files).length > 0) {
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "files");
  }
  const bare = path.join(root, "origins", `${name}.git`);
  git(root, "clone", "-q", "--bare", source, bare);
  fs.mkdirSync(path.dirname(main), { recursive: true });
  git(root, "clone", "-q", bare, main);
  const url = `https://git.acme.test/acme/${name}.git`;
  git(main, "remote", "set-url", "origin", url);
  git(main, "config", `url.${bare}.insteadOf`, url);
  return main;
}

function link(...checkouts: string[]): void {
  const repos = checkouts.map((repo) => `  - id: ${path.basename(repo)}\n    path: ${repo}\n`);
  fs.writeFileSync(
    path.join(companion, ".mate", "config", "registry.yaml"),
    `repos:\n${repos.join("")}`,
  );
}

function workset(id: string, ...repositories: string[]): void {
  listing(id, repositories, []);
}

function listing(id: string, repositories: string[], changes: string[]): void {
  fs.mkdirSync(path.join(companion, ".mate/scratchpad"), { recursive: true });
  fs.writeFileSync(
    path.join(companion, ".mate/scratchpad", `${id}.yaml`),
    `id: ${id}\ntitle: ${id}\nrepositories: [${repositories.join(", ")}]\nchanges: [${changes.join(", ")}]\n`,
  );
}

function change(name: string, ...repositories: string[]): void {
  const dir = path.join(companion, "openspec", "changes", name);
  fs.mkdirSync(dir, { recursive: true });
  const scopes = repositories.map((repository) => `  - repository: ${repository}\n    area: .\n`);
  fs.writeFileSync(
    path.join(dir, "proposal.md"),
    `---\nchange: ${name}\nscopes:\n${scopes.join("")}---\n\n## Why\n`,
  );
}

function record(name: string, body: string): void {
  fs.writeFileSync(
    path.join(companion, "openspec", "changes", name, "delivery.yaml"),
    `version: 1\nchange: ${name}\n${body}`,
  );
}

const HOTFIX_TYPE = `  acme-hotfix:
    change: hotfix/{name}/
    archive: hotfix-history/{id}/
    published: [hotfix/index.md]
    publish:
      apply: { run: "acme-hotfix merge {change}" }
`;

const HOTFIX_PATH = `version: 1
stages:
  - id: submit
    artifact: acme-hotfix
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

function declareTypes(): void {
  const config = path.join(companion, ".mate", "config");
  fs.writeFileSync(path.join(config, "framework.yaml"), RESEARCH_FRAMEWORK);
  fs.writeFileSync(path.join(config, "workflow.yaml"), RESEARCH_TYPES + HOTFIX_TYPE);
  fs.mkdirSync(path.join(config, "workflows"), { recursive: true });
  fs.writeFileSync(path.join(config, "workflows", "research.yaml"), RESEARCH_PATH);
  fs.writeFileSync(path.join(config, "workflows", "hotfix.yaml"), HOTFIX_PATH);
}

function typedChange(folder: string, name: string, delivery = "deliveries: []\n"): void {
  const dir = path.join(companion, folder, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "note.md"), `${name}\n`);
  fs.writeFileSync(path.join(dir, "delivery.yaml"), `version: 1\nchange: ${name}\n${delivery}`);
}

function branches(repo: string): string {
  return git(repo, "branch", "--list", "--format=%(refname:short) %(upstream:short)");
}

function installs(ok = true): { calls: [string, string[]][]; install: InstallRunner } {
  const calls: [string, string[]][] = [];
  return {
    calls,
    install: async (cwd, command) => {
      calls.push([cwd, command]);
      return ok;
    },
  };
}

const options = { install: true, streamInstall: false };

const realGit: GitRunner = async (cwd, args) => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
};

describe("createWorksetWorktrees", () => {
  test("one repository: a new branch from origin/HEAD, linked, with the companion registry unchanged", async () => {
    const web = checkout("web");
    link(web);
    workset("acme-login", "acme/web");
    const registry = fs.readFileSync(path.join(companion, ".mate", "config", "registry.yaml"));
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    expect(result.ok).toBe(true);
    expect(result.repositories).toMatchObject([
      { repository: "acme/web", path: target, branch: "workset/acme-login", action: "created" },
    ]);
    expect(git(target, "symbolic-ref", "--short", "HEAD").trim()).toBe("workset/acme-login");
    expect(branches(web)).toContain("workset/acme-login \n");
    expect(fs.existsSync(path.join(target, ".mate"))).toBe(true);
    expect(fs.readFileSync(path.join(companion, ".mate", "config", "registry.yaml"))).toEqual(
      registry,
    );
  });

  test("a clone without origin/HEAD starts the new branch from origin/<default>", async () => {
    const web = checkout("web");
    git(web, "remote", "set-head", "origin", "--delete");
    // Git 2.48+ would otherwise recreate it on the plan-phase fetch.
    git(web, "config", "remote.origin.followRemoteHEAD", "never");
    link(web);
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    expect(result.ok).toBe(true);
    expect(git(target, "rev-parse", "HEAD")).toBe(git(web, "rev-parse", "origin/main"));
  });

  test("the plan-phase fetch never prompts and is bounded", async () => {
    const web = checkout("web");
    link(web);
    workset("acme-login", "acme/web");
    const fetches: (GitRunOptions | undefined)[] = [];
    const recording: GitRunner = async (cwd, args, runOptions) => {
      if (args[0] === "fetch") fetches.push(runOptions);
      return realGit(cwd, args);
    };
    await createWorksetWorktrees(companion, "acme-login", options, { git: recording });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]?.timeoutMs).toBeGreaterThan(0);
  });

  test("several repositories each get a worktree next to their main checkout", async () => {
    const web = checkout("web");
    const api = checkout("api");
    link(web, api);
    workset("acme-login", "acme/web", "acme/api");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(true);
    for (const name of ["web", "api"]) {
      expect(fs.existsSync(path.join(root, "src", `${name}.worktrees`, "acme-login", ".git"))).toBe(
        true,
      );
    }
  });

  test("a repository not linked here creates nothing for any repository", async () => {
    const web = checkout("web");
    link(web);
    workset("acme-login", "acme/web", "acme/api");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("acme/api: not linked");
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  test("names a linked repository without an origin remote", async () => {
    const web = checkout("web");
    link(web);
    Bun.spawnSync(["git", "remote", "remove", "origin"], { cwd: web });
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("acme/web: not linked to");
    expect(result.diagnostics.join("\n")).toContain(
      `${web} has no origin remote and may be acme/web`,
    );
  });

  test("an unknown Workset names the id and every invalid record", async () => {
    link(checkout("web"));
    fs.mkdirSync(path.join(companion, ".mate/scratchpad"), { recursive: true });
    fs.writeFileSync(path.join(companion, ".mate/scratchpad", "broken.yaml"), "id: other\n");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]).toBe("no valid Workset acme-login");
    expect(result.diagnostics[1]).toContain('mate artifact take "<change>"');
    expect(result.diagnostics[1]).toContain("--change <change>");
    expect(result.diagnostics[2]).toStartWith(".mate/scratchpad/broken.yaml");
  });

  test("only a remote branch: the new local branch tracks it", async () => {
    const web = checkout("web");
    git(web, "push", "-q", "origin", "HEAD:refs/heads/workset/acme-login");
    link(web);
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(true);
    expect(branches(web)).toContain("workset/acme-login origin/workset/acme-login");
  });

  test("a branch checked out in the main checkout names that path", async () => {
    const web = checkout("web");
    git(web, "switch", "-q", "-c", "workset/acme-login");
    link(web);
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      `acme/web: workset/acme-login is already checked out at ${web}`,
    ]);
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  describe("--take-branch", () => {
    const take = { ...options, takeBranch: true };
    const target = () => path.join(root, "src", "web.worktrees", "acme-login");
    const head = (repo: string) =>
      spawnSync("git", ["symbolic-ref", "-q", "--short", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).stdout.trim();

    function onBranch(): string {
      const web = checkout("web", { "src/acme.ts": "export {};\n" });
      git(web, "switch", "-q", "-c", "workset/acme-login");
      link(web);
      workset("acme-login", "acme/web");
      return web;
    }

    test("a clean main checkout is detached and its branch moves to the worktree", async () => {
      const web = onBranch();
      fs.writeFileSync(path.join(web, "notes.txt"), "untracked\n");
      const commit = git(web, "rev-parse", "HEAD");
      const result = await createWorksetWorktrees(companion, "acme-login", take);
      expect(result.ok).toBe(true);
      expect(head(web)).toBe("");
      expect(git(web, "rev-parse", "HEAD")).toBe(commit);
      expect(fs.existsSync(path.join(web, "notes.txt"))).toBe(true);
      expect(head(target())).toBe("workset/acme-login");
      expect(result.repositories[0]).toMatchObject({ action: "created", path: target() });
      expect(result.warnings).toContain(
        `acme/web: ${web} is now on a detached HEAD; workset/acme-login moved to ${target()}`,
      );
    });

    test("tracked changes are named and nothing changes", async () => {
      const web = onBranch();
      fs.writeFileSync(path.join(web, "src", "acme.ts"), "export const acme = 1;\n");
      const result = await createWorksetWorktrees(companion, "acme-login", take);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toContain("(src/acme.ts)");
      expect(head(web)).toBe("workset/acme-login");
      expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
    });

    test("a failed worktree add switches the main checkout back", async () => {
      const web = onBranch();
      const failing: GitRunner = async (cwd, args) =>
        args[0] === "worktree" && args[1] === "add"
          ? { code: 1, stdout: "", stderr: "fatal: acme disk full" }
          : realGit(cwd, args);
      const result = await createWorksetWorktrees(companion, "acme-login", take, {
        git: failing,
      });
      expect(result.ok).toBe(false);
      expect(result.repositories[0]?.error).toContain("acme disk full");
      expect(head(web)).toBe("workset/acme-login");
    });

    test("a protected branch is never taken", async () => {
      const web = onBranch();
      fs.writeFileSync(
        path.join(companion, ".mate", "config", "framework.yaml"),
        'type: companion\ncapabilities:\n  - name: openspec\n    protectedBranches: ["workset/*"]\n',
      );
      const result = await createWorksetWorktrees(companion, "acme-login", take);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([
        `acme/web: --take-branch does not take the protected branch workset/acme-login out of ${web}`,
      ]);
      expect(head(web)).toBe("workset/acme-login");
    });

    test("a branch in another linked worktree is left there", async () => {
      const web = checkout("web");
      const other = path.join(root, "src", "web.worktrees", "acme-other");
      git(web, "worktree", "add", "-q", "-b", "workset/acme-login", other);
      link(web);
      workset("acme-login", "acme/web");
      const result = await createWorksetWorktrees(companion, "acme-login", take);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([
        `acme/web: workset/acme-login is already checked out at ${other}`,
      ]);
      expect(head(other)).toBe("workset/acme-login");
      expect(head(web)).toBe("main");
    });

    test.skipIf(process.platform === "win32")(
      "changed paths are named verbatim, spaces and renames included",
      async () => {
        const web = checkout("web", { "src/acme.ts": "export {};\n", "a b.md": "acme\n" });
        git(web, "switch", "-q", "-c", "workset/acme-login");
        link(web);
        workset("acme-login", "acme/web");
        fs.writeFileSync(path.join(web, "a b.md"), "changed\n");
        git(web, "mv", "src/acme.ts", "src/acme -> b.ts");
        const result = await createWorksetWorktrees(companion, "acme-login", take);
        expect(result.ok).toBe(false);
        expect(result.diagnostics[0]).toContain("(a b.md, src/acme -> b.ts)");
      },
    );

    test("a rename only the worktree shows names its path once", async () => {
      const web = onBranch();
      fs.renameSync(path.join(web, "src", "acme.ts"), path.join(web, "src", "acme-b.ts"));
      git(web, "add", "-N", "src/acme-b.ts");
      const result = await createWorksetWorktrees(companion, "acme-login", take);
      expect(result.ok).toBe(false);
      expect(result.diagnostics[0]).toContain("(src/acme-b.ts)");
    });

    test("a failed rollback names the remove that left the worktree", async () => {
      const web = onBranch();
      const failing: GitRunner = async (cwd, args) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          return { code: 1, stdout: "", stderr: "fatal: acme locked" };
        }
        if (args[0] !== "worktree" || args[1] !== "add") return realGit(cwd, args);
        await realGit(cwd, args);
        return { code: 1, stdout: "", stderr: "fatal: acme checkout failed" };
      };
      const result = await createWorksetWorktrees(companion, "acme-login", take, {
        git: failing,
      });
      expect(result.repositories[0]?.error).toContain(
        `creating the worktree failed: fatal: acme checkout failed; removing ${target()} failed: fatal: acme locked; switching ${web} back to workset/acme-login failed:`,
      );
    });

    test("tracked changes made after planning stop the take before the detach", async () => {
      const web = onBranch();
      let statuses = 0;
      const editing: GitRunner = async (cwd, args) => {
        if (args[0] === "status" && ++statuses === 2) {
          fs.writeFileSync(path.join(web, "src", "acme.ts"), "export const acme = 1;\n");
        }
        return realGit(cwd, args);
      };
      const result = await createWorksetWorktrees(companion, "acme-login", take, { git: editing });
      expect(result.ok).toBe(false);
      expect(result.repositories[0]?.error).toContain("(src/acme.ts)");
      expect(head(web)).toBe("workset/acme-login");
    });

    test("a worktree registered by a failed add is removed before switching back", async () => {
      const web = onBranch();
      const failing: GitRunner = async (cwd, args) => {
        if (args[0] !== "worktree" || args[1] !== "add") return realGit(cwd, args);
        await realGit(cwd, args);
        return { code: 1, stdout: "", stderr: "fatal: acme checkout failed" };
      };
      const result = await createWorksetWorktrees(companion, "acme-login", take, {
        git: failing,
      });
      expect(result.repositories[0]?.error).toBe(
        "creating the worktree failed: fatal: acme checkout failed",
      );
      expect(head(web)).toBe("workset/acme-login");
      expect(fs.existsSync(target())).toBe(false);
    });

    test("an inherited branch in the main checkout is taken", async () => {
      const web = checkout("web");
      link(web);
      git(web, "switch", "-q", "-c", "workset/acme-api");
      change("acme-api", "acme/web");
      record("acme-api", "deliveries:\n  - repository: acme/web\n    branch: workset/acme-api\n");
      change("acme-worker", "acme/web");
      fs.writeFileSync(
        path.join(companion, "openspec", "changes", "acme-worker", "design.md"),
        "---\nchange: acme-worker\ndependsOn: [acme-api]\n---\n",
      );
      const result = await createChangeWorktrees(companion, "acme-worker", take);
      expect(result.ok).toBe(true);
      expect(head(web)).toBe("");
      const worker = path.join(root, "src", "web.worktrees", "acme-worker");
      expect(result.repositories).toMatchObject([
        { branch: "workset/acme-api", path: worker, action: "created" },
      ]);
      expect(head(worker)).toBe("workset/acme-api");
    });
  });

  test("a branch identity collision reports the diagnostics", async () => {
    link(checkout("web"));
    workset("acme-login", "acme/web");
    fs.mkdirSync(path.join(companion, "openspec", "changes", "acme-login"), { recursive: true });
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("collide");
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  test("a second run reuses the worktree and runs no install", async () => {
    link(checkout("web", { "bun.lock": "{}\n" }));
    workset("acme-login", "acme/web");
    const { calls, install } = installs();
    await createWorksetWorktrees(companion, "acme-login", options, { install });
    const second = await createWorksetWorktrees(companion, "acme-login", options, { install });
    expect(second.ok).toBe(true);
    expect(second.repositories[0]).toMatchObject({
      action: "reused",
      install: { command: "bun install", outcome: "skipped" },
    });
    expect(calls).toHaveLength(1);
  });

  test("a worktree whose checkout is gone is not reused and its folder is left alone", async () => {
    link(checkout("web"));
    workset("acme-login", "acme/web");
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    for (const entry of fs.readdirSync(target)) {
      if (entry !== ".mate") fs.rmSync(path.join(target, entry), { recursive: true, force: true });
    }
    fs.mkdirSync(path.join(target, ".mate"), { recursive: true });
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("stale worktree entry");
    expect(result.diagnostics.join("\n")).toContain("git worktree prune");
    expect(fs.readdirSync(target)).toEqual([".mate"]);
  });

  test("a stale entry whose folder is gone names the repair", async () => {
    link(checkout("web"));
    workset("acme-login", "acme/web");
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    fs.rmSync(target, { recursive: true, force: true });
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("stale worktree entry");
    expect(fs.existsSync(target)).toBe(false);
  });

  test("a foreign directory at the target path is left unchanged", async () => {
    link(checkout("web"));
    workset("acme-login", "acme/web");
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "notes.txt"), "keep\n");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain(target);
    expect(fs.readdirSync(target)).toEqual(["notes.txt"]);
  });

  test("a bun repository runs bun install in the worktree", async () => {
    link(checkout("web", { "bun.lock": "{}\n", "package-lock.json": "{}\n" }));
    workset("acme-login", "acme/web");
    const { calls, install } = installs();
    const result = await createWorksetWorktrees(companion, "acme-login", options, { install });
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    expect(calls).toEqual([[target, ["bun", "install"]]]);
    expect(result.repositories[0]!.install).toEqual({ command: "bun install", outcome: "ok" });
  });

  test("a failed install keeps the worktree and fails the run", async () => {
    link(checkout("web", { "yarn.lock": "\n" }));
    workset("acme-login", "acme/web");
    const { install } = installs(false);
    const result = await createWorksetWorktrees(companion, "acme-login", options, { install });
    expect(result.ok).toBe(false);
    expect(result.repositories[0]).toMatchObject({
      install: { command: "yarn install", outcome: "failed" },
      error: "yarn install failed",
    });
    expect(fs.existsSync(path.join(root, "src", "web.worktrees", "acme-login", ".git"))).toBe(true);
  });

  test("--no-install skips the install and says so", async () => {
    link(checkout("web", { "bun.lock": "{}\n" }));
    workset("acme-login", "acme/web");
    const { calls, install } = installs();
    const result = await createWorksetWorktrees(
      companion,
      "acme-login",
      { install: false, streamInstall: false },
      { install },
    );
    expect(calls).toEqual([]);
    expect(result.repositories[0]!.install).toEqual({
      command: "bun install",
      outcome: "skipped",
      reason: "--no-install",
    });
  });

  test("a failed fetch warns and continues from local refs", async () => {
    const web = checkout("web");
    git(web, "config", "--unset", `url.${path.join(root, "origins", "web.git")}.insteadOf`);
    link(web);
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(true);
    expect(result.warnings[0]).toStartWith("acme/web: fetching origin failed");
  });

  test("env files are reported by path only and never copied", async () => {
    const web = checkout("web", {
      ".gitignore": ".env*\nnode_modules/\n",
      "apps/acme/.keep": "",
    });
    fs.writeFileSync(path.join(web, ".env"), "ACME_TOKEN=fake-value\n");
    fs.writeFileSync(path.join(web, ".env.example"), "ACME_TOKEN=\n");
    fs.writeFileSync(path.join(web, "apps", "acme", ".env.local"), "ACME_TOKEN=fake-value\n");
    fs.mkdirSync(path.join(web, "node_modules", "acme"), { recursive: true });
    fs.writeFileSync(path.join(web, "node_modules", "acme", ".env"), "ACME_TOKEN=fake-value\n");
    link(web);
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    const target = path.join(root, "src", "web.worktrees", "acme-login");
    expect(result.repositories[0]!.missingEnv).toEqual([".env", "apps/acme/.env.local"]);
    expect(fs.existsSync(path.join(target, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(target, "apps", "acme", ".env.local"))).toBe(false);
    expect(JSON.stringify(result)).not.toContain("fake-value");
    expect(result.repositories[0]!.include).toEqual({ sources: [], copied: [], failed: [] });
  });

  describe("include files", () => {
    const target = () => path.join(root, "src", "web.worktrees", "acme-login");

    function included(patterns: string): string {
      const web = checkout("web", {
        ".gitignore": ".env*\n.npmrc\n",
        ".worktreeinclude": patterns,
        "bun.lock": "",
        "apps/acme/.keep": "",
      });
      fs.writeFileSync(path.join(web, ".env"), "ACME_TOKEN=fake-value\n");
      fs.writeFileSync(path.join(web, ".npmrc"), "//registry.acme.test/:_authToken=fake-value\n");
      fs.writeFileSync(path.join(web, "apps", "acme", ".env.local"), "ACME_TOKEN=fake-value\n");
      link(web);
      workset("acme-login", "acme/web");
      return web;
    }

    test("copies selected files before install; copied env files are not reported missing", async () => {
      included(".env\n.npmrc\n");
      let npmrcAtInstall = false;
      const result = await createWorksetWorktrees(companion, "acme-login", options, {
        install: async (cwd) => ((npmrcAtInstall = fs.existsSync(path.join(cwd, ".npmrc"))), true),
      });
      const entry = result.repositories[0]!;
      expect(result.ok).toBe(true);
      expect(npmrcAtInstall).toBe(true);
      expect(entry.include).toEqual({
        sources: [".worktreeinclude"],
        copied: [".env", ".npmrc"],
        failed: [],
      });
      expect(entry.missingEnv).toEqual(["apps/acme/.env.local"]);
      expect(fs.readFileSync(path.join(target(), ".env"), "utf8")).toBe("ACME_TOKEN=fake-value\n");
      expect(JSON.stringify(result)).not.toContain("fake-value");
    });

    test("a reused worktree gets only missing files and keeps its own", async () => {
      const web = included(".env\n");
      await createWorksetWorktrees(companion, "acme-login", options, {
        install: installs().install,
      });
      fs.writeFileSync(path.join(target(), ".env"), "ACME_TOKEN=worktree\n");
      fs.writeFileSync(path.join(web, ".worktreeinclude"), ".env\n.npmrc\n");
      const result = await createWorksetWorktrees(companion, "acme-login", options);
      expect(result.repositories[0]!.action).toBe("reused");
      expect(result.repositories[0]!.include.copied).toEqual([".npmrc"]);
      expect(fs.readFileSync(path.join(target(), ".env"), "utf8")).toBe("ACME_TOKEN=worktree\n");
    });

    test.skipIf(process.platform === "win32")(
      "a failed copy keeps the worktree and the other copies, still installs, and fails",
      async () => {
        const web = included(".env\n.npmrc\n");
        fs.chmodSync(path.join(web, ".env"), 0o000);
        const run = installs();
        const result = await createWorksetWorktrees(companion, "acme-login", options, {
          install: run.install,
        });
        const entry = result.repositories[0]!;
        expect(result.ok).toBe(false);
        expect(entry.error).toBe("copying .env failed");
        expect(entry.include.copied).toEqual([".npmrc"]);
        expect(entry.include.failed).toEqual([{ path: ".env", reason: "EACCES" }]);
        expect(run.calls).toHaveLength(1);
        expect(fs.existsSync(target())).toBe(true);
        expect(fs.existsSync(path.join(target(), ".env"))).toBe(false);
      },
    );

    test("a local include file Git does not ignore is skipped with a warning", async () => {
      const web = included(".npmrc\n");
      fs.appendFileSync(path.join(web, ".gitignore"), "!/.worktreeinclude.local\n");
      fs.writeFileSync(path.join(web, ".worktreeinclude.local"), ".env\n");
      const result = await createWorksetWorktrees(companion, "acme-login", options, {
        install: installs().install,
      });
      expect(result.repositories[0]!.include.copied).toEqual([".npmrc"]);
      expect(result.warnings).toContain(
        "acme/web: .worktreeinclude.local skipped: Git does not ignore it",
      );
    });

    test("an untracked local include file is used with no .gitignore entry", async () => {
      const web = included(".npmrc\n");
      fs.writeFileSync(path.join(web, ".worktreeinclude.local"), ".env\n");
      const result = await createWorksetWorktrees(companion, "acme-login", options, {
        install: installs().install,
      });
      expect(result.repositories[0]!.include).toEqual({
        sources: [".worktreeinclude", ".worktreeinclude.local"],
        copied: [".env", ".npmrc"],
        failed: [],
      });
      expect(result.warnings.join("\n")).not.toContain(".worktreeinclude.local");
    });
  });
});

describe("createChangeWorktrees", () => {
  describe("a companion registry entry naming a removed folder", () => {
    const stale = () => path.join(root, "src", "web.worktrees", "old");

    function linkStale(): void {
      fs.writeFileSync(
        path.join(companion, ".mate", "config", "registry.yaml"),
        `repos:\n  - id: web\n    path: ${stale()}\n`,
      );
    }

    test("uses the current checkout when its repo-local link names the companion", async () => {
      const web = checkout("web");
      linkStale();
      await writeRepoLocalRegistryEntry(web, companion, { id: "web", path: web }, "git");
      change("acme-fix", "acme/web");
      const result = await createChangeWorktrees(companion, "acme-fix", options, {
        cwd: () => web,
      });
      const target = path.join(root, "src", "web.worktrees", "acme-fix");
      expect(result.diagnostics).toEqual([]);
      expect(result.repositories).toMatchObject([{ repository: "acme/web", path: target }]);
      const local = fs.readFileSync(path.join(target, ".mate", "config", "registry.yaml"), "utf8");
      expect(local).toContain("id: web");
    });

    test("names the missing folder when the current checkout links another companion", async () => {
      const web = checkout("web");
      linkStale();
      const other = path.join(root, "acme-other");
      fs.mkdirSync(other);
      await writeRepoLocalRegistryEntry(web, other, { id: "web", path: web }, "git");
      change("acme-fix", "acme/web");
      const result = await createChangeWorktrees(companion, "acme-fix", options, {
        cwd: () => web,
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([
        `acme/web: not linked to ${companion} on this machine (registered path ${stale()} does not exist)`,
      ]);
      expect(fs.existsSync(path.join(root, "src", "web.worktrees", "acme-fix"))).toBe(false);
    });
  });

  describe("a change of a declared type", () => {
    beforeEach(declareTypes);

    test("without scopes gets a worktree in the Working Repository it runs in", async () => {
      const web = checkout("web");
      link(web);
      await writeRepoLocalRegistryEntry(web, companion, { id: "web", path: web }, "git");
      typedChange("hotfix", "acme-crash");
      const result = await createChangeWorktrees(companion, "acme-crash", options, {
        cwd: () => web,
      });
      expect(result.diagnostics).toEqual([]);
      expect(result.repositories).toMatchObject([
        {
          repository: "acme/web",
          path: path.join(root, "src", "web.worktrees", "acme-crash"),
          branch: "workset/acme-crash",
        },
      ]);
    });

    test("without scopes outside a Working Repository says where to run it", async () => {
      link(checkout("web"));
      typedChange("hotfix", "acme-crash");
      const result = await createChangeWorktrees(companion, "acme-crash", options, {
        cwd: () => companion,
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([
        "acme-hotfix change acme-crash names no repository in its scopes; run the command in the Working Repository it changes",
      ]);
      expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
    });

    test("that touches no Working Repository needs no worktree", async () => {
      const web = checkout("web");
      link(web);
      await writeRepoLocalRegistryEntry(web, companion, { id: "web", path: web }, "git");
      typedChange("research", "acme-auth-options");
      const result = await createChangeWorktrees(companion, "acme-auth-options", options, {
        cwd: () => web,
      });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual([
        "acme-auth-options is a research change, which touches no Working Repository, so it needs no worktree",
      ]);
      expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
    });
  });

  test("a change no record lists gets a worktree named after it and writes no record", async () => {
    link(checkout("web"));
    change("acme-fix", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-fix", options);
    expect(result.ok).toBe(true);
    expect(result.workset).toBe("acme-fix");
    expect(result.repositories).toMatchObject([
      {
        repository: "acme/web",
        path: path.join(root, "src", "web.worktrees", "acme-fix"),
        branch: "workset/acme-fix",
        action: "created",
      },
    ]);
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("a change listed in a record uses the record's id and every record repository", async () => {
    link(checkout("web"), checkout("api"));
    listing("acme-login", ["acme/web", "acme/api"], ["acme-form"]);
    change("acme-form", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-form", options);
    expect(result.ok).toBe(true);
    expect(result.workset).toBe("acme-login");
    expect(result.repositories.map((entry) => [entry.repository, entry.branch])).toEqual([
      ["acme/web", "workset/acme-login"],
      ["acme/api", "workset/acme-login"],
    ]);
  });

  test("a change in two records names both and creates nothing", async () => {
    link(checkout("web"));
    listing("acme-one", ["acme/web"], ["acme-a"]);
    listing("acme-two", ["acme/web"], ["acme-a"]);
    change("acme-a", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-a", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join("\n")).toContain("acme-one, acme-two");
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  test("an unknown change names it and creates nothing", async () => {
    link(checkout("web"));
    const result = await createChangeWorktrees(companion, "acme-missing", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(["no active change acme-missing"]);
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  test("a given ticket names the new branch", async () => {
    link(checkout("web"));
    change("acme-fix", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-fix", {
      ...options,
      ticket: "ABC-123",
    });
    expect(result.repositories).toMatchObject([{ branch: "workset/ABC-123-acme-fix" }]);
  });

  test("a given kind names the new branch", async () => {
    link(checkout("web"));
    change("acme-fix", "acme/web");
    fs.writeFileSync(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "type: companion\ncapabilities:\n  - name: openspec\n",
    );
    writeWorkflowBranch(companion, {
      template: "{kind}/{ticket}-{workset}",
      kinds: ["feature", "bugfix"],
    });
    const result = await createChangeWorktrees(companion, "acme-fix", {
      ...options,
      kind: "bugfix",
    });
    expect(result.repositories).toMatchObject([{ branch: "bugfix/acme-fix" }]);
  });

  describe("with kinds in the branch template", () => {
    beforeEach(() => {
      fs.writeFileSync(
        path.join(companion, ".mate", "config", "framework.yaml"),
        "type: companion\ncapabilities:\n  - name: openspec\n",
      );
      writeWorkflowBranch(companion, {
        template: "{kind}/{ticket}-{workset}",
        kinds: ["feature", "bugfix"],
      });
    });

    test("a recorded branch not created yet is used though its name holds another id", async () => {
      link(checkout("web"));
      change("acme-fix", "acme/web");
      record(
        "acme-fix",
        "deliveries:\n  - repository: acme/web\n    branch: bugfix/ABC-123-acme-retry\n",
      );
      const result = await createChangeWorktrees(companion, "acme-fix", options);
      expect(result.diagnostics).toEqual([]);
      expect(result.repositories).toMatchObject([
        { branch: "bugfix/ABC-123-acme-retry", action: "created" },
      ]);
    });

    test("a change's worktree is reused though its recorded branch holds another id", async () => {
      const web = checkout("web");
      link(web);
      change("acme-login", "acme/web");
      record(
        "acme-login",
        "deliveries:\n  - repository: acme/web\n    branch: feature/ABC-123-retry\n",
      );
      git(web, "worktree", "add", "-b", "feature/ABC-123-retry", `${web}.worktrees/acme-login`);
      const result = await createChangeWorktrees(companion, "acme-login", options);
      expect(result.diagnostics).toEqual([]);
      expect(result.repositories).toMatchObject([
        { branch: "feature/ABC-123-retry", action: "reused" },
      ]);
    });

    test("a new branch takes the kind of the Workset's branch in another repository", async () => {
      const web = checkout("web");
      link(web, checkout("api"));
      git(web, "branch", "bugfix/acme-login");
      workset("acme-login", "acme/web", "acme/api");
      const result = await createWorksetWorktrees(companion, "acme-login", options);
      expect(result.repositories.map((entry) => entry.branch)).toEqual([
        "bugfix/acme-login",
        "bugfix/acme-login",
      ]);
      expect(result.warnings.join()).not.toContain("different kinds");
    });

    test("a kind kept under a new ticket reaches the other repositories", async () => {
      const web = checkout("web");
      link(web, checkout("api"));
      git(web, "branch", "bugfix/acme-login");
      workset("acme-login", "acme/web", "acme/api");
      const result = await createWorksetWorktrees(companion, "acme-login", {
        ...options,
        ticket: "ABC-1",
      });
      expect(result.repositories.map((entry) => entry.branch)).toEqual([
        "bugfix/ABC-1-acme-login",
        "bugfix/ABC-1-acme-login",
      ]);
      expect(result.warnings.join()).not.toContain("different kinds");
    });

    test("a new branch beside branches of several kinds takes the default, with a warning", async () => {
      const web = checkout("web");
      const api = checkout("api");
      link(web, api, checkout("app"));
      git(web, "branch", "bugfix/acme-login");
      git(api, "branch", "feature/acme-login");
      workset("acme-login", "acme/web", "acme/api", "acme/app");
      const result = await createWorksetWorktrees(companion, "acme-login", options);
      expect(result.repositories.map((entry) => entry.branch)).toEqual([
        "bugfix/acme-login",
        "feature/acme-login",
        "feature/acme-login",
      ]);
      expect(result.warnings).toContain(
        "Workset acme-login's branches have different kinds (acme/web: bugfix/acme-login, acme/api: feature/acme-login, acme/app: feature/acme-login).",
      );
    });
  });

  test("a later slice gets its dependency's open branch", async () => {
    const web = checkout("web");
    link(web);
    git(web, "branch", "workset/acme-api");
    change("acme-api", "acme/web");
    record("acme-api", "deliveries:\n  - repository: acme/web\n    branch: workset/acme-api\n");
    change("acme-worker", "acme/web");
    fs.writeFileSync(
      path.join(companion, "openspec", "changes", "acme-worker", "design.md"),
      "---\nchange: acme-worker\ndependsOn: [acme-api]\n---\n",
    );
    const result = await createChangeWorktrees(companion, "acme-worker", options);
    expect(result.repositories).toMatchObject([{ branch: "workset/acme-api" }]);
  });

  test("a canary ticket in a record names nothing", async () => {
    link(checkout("web"));
    change("acme-fix", "acme/web");
    record("acme-fix", "ticket: ABC-123\ndeliveries: []\n");
    const result = await createChangeWorktrees(companion, "acme-fix", options);
    expect(result.repositories).toMatchObject([{ branch: "workset/acme-fix" }]);
  });

  test("an unrecorded workset/<id> does not take a given ticket's place", async () => {
    const web = checkout("web");
    link(web);
    git(web, "branch", "workset/acme-fix");
    change("acme-fix", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-fix", {
      ...options,
      ticket: "ABC-123",
    });
    expect(result.repositories).toMatchObject([{ branch: "workset/ABC-123-acme-fix" }]);
    expect(result.warnings.join()).toContain("Existing workset/acme-fix is not used");
  });

  test("a ticket branch pushed elsewhere is found again without the ticket", async () => {
    const web = checkout("web");
    link(web);
    git(web, "push", "-q", "origin", "HEAD:refs/heads/workset/ABC-123-acme-fix");
    git(web, "update-ref", "-d", "refs/remotes/origin/workset/ABC-123-acme-fix");
    change("acme-fix", "acme/web");
    const result = await createChangeWorktrees(companion, "acme-fix", options);
    expect(result.repositories).toMatchObject([
      { branch: "workset/ABC-123-acme-fix", action: "created" },
    ]);
    expect(branches(web)).toContain("workset/ABC-123-acme-fix origin/workset/ABC-123-acme-fix");
  });

  test("an inherited branch reuses its dependency's worktree", async () => {
    const web = checkout("web");
    link(web);
    change("acme-api", "acme/web");
    const api = await createChangeWorktrees(companion, "acme-api", options);
    record("acme-api", "deliveries:\n  - repository: acme/web\n    branch: workset/acme-api\n");
    change("acme-worker", "acme/web");
    fs.writeFileSync(
      path.join(companion, "openspec", "changes", "acme-worker", "design.md"),
      "---\nchange: acme-worker\ndependsOn: [acme-api]\n---\n",
    );
    const result = await createChangeWorktrees(companion, "acme-worker", options);
    expect(result.ok).toBe(true);
    expect(result.repositories).toMatchObject([
      { branch: "workset/acme-api", path: api.repositories[0]!.path, action: "reused" },
    ]);
    expect(result.warnings.join()).toContain("inherited from acme-api; reusing its worktree");
  });

  test("an inherited branch checked out in the main checkout is refused", async () => {
    const web = checkout("web");
    link(web);
    git(web, "switch", "-q", "-c", "workset/acme-api");
    change("acme-api", "acme/web");
    record("acme-api", "deliveries:\n  - repository: acme/web\n    branch: workset/acme-api\n");
    change("acme-worker", "acme/web");
    fs.writeFileSync(
      path.join(companion, "openspec", "changes", "acme-worker", "design.md"),
      "---\nchange: acme-worker\ndependsOn: [acme-api]\n---\n",
    );
    const result = await createChangeWorktrees(companion, "acme-worker", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.join()).toContain(
      "workset/acme-api, inherited from acme-api, is checked out in",
    );
  });

  test("a recorded branch is the worktree's branch", async () => {
    link(checkout("web"));
    listing("acme-login", ["acme/web"], ["acme-form"]);
    change("acme-form", "acme/web");
    record("acme-form", "deliveries:\n  - repository: acme/web\n    branch: feature/acme\n");
    const result = await createChangeWorktrees(companion, "acme-form", options);
    expect(result.repositories).toMatchObject([{ branch: "feature/acme", action: "created" }]);
  });

  test("an implicit change without scoped repositories creates nothing", async () => {
    link(checkout("web"));
    change("acme-fix");
    const result = await createChangeWorktrees(companion, "acme-fix", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(["change acme-fix names no repository in its scopes"]);
    expect(fs.existsSync(path.join(root, "src", "web.worktrees"))).toBe(false);
  });

  test("a change without proposal or specs takes its repositories from its tasks scopes", async () => {
    link(checkout("web"));
    const dir = path.join(companion, "openspec", "changes", "acme-fix");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tasks.md"),
      "---\nchange: acme-fix\nschema: mate-minimal\nscopes:\n  - repository: acme/web\n    area: .\n---\n\n## 1. Implementation\n",
    );
    const result = await createChangeWorktrees(companion, "acme-fix", options);
    expect(result.diagnostics).toEqual([]);
    expect(result.repositories).toMatchObject([
      { repository: "acme/web", path: path.join(root, "src", "web.worktrees", "acme-fix") },
    ]);
  });
});

function delivered(id: string): void {
  listing(id, ["acme/web"], [id]);
  change(id, "acme/web");
  record(id, `deliveries:\n  - repository: acme/web\n    branch: workset/${id}\n`);
}

describe("pruneWorksetWorktrees", () => {
  async function prepared(): Promise<{ web: string; target: string }> {
    const web = checkout("web");
    link(web);
    delivered("acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    return { web, target: path.join(root, "src", "web.worktrees", "acme-login") };
  }

  async function done(...ids: string[]) {
    return (await readWorksets(companion)).worksets.filter((record) => ids.includes(record.id));
  }

  test("removes a worktree outside Mate's path that has the Delivery Branch", async () => {
    const web = checkout("web");
    link(web);
    delivered("acme-login");
    const scratch = path.join(root, "src", "acme-scratch");
    git(web, "worktree", "add", "-q", "-b", "workset/acme-login", scratch, "origin/HEAD");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.removed).toEqual([
      { workset: "acme-login", repository: "acme/web", path: scratch },
    ]);
    expect(fs.existsSync(scratch)).toBe(false);
  });

  describe("removal in the background", () => {
    const trashOf = (web: string): string => path.join(web, ".git", "mate-trash");

    // Windows cannot move a folder a program has open, so mate removes the worktree at once there.
    test.skipIf(process.platform === "win32")(
      "unregisters and moves the worktree before its files are deleted",
      async () => {
        const { web, target } = await prepared();
        const started: string[] = [];
        const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
          deleteInBackground: (area) => void started.push(area),
        });
        expect(result.removed.map((entry) => entry.path)).toEqual([target]);
        expect(fs.existsSync(target)).toBe(false);
        expect(git(web, "worktree", "list", "--porcelain")).not.toContain(
          target.replaceAll(path.sep, "/"),
        );
        expect(started).toEqual([fs.realpathSync(trashOf(web))]);
        expect(fs.readdirSync(trashOf(web))).toHaveLength(2);
        expect(git(web, "branch", "--list", "workset/acme-login")).toContain("workset/acme-login");
      },
    );

    test("a folder that cannot be moved is removed synchronously", async () => {
      const { web, target } = await prepared();
      const started: string[] = [];
      const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
        rename: async () => {
          throw new Error("EXDEV: cross-device link not permitted");
        },
        deleteInBackground: (area) => void started.push(area),
      });
      expect(result.removed.map((entry) => entry.path)).toEqual([target]);
      expect(fs.existsSync(target)).toBe(false);
      expect(git(web, "worktree", "list", "--porcelain")).not.toContain(
        target.replaceAll(path.sep, "/"),
      );
      expect(started).toEqual([]);
    });

    test("an administrative folder is moved back when the worktree folder cannot move", async () => {
      const { web, target } = await prepared();
      const started: string[] = [];
      const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
        rename: async (from, to) => {
          if (path.resolve(String(from)) === target) throw new Error("EBUSY: acme");
          await fs.promises.rename(from, to);
        },
        deleteInBackground: (area) => void started.push(area),
      });
      expect(result.removed.map((entry) => entry.path)).toEqual([target]);
      expect(fs.existsSync(target)).toBe(false);
      expect(git(web, "worktree", "list", "--porcelain")).not.toContain(
        target.replaceAll(path.sep, "/"),
      );
      expect(started).toEqual([]);
    });

    test.skipIf(process.platform === "win32")(
      "an administrative folder that cannot be moved back keeps the worktree folder",
      async () => {
        const { web, target } = await prepared();
        const admin = path.normalize(
          git(target, "rev-parse", "--path-format=absolute", "--git-dir").trim(),
        );
        const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
          rename: async (from, to) => {
            if (path.resolve(String(from)) === target || path.resolve(String(to)) === admin) {
              throw new Error("EBUSY: acme");
            }
            await fs.promises.rename(from, to);
          },
          deleteInBackground: () => undefined,
        });
        expect(result.removed).toEqual([]);
        expect(result.kept).toEqual([
          {
            workset: "acme-login",
            repository: "acme/web",
            path: target,
            reason: "Git no longer lists it, but its folder stays: delete the folder by hand",
          },
        ]);
        expect(fs.existsSync(path.join(target, ".git"))).toBe(true);
        expect(git(web, "worktree", "list", "--porcelain")).not.toContain(
          target.replaceAll(path.sep, "/"),
        );
      },
    );

    test("another worktree whose folder is missing stays registered", async () => {
      const { web } = await prepared();
      const away = path.join(path.dirname(web), "acme-away");
      git(web, "worktree", "add", "-q", "-b", "acme-away", away);
      fs.rmSync(away, { recursive: true, force: true });
      await pruneWorksetWorktrees(companion, await done("acme-login"), {
        deleteInBackground: () => undefined,
      });
      expect(git(web, "worktree", "list", "--porcelain")).toContain("acme-away");
    });

    test("on Windows the worktree is left to git worktree remove", async () => {
      const { web, target } = await prepared();
      const started: string[] = [];
      const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
        platform: "win32",
        deleteInBackground: (area) => void started.push(area),
      });
      expect(result.removed.map((entry) => entry.path)).toEqual([target]);
      expect(fs.existsSync(target)).toBe(false);
      expect(started).toEqual([]);
      expect(fs.existsSync(trashOf(web))).toBe(false);
    });

    test("a worktree with submodules is left to git worktree remove", async () => {
      const { web, target } = await prepared();
      const admin = path.normalize(
        git(target, "rev-parse", "--path-format=absolute", "--git-dir").trim(),
      );
      fs.mkdirSync(path.join(admin, "modules"));
      const started: string[] = [];
      await pruneWorksetWorktrees(companion, await done("acme-login"), {
        deleteInBackground: (area) => void started.push(area),
      });
      expect(started).toEqual([]);
      expect(fs.existsSync(trashOf(web))).toBe(false);
    });

    test("a worktree with a committed nested repository is left to git worktree remove", async () => {
      const { web } = await prepared();
      const started: string[] = [];
      await pruneWorksetWorktrees(companion, await done("acme-login"), {
        git: async (cwd, args) =>
          args[0] === "ls-files"
            ? { code: 0, stdout: `160000 ${"a".repeat(40)} 0\tinner\n`, stderr: "" }
            : realGit(cwd, args),
        deleteInBackground: (area) => void started.push(area),
      });
      expect(started).toEqual([]);
      expect(fs.existsSync(trashOf(web))).toBe(false);
    });

    test("a worktree whose .git file names another worktree's entry is left to git", async () => {
      const { web, target } = await prepared();
      const other = path.join(path.dirname(web), "acme-other");
      git(web, "worktree", "add", "-q", "-b", "acme-other", other);
      fs.copyFileSync(path.join(other, ".git"), path.join(target, ".git"));
      const started: string[] = [];
      await pruneWorksetWorktrees(companion, await done("acme-login"), {
        deleteInBackground: (area) => void started.push(area),
      });
      expect(started).toEqual([]);
      expect(fs.existsSync(path.join(other, ".git"))).toBe(true);
      expect(git(other, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("acme-other");
    });

    test("leftovers of an unfinished deletion are swept by the next cleanup", async () => {
      const { web } = await prepared();
      const leftover = path.join(trashOf(web), "acme-leftover");
      fs.mkdirSync(path.join(leftover, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(leftover, "node_modules", "acme.js"), "acme\n");
      const deletions: Promise<void>[] = [];
      await pruneWorksetWorktrees(companion, await done("acme-login"), {
        deleteInBackground: (area) => void deletions.push(deleteTrash(area)),
      });
      expect(deletions.length).toBeGreaterThan(0);
      await Promise.all(deletions);
      expect(fs.readdirSync(trashOf(web))).toEqual([]);
    });
  });

  test("finds the Delivery Branch in an archived change", async () => {
    const { target } = await prepared();
    const archive = path.join(companion, "openspec", "changes", "archive");
    fs.mkdirSync(archive, { recursive: true });
    fs.renameSync(
      path.join(companion, "openspec", "changes", "acme-login"),
      path.join(archive, "2026-11-05-acme-login"),
    );
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.removed.map((entry) => entry.path)).toEqual([target]);
  });

  test("uses a Delivery Record already read for a change archived only elsewhere", async () => {
    const { target } = await prepared();
    fs.rmSync(path.join(companion, "openspec", "changes", "acme-login"), { recursive: true });
    const anchor = "2026-11-05-acme-login";
    const delivery: DeliveryRecord = {
      version: 1,
      change: "acme-login",
      deliveries: [{ repository: "acme/web", branch: "workset/acme-login" }],
    };
    const result = await pruneWorksetWorktrees(companion, [
      { id: "acme-login", changes: [anchor], records: new Map([[anchor, delivery]]) },
    ]);
    expect(result.removed.map((entry) => entry.path)).toEqual([target]);
  });

  test("reads an anchor not archived here from its active change", async () => {
    const { target } = await prepared();
    const result = await pruneWorksetWorktrees(companion, [
      { id: "acme-login", changes: ["2026-11-05-acme-login"] },
    ]);
    expect(result.removed.map((entry) => entry.path)).toEqual([target]);
  });

  test("warns about a change whose Delivery Record is nowhere", async () => {
    const { target } = await prepared();
    fs.rmSync(path.join(companion, "openspec", "changes", "acme-login"), { recursive: true });
    const result = await pruneWorksetWorktrees(companion, [
      { id: "acme-login", changes: ["2026-11-05-acme-login"] },
    ]);
    expect(result).toEqual({
      removed: [],
      kept: [],
      warnings: [
        "2026-11-05-acme-login: no Delivery Record found, its worktrees were not cleaned up",
      ],
    });
    expect(fs.existsSync(target)).toBe(true);
  });

  test("reads the Delivery Record a declared type archived", async () => {
    declareTypes();
    const web = checkout("web");
    link(web);
    await writeRepoLocalRegistryEntry(web, companion, { id: "web", path: web }, "git");
    typedChange("hotfix", "acme-crash");
    await createChangeWorktrees(companion, "acme-crash", options, { cwd: () => web });
    const anchor = "2026-12-14-acme-crash";
    typedChange(
      "hotfix-history",
      anchor,
      "deliveries:\n  - repository: acme/web\n    branch: workset/acme-crash\n",
    );
    fs.rmSync(path.join(companion, "hotfix", "acme-crash"), { recursive: true });
    const result = await pruneWorksetWorktrees(companion, [
      { id: "acme-crash", changes: [anchor] },
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.removed.map((entry) => entry.path)).toEqual([
      path.join(root, "src", "web.worktrees", "acme-crash"),
    ]);
  });

  test("leaves the main checkout on the Delivery Branch", async () => {
    const web = checkout("web");
    link(web);
    delivered("acme-login");
    git(web, "switch", "-q", "-c", "workset/acme-login");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result).toEqual({ removed: [], kept: [], warnings: [] });
    expect(fs.existsSync(web)).toBe(true);
  });

  test("leaves worktrees on another branch or a detached HEAD", async () => {
    const web = checkout("web");
    link(web);
    delivered("acme-login");
    const other = path.join(root, "src", "acme-other");
    const detached = path.join(root, "src", "acme-detached");
    git(web, "worktree", "add", "-q", "-b", "workset/acme-other", other, "origin/HEAD");
    git(web, "worktree", "add", "-q", "--detach", detached, "origin/HEAD");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result).toEqual({ removed: [], kept: [], warnings: [] });
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(detached)).toBe(true);
  });

  test("keeps a worktree that holds the working directory", async () => {
    const { target } = await prepared();
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
      cwd: () => path.join(target, "src"),
    });
    expect(result.kept).toEqual([
      {
        workset: "acme-login",
        repository: "acme/web",
        path: target,
        reason: "in use (current directory)",
      },
    ]);
    expect(fs.existsSync(target)).toBe(true);
  });

  test("keeps a stale worktree entry and names the repair", async () => {
    const { target } = await prepared();
    fs.rmSync(target, { recursive: true, force: true });
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.removed).toEqual([]);
    expect(result.kept[0]?.reason).toContain("stale worktree entry");
  });

  test("a not-applicable delivery names no branch", async () => {
    const { target } = await prepared();
    record("acme-login", "deliveries:\n  - repository: acme/web\n    notApplicable: docs only\n");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result).toEqual({ removed: [], kept: [], warnings: [] });
    expect(fs.existsSync(target)).toBe(true);
  });

  test("removes a clean worktree of a Done Workset and keeps its branch", async () => {
    const { web, target } = await prepared();
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.removed).toEqual([
      { workset: "acme-login", repository: "acme/web", path: target },
    ]);
    expect(fs.existsSync(target)).toBe(false);
    expect(git(web, "worktree", "list")).not.toContain("acme-login");
    expect(branches(web)).toContain("workset/acme-login");
  });

  test("keeps a worktree with a commit on no remote and names the reason", async () => {
    const { target } = await prepared();
    git(target, "commit", "-q", "--allow-empty", "-m", "local");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.kept).toEqual([
      {
        workset: "acme-login",
        repository: "acme/web",
        path: target,
        reason: "commits on no remote",
      },
    ]);
    expect(fs.existsSync(target)).toBe(true);
  });

  test("keeps a worktree with untracked files", async () => {
    const { target } = await prepared();
    fs.writeFileSync(path.join(target, "draft.txt"), "wip\n");
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"));
    expect(result.kept[0]?.reason).toBe("uncommitted changes or untracked files");
  });

  test("keeps a locked worktree without unwrapping it", async () => {
    const { web, target } = await prepared();
    git(web, "worktree", "lock", target);
    let unwrapped = false;
    const result = await pruneWorksetWorktrees(companion, await done("acme-login"), {
      unwrap: async () => {
        unwrapped = true;
        return NOTHING_UNWRAPPED;
      },
    });
    expect(result.kept[0]?.reason).toBe("locked");
    expect(unwrapped).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
  });

  test("leaves the worktrees of Worksets that are not Done", async () => {
    const { target } = await prepared();
    const result = await pruneWorksetWorktrees(companion, await done());
    expect(result).toEqual({ removed: [], kept: [], warnings: [] });
    expect(fs.existsSync(target)).toBe(true);
  });
});

describe("wrapping worktrees", () => {
  const originalHomeDir = runtimeDocumentDeps.homeDir;
  let home: string;

  beforeAll(async () => {
    await refreshRuntimeDirectory();
  });

  beforeEach(() => {
    home = path.join(root, "home");
    fs.mkdirSync(home);
    runtimeDocumentDeps.homeDir = () => home;
    fs.writeFileSync(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "type: companion\nallowedAgents:\n  - claude\n  - opencode\ncapabilities: []\n",
    );
    fs.writeFileSync(
      path.join(companion, ".mcp.json"),
      JSON.stringify({ mcpServers: { "acme-docs": { command: "acme-docs" } } }),
    );
  });

  afterEach(() => {
    runtimeDocumentDeps.homeDir = originalHomeDir;
  });

  async function wrappedMain(): Promise<string> {
    const web = checkout("web");
    link(web);
    await writeRepoLocalRegistryEntry(web, companion, { id: "web", path: web }, "existing");
    const wrapped = await runWrapPass(companion, { id: "web", path: web });
    expect(wrapped.kind).not.toBe("failed");
    return web;
  }

  function claudeProjects(): Record<string, { mcpServers?: Record<string, unknown> }> {
    const file = path.join(home, ".claude.json");
    if (!fs.existsSync(file)) return {};
    return (
      (
        JSON.parse(fs.readFileSync(file, "utf8")) as {
          projects?: Record<string, { mcpServers?: Record<string, unknown> }>;
        }
      ).projects ?? {}
    );
  }

  const target = () => path.join(root, "src", "web.worktrees", "acme-login");

  test("a wrapped main checkout gets a wrapped worktree and both stay clean", async () => {
    const web = await wrappedMain();
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options);
    expect(result.ok).toBe(true);
    expect(result.repositories[0]!.wrap).toEqual({
      runtimes: ["claude", "opencode"],
      outcome: "ok",
    });
    expect(readProjectionFile(target())?.projection).toMatchObject({
      companionPath: companion,
      repositoryPath: target(),
    });
    expect(fs.existsSync(path.join(target(), ".claude", "settings.local.json"))).toBe(true);
    expect(fs.existsSync(path.join(target(), ".opencode", "opencode.json"))).toBe(true);
    expect(
      Object.keys(claudeProjects()[claudeProjectKeys(target())[0]!]?.mcpServers ?? {}),
    ).toEqual(["acme-docs"]);
    expect(git(target(), "status", "--short")).toBe("");
    expect(git(web, "status", "--short")).toBe("");
  }, 30000);

  test("an unwrapped main checkout gets only the link", async () => {
    link(checkout("web"));
    workset("acme-login", "acme/web");
    let wrapped = false;
    const result = await createWorksetWorktrees(companion, "acme-login", options, {
      wrap: async () => ((wrapped = true), null),
    });
    expect(result.ok).toBe(true);
    expect(result.repositories[0]!.wrap).toEqual({
      runtimes: [],
      outcome: "skipped",
      reason: "main checkout not wrapped",
    });
    expect(wrapped).toBe(false);
    expect(fs.existsSync(path.join(target(), ".mate"))).toBe(true);
    expect(readProjectionFile(target())).toBeNull();
    expect(fs.existsSync(path.join(target(), ".claude"))).toBe(false);
  });

  test("a reused worktree is wrapped again", async () => {
    await wrappedMain();
    workset("acme-login", "acme/web");
    await createWorksetWorktrees(companion, "acme-login", options);
    fs.rmSync(path.join(target(), ".claude", "settings.local.json"));
    const second = await createWorksetWorktrees(companion, "acme-login", options);
    expect(second.repositories[0]).toMatchObject({ action: "reused", wrap: { outcome: "ok" } });
    expect(fs.existsSync(path.join(target(), ".claude", "settings.local.json"))).toBe(true);
  }, 30000);

  test("the worktree's link repeats the main checkout's id, not the origin's name", async () => {
    const web = checkout("web");
    fs.writeFileSync(
      path.join(companion, ".mate", "config", "registry.yaml"),
      `repos:\n  - id: acme-core\n    path: ${web}\n`,
    );
    workset("acme-login", "acme/web");
    const ids: string[] = [];
    await createWorksetWorktrees(companion, "acme-login", options, {
      writeLink: async (_repo, _companion, repository) => {
        ids.push(repository.id);
      },
    });
    expect(ids).toEqual(["acme-core"]);
  });

  test("a reused worktree whose refresh fails keeps its earlier wrap and only warns", async () => {
    await wrappedMain();
    workset("acme-login", "acme/web");
    await createWorksetWorktrees(companion, "acme-login", options);
    const second = await createWorksetWorktrees(companion, "acme-login", options, {
      wrap: async () => "acme refused",
    });
    expect(second.ok).toBe(true);
    expect(second.repositories[0]!.error).toBeUndefined();
    expect(second.warnings).toEqual([
      "acme/web: wrapping the worktree failed: acme refused; its earlier wrap stays",
    ]);
  }, 30000);

  test("a failed wrap keeps the worktree and fails its repository", async () => {
    await wrappedMain();
    workset("acme-login", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-login", options, {
      wrap: async () => "acme refused",
    });
    expect(result.ok).toBe(false);
    expect(result.repositories[0]).toMatchObject({
      wrap: { outcome: "failed", reason: "acme refused" },
      error: "wrapping the worktree failed: acme refused",
    });
    expect(fs.existsSync(path.join(target(), ".git"))).toBe(true);
  }, 30000);

  test("the guard of a wrapped worktree blocks an artifact write in an unmanaged session", async () => {
    const web = await wrappedMain();
    workset("acme-login", "acme/web");
    await createWorksetWorktrees(companion, "acme-login", options);
    // Claude Code runs the main worktree's local settings hooks in its linked worktrees.
    const settings = JSON.parse(
      fs.readFileSync(path.join(web, ".claude", "settings.local.json"), "utf8"),
    ) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const guard = settings.hooks.PreToolUse![0]!.hooks[0]!.command;
    const env: Record<string, string | undefined> = { ...process.env };
    for (const name of Object.values(MATE_ENV)) delete env[name];
    const blocked = spawnSync("sh", ["-c", guard], {
      cwd: target(),
      env,
      encoding: "utf8",
      input: JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: path.join(target(), "design.md") },
      }),
    });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
  }, 30000);

  test("prune removes the wrap with the worktree", async () => {
    await wrappedMain();
    delivered("acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    expect(claudeProjects()[claudeProjectKeys(target())[0]!]).toBeDefined();
    const done = (await readWorksets(companion)).worksets;
    const result = await pruneWorksetWorktrees(companion, done);
    expect(result.removed.map((entry) => entry.path)).toEqual([target()]);
    expect(fs.existsSync(target())).toBe(false);
    expect(claudeProjects()[claudeProjectKeys(target())[0]!]).toBeUndefined();
  }, 30000);

  test("a worktree git refuses to remove is wrapped again", async () => {
    await wrappedMain();
    delivered("acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    const done = (await readWorksets(companion)).worksets;
    const wrapped: string[] = [];
    const result = await pruneWorksetWorktrees(companion, done, {
      git: async (cwd, args) =>
        args[0] === "worktree" && args[1] === "remove"
          ? { code: 128, stdout: "", stderr: "fatal: acme refused" }
          : realGit(cwd, args),
      rename: async () => {
        throw new Error("EXDEV");
      },
      wrap: async (_companion, repository) => (wrapped.push(repository.path), null),
    });
    expect(result.kept[0]?.reason).toBe("fatal: acme refused");
    expect(wrapped).toEqual([target()]);
  }, 30000);

  test("a failed unwrap keeps the worktree and names the reason", async () => {
    await wrappedMain();
    delivered("acme-login");
    await createWorksetWorktrees(companion, "acme-login", options);
    const done = (await readWorksets(companion)).worksets;
    const result = await pruneWorksetWorktrees(companion, done, {
      unwrap: async () => {
        throw new Error("acme locked");
      },
    });
    expect(result.removed).toEqual([]);
    expect(result.kept[0]?.reason).toBe("removing its wrap failed: acme locked");
    expect(fs.existsSync(target())).toBe(true);
  }, 30000);
});

describe("Umbrella Repository worktrees", () => {
  const umbrella = () => path.join(root, "src", "acme");
  const mirror = (id = "acme-fix") => path.join(root, "src", "acme.worktrees", id);

  function umbrellaOf(...names: string[]): string[] {
    const children = names.map((name) => checkout(name, {}, path.join(umbrella(), name)));
    link(umbrella());
    return children;
  }

  function wrapStubs(wrappedFor: Record<string, WrapRuntime[]>) {
    const wrapped: [string, string, string[]][] = [];
    return {
      wrapped,
      deps: {
        readWrapState: async (checkoutPath: string) => ({
          ...wrapStateOf(EMPTY_MANIFEST),
          runtimes: new Set(wrappedFor[checkoutPath] ?? []),
        }),
        wrap: async (_companion: string, repository: { id: string; path: string }, runtimes) => {
          wrapped.push([repository.id, repository.path, [...runtimes]]);
          return null;
        },
      } as Partial<WorktreeDeps>,
    };
  }

  test("--take-branch takes each child's branch out of its own main checkout", async () => {
    const [api, web] = umbrellaOf("api", "web");
    git(api!, "switch", "-q", "-c", "workset/acme-fix");
    workset("acme-fix", "acme/api", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-fix", {
      ...options,
      takeBranch: true,
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    expect(git(api!, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");
    expect(git(web!, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(git(path.join(mirror(), "api"), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(
      "workset/acme-fix",
    );
    expect(result.warnings.filter((line) => line.includes("detached HEAD"))).toEqual([
      `acme/api: ${api} is now on a detached HEAD; workset/acme-fix moved to ${path.join(mirror(), "api")}`,
    ]);
  });

  test("children get worktrees in one mirrored folder, linked under the umbrella's id", async () => {
    const [api, web] = umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    const registry = fs.readFileSync(path.join(companion, ".mate", "config", "registry.yaml"));
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.repositories).toMatchObject([
      {
        repository: "acme/api",
        path: path.join(mirror(), "api"),
        checkout: api,
        action: "created",
      },
      {
        repository: "acme/web",
        path: path.join(mirror(), "web"),
        checkout: web,
        action: "created",
      },
    ]);
    expect(result.repositories[0]!.wrap).toEqual({
      runtimes: [],
      outcome: "skipped",
      reason: "served by the mirrored worktree",
    });
    expect(result.umbrella).toMatchObject({
      path: umbrella(),
      worktree: mirror(),
      action: "created",
      repositories: ["acme/api", "acme/web"],
    });
    const link = fs.readFileSync(path.join(mirror(), ".mate", "config", "registry.yaml"), "utf8");
    expect(link).toContain("id: acme");
    expect(link).toContain(`path: ${mirror()}`);
    expect(fs.existsSync(path.join(mirror(), "api", ".mate"))).toBe(false);
    expect(git(path.join(mirror(), "api"), "status", "--short")).toBe("");
    expect(git(api!, "status", "--short")).toBe("");
    expect(fs.readFileSync(path.join(companion, ".mate", "config", "registry.yaml"))).toEqual(
      registry,
    );
  });

  test("a Workset naming one of two children gets only its worktree", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api");
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(mirror(), "api", ".git"))).toBe(true);
    expect(fs.existsSync(path.join(mirror(), "web"))).toBe(false);
  });

  test("a mixed Workset puts the umbrella child in the mirror and the other beside its checkout", async () => {
    umbrellaOf("api");
    const tools = checkout("tools");
    link(umbrella(), tools);
    workset("acme-fix", "acme/api", "acme/tools");
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.ok).toBe(true);
    expect(result.repositories.map((entry) => entry.path)).toEqual([
      path.join(mirror(), "api"),
      path.join(root, "src", "tools.worktrees", "acme-fix"),
    ]);
    expect(result.umbrella?.worktree).toBe(mirror());
  });

  test("a rerun reuses the mirrored folder and its worktrees", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    await createWorksetWorktrees(companion, "acme-fix", options);
    const second = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(second.ok).toBe(true);
    expect(second.repositories.map((entry) => entry.action)).toEqual(["reused", "reused"]);
    expect(second.umbrella?.action).toBe("reused");
  });

  test("a run interrupted before linking the mirror is completed by the next", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    await createWorksetWorktrees(companion, "acme-fix", options);
    fs.rmSync(path.join(mirror(), ".mate"), { recursive: true });
    const second = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(second.diagnostics).toEqual([]);
    expect(second.ok).toBe(true);
    expect(second.repositories.map((entry) => entry.action)).toEqual(["reused", "reused"]);
    expect(second.umbrella?.action).toBe("created");
    expect(await findRepoLocalLinkTo(mirror(), companion)).toEqual({ id: "acme", path: mirror() });
  });

  test("OS metadata alone does not make the mirror's path foreign", async () => {
    umbrellaOf("api");
    workset("acme-fix", "acme/api");
    fs.mkdirSync(mirror(), { recursive: true });
    fs.writeFileSync(path.join(mirror(), ".DS_Store"), "");
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("a mirror folder linked to another companion is refused", async () => {
    umbrellaOf("api");
    workset("acme-fix", "acme/api");
    const config = path.join(mirror(), ".mate", "config");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(
      path.join(config, "registry.yaml"),
      `companions:\n  - path: ${path.join(root, "acme-other")}\n    repositoryId: acme\n`,
    );
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.diagnostics).toEqual([
      `${mirror()} exists and is not the mirrored worktree of ${umbrella()}`,
    ]);
    expect(fs.existsSync(path.join(mirror(), "api"))).toBe(false);
  });

  test("an umbrella child that is a worktree of a checkout elsewhere stays the umbrella's", async () => {
    umbrellaOf("api");
    const elsewhere = checkout("web");
    git(elsewhere, "worktree", "add", "-q", "-b", "acme-hand", path.join(umbrella(), "web"));
    workset("acme-fix", "acme/api", "acme/web");
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.diagnostics).toEqual([]);
    expect(result.repositories.map((entry) => entry.path)).toEqual([
      path.join(mirror(), "api"),
      path.join(mirror(), "web"),
    ]);
    expect(result.umbrella?.path).toBe(umbrella());
  });

  test("each umbrella child's origin is read once per run", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    const reads: string[] = [];
    const counting: GitRunner = async (cwd, args) => {
      if (args.join(" ") === "config --get remote.origin.url") reads.push(cwd);
      return realGit(cwd, args);
    };
    const result = await createWorksetWorktrees(companion, "acme-fix", options, { git: counting });
    expect(result.ok).toBe(true);
    expect(reads.toSorted()).toEqual([path.join(umbrella(), "api"), path.join(umbrella(), "web")]);
  });

  test("a hand-made worktree inside the umbrella does not take the umbrella's link", async () => {
    const [api] = umbrellaOf("api");
    await writeRepoLocalRegistryEntry(
      umbrella(),
      companion,
      { id: "acme", path: umbrella() },
      "existing",
    );
    const hotfix = path.join(umbrella(), "api-hotfix");
    git(api!, "worktree", "add", "-q", "-b", "acme-hotfix", hotfix);
    expect(await findRepoLocalLinkTo(path.join(api!), companion)).toEqual({
      id: "acme",
      path: umbrella(),
    });
    expect(await findRepoLocalLinkTo(hotfix, companion)).toBeNull();
  });

  test("a foreign folder at the mirror's path is refused and nothing is created", async () => {
    umbrellaOf("api");
    workset("acme-fix", "acme/api");
    fs.mkdirSync(mirror(), { recursive: true });
    fs.writeFileSync(path.join(mirror(), "notes.md"), "acme\n");
    const result = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      `${mirror()} exists and is not the mirrored worktree of ${umbrella()}`,
    ]);
    expect(fs.existsSync(path.join(mirror(), "api"))).toBe(false);
  });

  test("the mirror is wrapped for exactly the umbrella's runtimes; the children are not", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    const { wrapped, deps } = wrapStubs({ [umbrella()]: ["claude"] });
    const result = await createWorksetWorktrees(companion, "acme-fix", options, deps);
    expect(result.umbrella?.wrap).toEqual({ runtimes: ["claude"], outcome: "ok" });
    expect(wrapped).toEqual([["acme", mirror(), ["claude"]]]);
  });

  test("a failed mirror wrap is reported and keeps the worktrees", async () => {
    umbrellaOf("api");
    workset("acme-fix", "acme/api");
    const result = await createWorksetWorktrees(companion, "acme-fix", options, {
      ...wrapStubs({ [umbrella()]: ["claude"] }).deps,
      wrap: async () => "acme refused",
    });
    expect(result.ok).toBe(false);
    expect(result.umbrella?.error).toBe("wrapping the worktree failed: acme refused");
    expect(fs.existsSync(path.join(mirror(), "api", ".git"))).toBe(true);
  });

  test("a session in the mirrored folder resolves the companion and the children inside it", async () => {
    umbrellaOf("api", "web");
    workset("acme-fix", "acme/api", "acme/web");
    await createWorksetWorktrees(companion, "acme-fix", options);
    expect(await findRepoLocalLinkTo(mirror(), companion)).toEqual({
      id: "acme",
      path: mirror(),
    });
    expect((await umbrellaChildrenOf(mirror())).map((entry) => entry.path)).toEqual([
      path.join(mirror(), "api"),
      path.join(mirror(), "web"),
    ]);
    fs.mkdirSync(path.join(mirror(), "api", "src"));
    expect(await findRepoLocalLinkTo(path.join(mirror(), "api", "src"), companion)).toEqual({
      id: "acme",
      path: mirror(),
    });
  });

  test("from the mirror, another Workset still mirrors the real umbrella", async () => {
    umbrellaOf("api");
    workset("acme-fix", "acme/api");
    workset("acme-two", "acme/api");
    await createWorksetWorktrees(companion, "acme-fix", options);
    fs.writeFileSync(path.join(companion, ".mate", "config", "registry.yaml"), "repos: []\n");
    const result = await createWorksetWorktrees(companion, "acme-two", options, {
      cwd: () => mirror(),
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.repositories.map((entry) => entry.path)).toEqual([
      path.join(mirror("acme-two"), "api"),
    ]);
    expect(result.umbrella?.path).toBe(umbrella());
  });

  describe("prune", () => {
    async function prepared(...names: string[]): Promise<void> {
      umbrellaOf(...names);
      const repositories = names.map((name) => `acme/${name}`);
      listing("acme-fix", repositories, ["acme-fix"]);
      change("acme-fix", ...repositories);
      record(
        "acme-fix",
        `deliveries:\n${repositories
          .map((repository) => `  - repository: ${repository}\n    branch: workset/acme-fix\n`)
          .join("")}`,
      );
      const created = await createWorksetWorktrees(companion, "acme-fix", options);
      expect(created.ok).toBe(true);
    }

    const done = async () => (await readWorksets(companion)).worksets;

    test("removes the children, then the unwrapped mirror and its empty parent", async () => {
      await prepared("api", "web");
      const result = await pruneWorksetWorktrees(companion, await done());
      expect(result.removed.map((entry) => entry.path)).toEqual([
        path.join(mirror(), "api"),
        path.join(mirror(), "web"),
      ]);
      expect(result.umbrellas).toEqual({
        removed: [{ workset: "acme-fix", umbrella: umbrella(), path: mirror() }],
        kept: [],
      });
      expect(fs.existsSync(mirror())).toBe(false);
      expect(fs.existsSync(path.dirname(mirror()))).toBe(false);
      expect(fs.existsSync(umbrella())).toBe(true);
    });

    test("a kept child keeps the mirror, still linked", async () => {
      await prepared("api", "web");
      fs.writeFileSync(path.join(mirror(), "api", "draft.txt"), "wip\n");
      const result = await pruneWorksetWorktrees(companion, await done());
      expect(result.kept.map((entry) => entry.path)).toEqual([path.join(mirror(), "api")]);
      expect(result.umbrellas?.kept).toEqual([
        {
          workset: "acme-fix",
          umbrella: umbrella(),
          path: mirror(),
          reason: "still holds api",
        },
      ]);
      expect(fs.existsSync(path.join(mirror(), ".mate", "config", "registry.yaml"))).toBe(true);
    });

    test("a stray file keeps the mirror and the file", async () => {
      await prepared("api");
      fs.writeFileSync(path.join(mirror(), "notes.md"), "acme\n");
      const result = await pruneWorksetWorktrees(companion, await done());
      expect(result.removed.map((entry) => entry.path)).toEqual([path.join(mirror(), "api")]);
      expect(result.umbrellas?.kept[0]?.reason).toBe("still holds notes.md");
      expect(fs.readFileSync(path.join(mirror(), "notes.md"), "utf8")).toBe("acme\n");
    });

    test("OS metadata does not keep the mirror", async () => {
      await prepared("api");
      fs.writeFileSync(path.join(mirror(), ".DS_Store"), "");
      const result = await pruneWorksetWorktrees(companion, await done());
      expect(result.umbrellas?.removed.map((entry) => entry.path)).toEqual([mirror()]);
      expect(fs.existsSync(mirror())).toBe(false);
    });

    test("a mirror that stays after unwrapping is linked again, so a later prune finds it", async () => {
      await prepared("api");
      const unwrap = async (folder: string) => {
        fs.rmSync(path.join(folder, ".mate"), { recursive: true, force: true });
        fs.writeFileSync(path.join(folder, "acme-left.txt"), "");
        return NOTHING_UNWRAPPED;
      };
      const first = await pruneWorksetWorktrees(companion, await done(), { unwrap });
      expect(first.umbrellas?.kept[0]?.reason).toBe("unwrapping left acme-left.txt");
      expect(await findRepoLocalLinkTo(mirror(), companion)).toEqual({
        id: "acme",
        path: mirror(),
      });
      const second = await pruneWorksetWorktrees(companion, await done());
      expect(second.umbrellas?.kept[0]?.reason).toBe("still holds acme-left.txt");
    });

    test("a failed unwrap keeps the mirror and names the reason", async () => {
      await prepared("api");
      let unwrapped: string[] = [];
      const result = await pruneWorksetWorktrees(companion, await done(), {
        unwrap: async (folder) => {
          unwrapped = [...unwrapped, folder];
          throw new Error("acme locked");
        },
      });
      expect(unwrapped).toEqual([mirror()]);
      expect(result.removed.map((entry) => entry.path)).toEqual([path.join(mirror(), "api")]);
      expect(result.umbrellas?.kept[0]?.reason).toBe("removing its wrap failed: acme locked");
      expect(fs.existsSync(mirror())).toBe(true);
    });

    test("a child's worktree outside the mirror is unwrapped before removal", async () => {
      const [api] = umbrellaOf("api");
      listing("acme-fix", ["acme/api"], ["acme-fix"]);
      change("acme-fix", "acme/api");
      record("acme-fix", "deliveries:\n  - repository: acme/api\n    branch: workset/acme-fix\n");
      const hand = path.join(root, "acme-hand");
      git(api!, "worktree", "add", "-q", "-b", "workset/acme-fix", hand);
      const unwrapped: string[] = [];
      const result = await pruneWorksetWorktrees(companion, await done(), {
        unwrap: async (folder) => {
          unwrapped.push(folder);
          return NOTHING_UNWRAPPED;
        },
      });
      expect(unwrapped).toEqual([hand]);
      expect(result.removed.map((entry) => entry.path)).toEqual([hand]);
      expect(fs.existsSync(hand)).toBe(false);
    });
  });

  test("an umbrella linked through a symlink is one umbrella, mirrored beside the real folder", async () => {
    umbrellaOf("api", "web");
    const alias = path.join(root, "src", "acme-alias");
    fs.symlinkSync(umbrella(), alias);
    link(alias);
    workset("acme-fix", "acme/api", "acme/web");
    workset("acme-two", "acme/api", "acme/web");
    const first = await createWorksetWorktrees(companion, "acme-fix", options);
    expect(first.diagnostics).toEqual([]);
    expect(first.umbrella).toMatchObject({ path: umbrella(), worktree: mirror() });
    const second = await createWorksetWorktrees(companion, "acme-two", options, {
      cwd: () => mirror(),
    });
    expect(second.diagnostics).toEqual([]);
    expect(second.umbrella?.worktree).toBe(mirror("acme-two"));
  });
});
