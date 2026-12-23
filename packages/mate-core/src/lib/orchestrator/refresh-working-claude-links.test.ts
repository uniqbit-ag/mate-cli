import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { stringify } from "yaml";

import { addWorktree, git, initBareRepo } from "../../../test/git-checkouts";
import { linkedClone, type LinkedClone } from "../../../test/linked-clone";
import { writeProjectionPair } from "../../runtime/projection";
import { repoLocalRegistryPath } from "../../runtime/repo-local";
import { reconcileWorkingRepoClaudeCommandLinks } from "./projection-claude-commands";
import { reconcileWorkingRepoClaudeSkillLinks } from "./projection-claude-skills";
import { readCompanionRegistry } from "./repository-link";
import { refreshWorkingClaudeLinks, type LinkRefreshDeps } from "./refresh-working-claude-links";
import type { FrameworkConfig } from "./types";

const CLAUDE: FrameworkConfig = { type: "companion", allowedAgents: ["claude"] };

let root: string;
let companionPath: string;
let repoPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "refresh-claude-links-"));
  companionPath = path.join(root, "companion");
  repoPath = path.join(root, "repo");
  await fs.mkdir(repoPath, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function addSkill(name: string): Promise<void> {
  const dir = path.join(companionPath, ".claude", "skills", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), `${name}\n`);
}

function deps(overrides: Partial<LinkRefreshDeps> = {}): LinkRefreshDeps {
  return {
    readRegistry: async () => [{ id: "acme/shop", path: repoPath }],
    isWrappedForClaude: async () => true,
    registeredCompanionPaths: async () => [companionPath],
    reconcileSkillLinks: reconcileWorkingRepoClaudeSkillLinks,
    reconcileCommandLinks: reconcileWorkingRepoClaudeCommandLinks,
    ...overrides,
  };
}

const skillLinks = (): Promise<string[]> =>
  fs.readdir(path.join(repoPath, ".claude", "skills")).then((names) => names.toSorted());

describe("refreshWorkingClaudeLinks", () => {
  test("links an added skill and withdraws the link of a removed one", async () => {
    await addSkill("mate-artifact-publish");
    await reconcileWorkingRepoClaudeSkillLinks(repoPath, companionPath, true, [companionPath]);
    expect(await skillLinks()).toEqual(["mate-artifact-publish"]);

    await fs.rm(path.join(companionPath, ".claude", "skills", "mate-artifact-publish"), {
      recursive: true,
    });
    await addSkill("mate-publish-artifact");

    const results = await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    expect(results).toEqual([
      { repository: { id: "acme/shop", path: repoPath }, outcome: "written" },
    ]);
    expect(await skillLinks()).toEqual(["mate-publish-artifact"]);
  });

  test("withdraws the links of removed OpenSpec skills and opsx commands", async () => {
    await addSkill("openspec-explore");
    await addSkill("mate-explore-change");
    const opsx = path.join(companionPath, ".claude", "commands", "opsx");
    await fs.mkdir(opsx, { recursive: true });
    await fs.writeFile(path.join(opsx, "propose.md"), "propose\n");
    await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    expect(await skillLinks()).toEqual(["mate-explore-change", "openspec-explore"]);
    await expect(fs.access(path.join(repoPath, ".claude", "commands", "opsx"))).resolves.toBeNull();

    await fs.rm(path.join(companionPath, ".claude", "skills", "openspec-explore"), {
      recursive: true,
    });
    await fs.rm(path.join(companionPath, ".claude", "commands"), { recursive: true });

    await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    expect(await skillLinks()).toEqual(["mate-explore-change"]);
    await expect(fs.lstat(path.join(repoPath, ".claude", "commands", "opsx"))).rejects.toThrow();
  });

  test("reports current when the links already match", async () => {
    await addSkill("mate-show-me");
    await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    const results = await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    expect(results.map((result) => result.outcome)).toEqual(["current"]);
  });

  test("leaves a repository that is not wrapped for Claude alone", async () => {
    await addSkill("mate-show-me");
    const reconcileSkillLinks = mock(reconcileWorkingRepoClaudeSkillLinks);
    const results = await refreshWorkingClaudeLinks(
      companionPath,
      CLAUDE,
      deps({ isWrappedForClaude: async () => false, reconcileSkillLinks }),
    );
    expect(results).toEqual([]);
    expect(reconcileSkillLinks).not.toHaveBeenCalled();
  });

  test("withdraws the links when the companion no longer allows Claude", async () => {
    await addSkill("mate-show-me");
    await refreshWorkingClaudeLinks(companionPath, CLAUDE, deps());
    await refreshWorkingClaudeLinks(
      companionPath,
      { type: "companion", allowedAgents: ["opencode"] },
      deps(),
    );
    await expect(fs.access(path.join(repoPath, ".claude", "skills"))).rejects.toThrow();
  });

  test("reports a failing repository and continues with the next", async () => {
    await addSkill("mate-show-me");
    const other = path.join(root, "other");
    await fs.mkdir(other);
    const results = await refreshWorkingClaudeLinks(
      companionPath,
      CLAUDE,
      deps({
        readRegistry: async () => [
          { id: "acme/broken", path: "/nonexistent/broken" },
          { id: "acme/other", path: other },
        ],
        isWrappedForClaude: async (candidate) => {
          if (candidate === "/nonexistent/broken") throw new Error("unreadable manifest");
          return true;
        },
      }),
    );
    expect(results.map((result) => [result.repository?.id, result.outcome])).toEqual([
      ["acme/broken", "failed"],
      ["acme/other", "written"],
    ]);
    expect(results[0].error).toBe("unreadable manifest");
  });

  test("reports an unreadable repository list as one failure", async () => {
    const results = await refreshWorkingClaudeLinks(
      companionPath,
      CLAUDE,
      deps({
        readRegistry: async () => {
          throw new Error("bad registry");
        },
      }),
    );
    expect(results).toEqual([{ repository: null, outcome: "failed", error: "bad registry" }]);
  });
});

describe("refreshWorkingClaudeLinks across a clone's Checkouts", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  interface Clone extends LinkedClone {
    worktree: string;
  }

  async function clone(): Promise<Clone> {
    const linked = await linkedClone(roots);
    return { ...linked, worktree: addWorktree(linked.main, path.join(linked.root, "acme-fix")) };
  }

  async function addEntry(
    at: LinkedClone,
    dir: "skills" | "commands",
    name: string,
  ): Promise<void> {
    const entry = path.join(at.companionPath, ".claude", dir, name);
    await fs.mkdir(entry, { recursive: true });
    await fs.writeFile(path.join(entry, dir === "skills" ? "SKILL.md" : "run.md"), `${name}\n`);
  }

  function cloneDeps(at: LinkedClone, unwrapped: string[] = []): LinkRefreshDeps {
    return {
      readRegistry: async (companion) => (await readCompanionRegistry(companion)).repos,
      isWrappedForClaude: async (checkout) => !unwrapped.includes(checkout),
      registeredCompanionPaths: async () => [at.companionPath],
      reconcileSkillLinks: reconcileWorkingRepoClaudeSkillLinks,
      reconcileCommandLinks: reconcileWorkingRepoClaudeCommandLinks,
    };
  }

  async function wrap(at: Clone, checkout: string): Promise<void> {
    const registered = [at.companionPath];
    await reconcileWorkingRepoClaudeSkillLinks(checkout, at.companionPath, true, registered);
    await reconcileWorkingRepoClaudeCommandLinks(checkout, at.companionPath, true, registered);
  }

  const list = (dir: string): Promise<string[]> =>
    fs.readdir(dir).then((names) => names.toSorted());
  const skillsOf = (checkout: string): Promise<string[]> =>
    list(path.join(checkout, ".claude", "skills"));

  test("a worktree's Mate-only skills folder gets an added skill and stays", async () => {
    const at = await clone();
    await addEntry(at, "skills", "acme-skill");
    await wrap(at, at.worktree);
    await wrap(at, at.main);
    expect(await skillsOf(at.worktree)).toEqual(["acme-skill"]);

    await addEntry(at, "skills", "acme-verify");
    const results = await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

    expect(await skillsOf(at.main)).toEqual(["acme-skill", "acme-verify"]);
    expect(await skillsOf(at.worktree)).toEqual(["acme-skill", "acme-verify"]);
    const gitCommonDir = path.join(at.main, ".git");
    expect(results).toEqual([
      { repository: { id: "acme", path: at.main, gitCommonDir }, outcome: "written" },
      { repository: { id: "acme", path: at.worktree, gitCommonDir }, outcome: "written" },
    ]);
  });

  test("the operator's own skill stays beside the added link", async () => {
    const at = await clone();
    await addEntry(at, "skills", "acme-skill");
    await wrap(at, at.worktree);
    await wrap(at, at.main);
    await fs.mkdir(path.join(at.worktree, ".claude", "skills", "own-skill"));

    await addEntry(at, "skills", "acme-verify");
    await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

    expect(await skillsOf(at.worktree)).toEqual(["acme-skill", "acme-verify", "own-skill"]);
  });

  // Windows serves no Claude wrap from the main worktree: each worktree carries its own.
  test.skipIf(process.platform === "win32")(
    "a worktree without a skills folder gets none while the main worktree links the skill",
    async () => {
      const at = await clone();
      await addEntry(at, "skills", "acme-skill");
      await wrap(at, at.main);
      await wrap(at, at.worktree);
      await expect(fs.access(path.join(at.worktree, ".claude", "skills"))).rejects.toThrow();

      await addEntry(at, "skills", "acme-verify");
      await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

      await expect(fs.access(path.join(at.worktree, ".claude", "skills"))).rejects.toThrow();
      expect(await skillsOf(at.main)).toEqual(["acme-skill", "acme-verify"]);
    },
  );

  // Windows serves no Claude wrap from the main worktree: each worktree carries its own.
  test.skipIf(process.platform === "win32")(
    "the companion's first skill reaches the main worktree, not a worktree without a folder",
    async () => {
      const at = await clone();
      await wrap(at, at.main);
      await wrap(at, at.worktree);

      await addEntry(at, "skills", "acme-skill");
      await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

      expect(await skillsOf(at.main)).toEqual(["acme-skill"]);
      await expect(fs.access(path.join(at.worktree, ".claude", "skills"))).rejects.toThrow();
    },
  );

  test.if(process.platform === "win32")(
    "on Windows a new skill reaches the worktree as well as the main worktree",
    async () => {
      const at = await clone();
      await addEntry(at, "skills", "acme-skill");
      await wrap(at, at.main);
      await wrap(at, at.worktree);

      await addEntry(at, "skills", "acme-verify");
      await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

      expect(await skillsOf(at.main)).toEqual(["acme-skill", "acme-verify"]);
      expect(await skillsOf(at.worktree)).toEqual(["acme-skill", "acme-verify"]);
    },
  );

  test("a worktree linked to another companion is left to it", async () => {
    const at = await clone();
    const other = path.join(at.root, "other-companion");
    const local = repoLocalRegistryPath(at.worktree);
    await fs.mkdir(path.dirname(local), { recursive: true });
    await fs.writeFile(
      local,
      stringify({
        repository: { id: "acme", path: at.worktree },
        companions: [{ path: other, repositoryId: "acme" }],
      }),
    );
    writeProjectionPair(at.worktree, {
      stamp: "acme",
      projection: {
        version: "0.0.0",
        companionPath: other,
        repositoryPath: at.worktree,
        repositoryId: "acme",
        wrapperBinPath: "",
        reactDoctorBinPath: "",
      },
    });
    await addEntry(at, "skills", "acme-skill");

    const results = await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

    expect(results.map((result) => result.repository?.path)).toEqual([at.main]);
    await expect(fs.access(path.join(at.worktree, ".claude"))).rejects.toThrow();
  });

  test("a worktree gets an added command", async () => {
    const at = await clone();
    await addEntry(at, "commands", "acme");
    await wrap(at, at.main);
    await wrap(at, at.worktree);

    await addEntry(at, "commands", "acme-verify");
    await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, cloneDeps(at));

    const commands = ["acme", "acme-verify"];
    expect(await list(path.join(at.main, ".claude", "commands"))).toEqual(commands);
    expect(await list(path.join(at.worktree, ".claude", "commands"))).toEqual(commands);
  });

  test("each worktree of a bare clone gets its own links", async () => {
    const at = await linkedClone(roots);
    const bare = initBareRepo(at.root);
    const first = addWorktree(bare, path.join(at.root, "acme-first"));
    const second = addWorktree(bare, path.join(at.root, "acme-second"));
    await addEntry(at, "skills", "acme-skill");
    const deps = cloneDeps(at);
    deps.readRegistry = async () => [{ id: "acme", path: first, gitCommonDir: bare }];

    const results = await refreshWorkingClaudeLinks(at.companionPath, CLAUDE, deps);

    expect(await skillsOf(first)).toEqual(["acme-skill"]);
    expect(await skillsOf(second)).toEqual(["acme-skill"]);
    expect(results.map((result) => result.repository?.path)).toEqual([first, second]);
  });

  test("an unwrapped worktree and a locked one whose folder is away are left alone", async () => {
    const at = await clone();
    const away = addWorktree(at.main, path.join(at.root, "acme-away"));
    git(at.main, "worktree", "lock", away);
    await fs.rm(away, { recursive: true });
    await addEntry(at, "skills", "acme-skill");

    const results = await refreshWorkingClaudeLinks(
      at.companionPath,
      CLAUDE,
      cloneDeps(at, [at.worktree]),
    );

    expect(results.map((result) => result.repository?.path)).toEqual([at.main]);
    await expect(fs.access(path.join(at.worktree, ".claude"))).rejects.toThrow();
    await expect(fs.access(away)).rejects.toThrow();
  });
});
