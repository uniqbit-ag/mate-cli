import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CompanionGitSync,
  CompanionGitSyncError,
  describeGitFailure,
  submittedLayouts,
  syncCompanionGit,
} from "./companion-git-sync";
import { companionGitDeps } from "../../runtime/companion-git";
import { companionLockPath } from "../../runtime/companion-lock";
import { makeSshStub, stubSshUrl } from "../../../../../test/ssh-stub";

const tempRoots: string[] = [];
const managedRoots = [".mate", ".opencode", ".claude", ".agents", ".graphify"];

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

async function makeRepository(): Promise<{ root: string; companion: string; upstream: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-companion-git-"));
  tempRoots.push(root);
  const remote = path.join(root, "remote.git");
  const companion = path.join(root, "companion");
  const upstream = path.join(root, "upstream");

  git(root, "init", "--bare", "-q", "--initial-branch=main", remote);
  await fs.mkdir(companion);
  git(companion, "init", "-q", "--initial-branch=main");
  git(companion, "config", "user.email", "mate-tests@example.com");
  git(companion, "config", "user.name", "Mate Tests");
  git(companion, "config", "core.excludesFile", "/dev/null");
  await Promise.all(managedRoots.map((root) => fs.mkdir(path.join(companion, root))));
  await Promise.all(
    managedRoots.map((root) => fs.writeFile(path.join(companion, root, "managed.md"), "base\n")),
  );
  await fs.writeFile(path.join(companion, "notes.md"), "base\n");
  await fs.writeFile(
    path.join(companion, ".gitignore"),
    ".mate/ignored.local\n.graphify/ignored.local\n",
  );
  git(companion, "add", ".");
  git(companion, "commit", "-qm", "base");
  git(companion, "remote", "add", "origin", remote);
  git(companion, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, upstream);
  git(upstream, "config", "user.email", "mate-tests@example.com");
  git(upstream, "config", "user.name", "Mate Tests");
  git(upstream, "config", "core.excludesFile", "/dev/null");

  return { root, companion, upstream };
}

const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

/** A `git` on PATH that logs `<GIT_TERMINAL_PROMPT>\t<argv>` per call, then runs the real one. */
async function recordingGit(root: string): Promise<{
  env: Record<string, string | undefined>;
  calls: () => Promise<Array<{ prompt: string; args: string }>>;
}> {
  const bin = path.join(root, "recording-bin");
  const log = path.join(root, "git-calls.log");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(
    path.join(bin, "git"),
    `#!/bin/sh\nprintf '%s\\t%s\\n' "\${GIT_TERMINAL_PROMPT-unset}" "$*" >> '${log}'\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );
  return {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
    calls: async () =>
      (await fs.readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [prompt, args] = line.split("\t");
          return { prompt: prompt!, args: args ?? "" };
        }),
  };
}

const originalIsTerminal = companionGitDeps.isTerminal;

beforeEach(() => {
  companionGitDeps.isTerminal = () => false;
});

afterEach(async () => {
  companionGitDeps.isTerminal = originalIsTerminal;
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("describeGitFailure", () => {
  test("strips carriage-return progress-meter noise and keeps diagnostic text", () => {
    const stderr =
      "Updating files:  76% (11340/14790)\rUpdating files: 100% (14790/14790), done.\nfatal: could not write file";
    expect(describeGitFailure({ status: 1, stdout: "", stderr })).toBe(
      "fatal: could not write file",
    );
  });

  test("keeps real error lines untouched", () => {
    const stderr =
      "error: Your local changes to the following files would be overwritten by merge:\n\tnotes.md";
    expect(describeGitFailure({ status: 1, stdout: "", stderr })).toBe(stderr);
  });

  test("falls back when output is only progress noise", () => {
    const stderr =
      "Updating files:   3% (12/400)\rUpdating files: 100% (400/400), done.\rChecking out files:  50% (2/4)";
    expect(describeGitFailure({ status: 1, stdout: "", stderr })).toBe("unknown Git error");
  });

  test("falls back to sanitized stdout when stderr is empty", () => {
    expect(
      describeGitFailure({
        status: 1,
        stdout: "merge: unrelated - not something we can merge",
        stderr: "",
      }),
    ).toBe("merge: unrelated - not something we can merge");
  });
});

describe("CompanionGitSync", () => {
  test("skips a non-Git companion", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-non-git-"));
    tempRoots.push(root);

    await expect(new CompanionGitSync().sync(root)).resolves.toEqual({
      skipped: true,
      changed: false,
      companionPath: root,
    });
  });

  test("rejects a working repository as the companion Git target", async () => {
    const { companion } = await makeRepository();

    await expect(new CompanionGitSync().sync(companion, companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      message: expect.stringContaining("companion and working repo are identical"),
    });
  });

  test("rejects a directory inside a Git worktree", async () => {
    const { companion } = await makeRepository();

    await expect(new CompanionGitSync().sync(path.join(companion, ".mate"))).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      message: expect.stringContaining("companion is not a Git root"),
    });
  });

  test("ignores Git environment overrides when synchronizing", async () => {
    const { root, companion, upstream } = await makeRepository();
    const previousEnv = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    };
    const unrelated = path.join(root, "unrelated");
    await fs.mkdir(unrelated);
    git(unrelated, "init", "-q", "--initial-branch=main");
    git(unrelated, "config", "user.email", "mate-tests@example.com");
    git(unrelated, "config", "user.name", "Mate Tests");
    await fs.writeFile(path.join(unrelated, "unrelated.md"), "unrelated\n");
    git(unrelated, "add", "unrelated.md");
    git(unrelated, "commit", "-qm", "unrelated");
    await fs.writeFile(path.join(upstream, "remote.md"), "remote\n");
    git(upstream, "add", "remote.md");
    git(upstream, "commit", "-qm", "remote");
    git(upstream, "push", "-q");

    process.env.GIT_DIR = path.join(unrelated, ".git");
    process.env.GIT_WORK_TREE = unrelated;
    process.env.GIT_COMMON_DIR = path.join(unrelated, ".git");
    process.env.GIT_INDEX_FILE = path.join(unrelated, "index");
    try {
      await new CompanionGitSync().sync(companion);
    } finally {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(await fs.readFile(path.join(companion, "remote.md"), "utf8")).toBe("remote\n");
    await expect(fs.access(path.join(unrelated, "remote.md"))).rejects.toThrow();
  });

  test("merges with --no-stat --no-progress and reports changed via HEAD movement", async () => {
    const { root, companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(upstream, "remote.md"), "remote\n");
    git(upstream, "add", "remote.md");
    git(upstream, "commit", "-qm", "remote");
    git(upstream, "push", "-q");

    const recording = await recordingGit(root);

    const first = await new CompanionGitSync({ env: recording.env }).sync(companion);
    expect((await recording.calls()).map(({ args }) => args)).toContain(
      "merge origin/main --no-stat --no-progress --no-edit",
    );
    expect(first.changed).toBe(true);

    const second = await new CompanionGitSync().sync(companion);
    expect(second.changed).toBe(false);
  });

  test("keeps every command non-prompting by default", async () => {
    const { root, companion } = await makeRepository();
    const recording = await recordingGit(root);

    await new CompanionGitSync({ env: recording.env }).sync(companion);

    const calls = await recording.calls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ prompt }) => prompt === "0")).toBe(true);
  });

  test("lets only the fetch prompt in an interactive launch at a terminal", async () => {
    const { root, companion } = await makeRepository();
    const recording = await recordingGit(root);
    companionGitDeps.isTerminal = () => true;

    await new CompanionGitSync({ env: recording.env }).sync(companion, undefined, true);

    const calls = await recording.calls();
    expect(calls.find(({ args }) => args.startsWith("fetch "))?.prompt).toBe("unset");
    expect(
      calls.filter(({ args }) => !args.startsWith("fetch ")).every(({ prompt }) => prompt === "0"),
    ).toBe(true);
  });

  test("formats non-TTY authentication failures with non-interactive recovery guidance", async () => {
    const { root, companion } = await makeRepository();
    git(companion, "remote", "set-url", "origin", stubSshUrl(path.join(root, "remote.git")));
    const stub = makeSshStub(root);

    await expect(
      new CompanionGitSync({ env: stub.env("passphrase") }).sync(companion),
    ).rejects.toThrow(
      /Permission denied \(publickey\)[\s\S]*non-interactive Git credential helper or SSH agent[\s\S]*retry from a terminal[\s\S]*--no-git/,
    );
    expect(stub.calls()[0]).toContain("BatchMode=yes");
  });

  test("points an interactive failure at the diagnostics Git printed", async () => {
    const { root, companion } = await makeRepository();
    git(companion, "remote", "set-url", "origin", stubSshUrl(path.join(root, "remote.git")));
    const stub = makeSshStub(root);
    companionGitDeps.isTerminal = () => true;

    await expect(
      new CompanionGitSync({ env: stub.env("refused") }).sync(companion, undefined, true),
    ).rejects.toThrow(/review the Git or SSH diagnostics above[\s\S]*--no-git/);
    expect(stub.calls()[0]).not.toContain("BatchMode=yes");
  });

  test("keeps generic fetch failures on the existing recovery path", async () => {
    const { root, companion } = await makeRepository();
    git(companion, "remote", "set-url", "origin", path.join(root, "gone.git"));

    await expect(new CompanionGitSync().sync(companion)).rejects.toThrow(
      /Check the remote and network[\s\S]*--no-git/,
    );
  });

  test("fetches and fast-forwards a companion behind origin/main", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(upstream, "remote.md"), "remote\n");
    git(upstream, "add", "remote.md");
    git(upstream, "commit", "-qm", "remote");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(git(companion, "rev-parse", "HEAD")).toBe(git(companion, "rev-parse", "origin/main"));
    expect(await fs.readFile(path.join(companion, "remote.md"), "utf8")).toBe("remote\n");
  });

  test("uses the configured upstream instead of assuming origin/main", async () => {
    const { companion, upstream } = await makeRepository();
    git(upstream, "checkout", "-qb", "stable");
    await fs.writeFile(path.join(upstream, "stable.md"), "stable base\n");
    git(upstream, "add", "stable.md");
    git(upstream, "commit", "-qm", "stable base");
    git(upstream, "push", "-q", "-u", "origin", "stable");
    git(companion, "fetch", "-q", "origin", "stable");
    git(companion, "branch", "--set-upstream-to=origin/stable", "main");

    await fs.writeFile(path.join(upstream, "stable-update.md"), "from stable\n");
    git(upstream, "add", "stable-update.md");
    git(upstream, "commit", "-qm", "stable update");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(path.join(companion, "stable-update.md"), "utf8")).toBe(
      "from stable\n",
    );
  });

  test("creates a merge commit for divergent artifact commits", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "local.md"), "local\n");
    git(companion, "add", "local.md");
    git(companion, "commit", "-qm", "local");
    await fs.writeFile(path.join(upstream, "remote.md"), "remote\n");
    git(upstream, "add", "remote.md");
    git(upstream, "commit", "-qm", "remote");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(git(companion, "rev-list", "--count", "--merges", "HEAD")).toBe("1");
    expect(await fs.readFile(path.join(companion, "local.md"), "utf8")).toBe("local\n");
    expect(await fs.readFile(path.join(companion, "remote.md"), "utf8")).toBe("remote\n");
  });

  test("preserves unmanaged changes while replacing managed changes and ignored files", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "notes.md"), "local notes\n");
    await fs.writeFile(path.join(companion, "local-untracked.md"), "keep this artifact\n");
    await fs.writeFile(path.join(companion, ".mate", "managed.md"), "local managed\n");
    await fs.writeFile(path.join(companion, ".opencode", "managed.md"), "local opencode\n");
    await fs.writeFile(path.join(companion, ".claude", "managed.md"), "local claude\n");
    await fs.writeFile(path.join(companion, ".agents", "managed.md"), "local agents\n");
    await fs.writeFile(path.join(companion, ".graphify", "managed.md"), "local graphify\n");
    await fs.writeFile(path.join(companion, ".mate", "ignored.local"), "keep me\n");
    await fs.writeFile(path.join(companion, ".graphify", "ignored.local"), "keep graphify\n");
    await fs.writeFile(path.join(upstream, ".mate", "managed.md"), "remote managed\n");
    await fs.writeFile(path.join(upstream, ".opencode", "managed.md"), "remote opencode\n");
    await fs.writeFile(path.join(upstream, ".claude", "managed.md"), "remote claude\n");
    await fs.writeFile(path.join(upstream, ".agents", "managed.md"), "remote agents\n");
    await fs.writeFile(path.join(upstream, ".graphify", "managed.md"), "remote graphify\n");
    git(
      upstream,
      "add",
      ".mate/managed.md",
      ".opencode/managed.md",
      ".claude/managed.md",
      ".agents/managed.md",
      ".graphify/managed.md",
    );
    git(upstream, "commit", "-qm", "managed update");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(path.join(companion, "notes.md"), "utf8")).toBe("local notes\n");
    expect(await fs.readFile(path.join(companion, "local-untracked.md"), "utf8")).toBe(
      "keep this artifact\n",
    );
    expect(await fs.readFile(path.join(companion, ".mate", "managed.md"), "utf8")).toBe(
      "remote managed\n",
    );
    expect(await fs.readFile(path.join(companion, ".opencode", "managed.md"), "utf8")).toBe(
      "remote opencode\n",
    );
    expect(await fs.readFile(path.join(companion, ".claude", "managed.md"), "utf8")).toBe(
      "remote claude\n",
    );
    expect(await fs.readFile(path.join(companion, ".agents", "managed.md"), "utf8")).toBe(
      "remote agents\n",
    );
    expect(await fs.readFile(path.join(companion, ".graphify", "managed.md"), "utf8")).toBe(
      "remote graphify\n",
    );
    expect(await fs.readFile(path.join(companion, ".mate", "ignored.local"), "utf8")).toBe(
      "keep me\n",
    );
    expect(await fs.readFile(path.join(companion, ".graphify", "ignored.local"), "utf8")).toBe(
      "keep graphify\n",
    );
  });

  test("keeps an untracked managed-path file while forcing a tracked one", async () => {
    const { companion, upstream } = await makeRepository();
    const script = path.join(companion, ".agents", "skills", "acme-notes", "scripts", "check.sh");
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, "#!/bin/sh\necho acme\n");
    await fs.writeFile(path.join(companion, ".agents", "managed.md"), "local agents\n");
    await fs.writeFile(path.join(upstream, "remote.md"), "remote\n");
    git(upstream, "add", "remote.md");
    git(upstream, "commit", "-qm", "remote");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(script, "utf8")).toBe("#!/bin/sh\necho acme\n");
    expect(await fs.readFile(path.join(companion, ".agents", "managed.md"), "utf8")).toBe("base\n");
    expect(git(companion, "stash", "list")).toBe("");
  });

  test("keeps a staged new managed-path file staged beside a glob-named tracked file", async () => {
    const { companion } = await makeRepository();
    const skill = path.join(companion, ".claude", "skills", "acme-review", "SKILL.md");
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.writeFile(path.join(path.dirname(skill), "[S]KILL.md"), "tracked\n");
    git(companion, "add", ".");
    git(companion, "commit", "-qm", "glob-named file");
    git(companion, "push", "-q");
    await fs.writeFile(skill, "# acme review\n");
    git(companion, "add", ".claude/skills/acme-review/SKILL.md");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(skill, "utf8")).toBe("# acme review\n");
    expect(git(companion, "diff", "--cached", "--name-only")).toBe(
      ".claude/skills/acme-review/SKILL.md",
    );
  });

  test("keeps an untracked file in the stash when the upstream adds the same path", async () => {
    const { companion, upstream } = await makeRepository();
    const relative = ".claude/skills/acme-review/SKILL.md";
    await fs.mkdir(path.join(companion, ".claude", "skills", "acme-review"), { recursive: true });
    await fs.writeFile(path.join(companion, relative), "local review\n");
    await fs.mkdir(path.join(upstream, ".claude", "skills", "acme-review"), { recursive: true });
    await fs.writeFile(path.join(upstream, relative), "remote review\n");
    git(upstream, "add", relative);
    git(upstream, "commit", "-qm", "remote skill");
    git(upstream, "push", "-q");

    const error = await new CompanionGitSync().sync(companion).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CompanionGitSyncError);
    const { stashRef } = error as CompanionGitSyncError;
    expect(stashRef).toBeTruthy();
    expect(await fs.readFile(path.join(companion, relative), "utf8")).toBe("remote review\n");
    expect(git(companion, "stash", "list", "--format=%H")).toContain(String(stashRef));
    expect(git(companion, "show", `${stashRef}^3:${relative}`)).toBe("local review");
  });

  test("reports unresolved unmanaged conflicts", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "notes.md"), "local\n");
    git(companion, "add", "notes.md");
    git(companion, "commit", "-qm", "local notes");
    await fs.writeFile(path.join(upstream, "notes.md"), "remote\n");
    git(upstream, "add", "notes.md");
    git(upstream, "commit", "-qm", "remote notes");
    git(upstream, "push", "-q");

    await expect(new CompanionGitSync().sync(companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      conflictingPaths: ["notes.md"],
    });
  });

  test("reports conflicts while reapplying unmanaged dirty changes", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "notes.md"), "local dirty\n");
    await fs.writeFile(path.join(upstream, "notes.md"), "remote\n");
    git(upstream, "add", "notes.md");
    git(upstream, "commit", "-qm", "remote notes");
    git(upstream, "push", "-q");

    await expect(new CompanionGitSync().sync(companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      conflictingPaths: ["notes.md"],
    });
  });

  test("drops the preflight stash once local changes are restored", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "scratch.md"), "local dirty\n");
    await fs.writeFile(path.join(upstream, "notes.md"), "remote\n");
    git(upstream, "add", "notes.md");
    git(upstream, "commit", "-qm", "remote notes");
    git(upstream, "push", "-q");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(path.join(companion, "scratch.md"), "utf8")).toBe("local dirty\n");
    expect(git(companion, "stash", "list").trim()).toBe("");
  });

  test("discloses the preflight stash when sync fails after stashing", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "notes.md"), "local dirty\n");
    await fs.writeFile(path.join(upstream, "notes.md"), "remote\n");
    git(upstream, "add", "notes.md");
    git(upstream, "commit", "-qm", "remote notes");
    git(upstream, "push", "-q");

    await expect(new CompanionGitSync().sync(companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      stashRef: expect.stringMatching(/^[0-9a-f]{40}$/),
      message: expect.stringContaining("git stash apply"),
    });
  });

  test("does not mention a stash when failing before one exists", async () => {
    const { companion } = await makeRepository();
    git(companion, "remote", "set-url", "origin", path.join(companion, "missing.git"));

    const rejection = new CompanionGitSync().sync(companion);
    await expect(rejection).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      stashRef: undefined,
    });
    await rejection.catch((error: CompanionGitSyncError) => {
      expect(error.message).not.toContain("git stash apply");
    });
  });

  test("blocks when an unmanaged untracked artifact collides during reapplication", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.writeFile(path.join(companion, "collision.md"), "local artifact\n");
    await fs.writeFile(path.join(upstream, "collision.md"), "remote tracked\n");
    git(upstream, "add", "collision.md");
    git(upstream, "commit", "-qm", "remote collision");
    git(upstream, "push", "-q");

    await expect(new CompanionGitSync().sync(companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
    });
  });

  test("reports unfinished operations and fetch failures", async () => {
    const { companion } = await makeRepository();
    const gitDir = git(companion, "rev-parse", "--git-dir");
    await fs.writeFile(
      path.join(companion, gitDir, "MERGE_HEAD"),
      git(companion, "rev-parse", "HEAD"),
    );
    await expect(new CompanionGitSync().sync(companion)).rejects.toBeInstanceOf(
      CompanionGitSyncError,
    );
    await fs.rm(path.join(companion, gitDir, "MERGE_HEAD"));
    git(companion, "remote", "set-url", "origin", path.join(companion, "missing.git"));
    await expect(new CompanionGitSync().sync(companion)).rejects.toBeInstanceOf(
      CompanionGitSyncError,
    );
  });
});

describe("CompanionGitSync with companion skills", () => {
  async function track(
    companion: string,
    upstream: string,
    files: Record<string, string>,
  ): Promise<void> {
    for (const [relative, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(companion, relative)), { recursive: true });
      await fs.writeFile(path.join(companion, relative), content);
    }
    git(companion, "add", ".");
    git(companion, "commit", "-qm", "track files");
    git(companion, "push", "-q");
    git(upstream, "pull", "-q");
  }

  async function pushUpstream(upstream: string, relative: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(path.join(upstream, relative)), { recursive: true });
    await fs.writeFile(path.join(upstream, relative), content);
    git(upstream, "add", relative);
    git(upstream, "commit", "-qm", "upstream change");
    git(upstream, "push", "-q");
  }

  const review = ".claude/skills/acme-review/SKILL.md";
  const notes = ".agents/skills/acme-notes/SKILL.md";

  test("keeps unstaged and staged companion skill edits while forcing a tracked managed file", async () => {
    const { companion, upstream } = await makeRepository();
    await track(companion, upstream, {
      [review]: "base review\n",
      [notes]: "base notes\n",
      ".opencode/opencode.json": "{}\n",
    });
    await fs.writeFile(path.join(companion, review), "local review\n");
    await fs.writeFile(path.join(companion, notes), "staged notes\n");
    git(companion, "add", notes);
    await fs.writeFile(path.join(companion, ".opencode/opencode.json"), '{"local":true}\n');
    await pushUpstream(upstream, "remote.md", "remote\n");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(path.join(companion, review), "utf8")).toBe("local review\n");
    expect(await fs.readFile(path.join(companion, notes), "utf8")).toBe("staged notes\n");
    expect(git(companion, "diff", "--cached", "--name-only")).toBe(notes);
    expect(await fs.readFile(path.join(companion, ".opencode/opencode.json"), "utf8")).toBe("{}\n");
    expect(git(companion, "stash", "list")).toBe("");
  });

  test("blocks on a merge conflict in a companion skill", async () => {
    const { companion, upstream } = await makeRepository();
    await track(companion, upstream, { [notes]: "base notes\n" });
    await fs.writeFile(path.join(companion, notes), "local notes\n");
    git(companion, "commit", "-qam", "local notes");
    await pushUpstream(upstream, notes, "remote notes\n");

    await expect(new CompanionGitSync().sync(companion)).rejects.toMatchObject({
      name: "CompanionGitSyncError",
      conflictingPaths: [notes],
    });
    expect(await fs.readFile(path.join(companion, notes), "utf8")).not.toBe("remote notes\n");
  });

  test("blocks on an uncommitted companion skill edit that conflicts with the upstream", async () => {
    const { companion, upstream } = await makeRepository();
    await track(companion, upstream, { [review]: "base review\n" });
    await fs.writeFile(path.join(companion, review), "local review\n");
    await pushUpstream(upstream, review, "remote review\n");

    const error = await new CompanionGitSync().sync(companion).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CompanionGitSyncError);
    const { conflictingPaths, stashRef } = error as CompanionGitSyncError;
    expect(conflictingPaths).toContain(review);
    expect(stashRef).toBeTruthy();
    expect(git(companion, "show", `${stashRef}:${review}`)).toBe("local review");
  });

  test("forces a Mate-owned skill name but not a name that only starts with it", async () => {
    const { companion, upstream } = await makeRepository();
    const owned = ".claude/skills/mate-grill-me/SKILL.md";
    const lookalike = ".claude/skills/mate-grill-me-acme/SKILL.md";
    await track(companion, upstream, { [owned]: "base\n", [lookalike]: "base\n" });
    await fs.writeFile(path.join(companion, owned), "local\n");
    await fs.writeFile(path.join(companion, lookalike), "local\n");

    await new CompanionGitSync().sync(companion);

    expect(await fs.readFile(path.join(companion, owned), "utf8")).toBe("base\n");
    expect(await fs.readFile(path.join(companion, lookalike), "utf8")).toBe("local\n");
  });
});

describe("syncCompanionGit", () => {
  async function holdLock(companion: string): Promise<string> {
    const lockPath = companionLockPath(companion);
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, String(process.pid));
    return lockPath;
  }

  test("waits for a held companion lock, says so once, then synchronizes", async () => {
    const { companion, upstream } = await makeRepository();
    await fs.appendFile(path.join(upstream, "notes.md"), "remote\n");
    git(upstream, "commit", "-aqm", "remote");
    git(upstream, "push", "-q");
    const lockPath = await holdLock(companion);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    let released = false;
    setTimeout(() => {
      released = true;
      void fs.rm(lockPath, { force: true });
    }, 300);

    try {
      const result = await syncCompanionGit(companion);

      expect(released).toBe(true);
      expect(result.changed).toBe(true);
      const lines = errors.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((line) => line.includes("waiting"))).toHaveLength(1);
      expect(lines.join("\n")).toContain(companion);
    } finally {
      errors.mockRestore();
    }
    await expect(fs.access(lockPath)).rejects.toThrow();
  });
});

describe("submittedLayouts", () => {
  async function companionWith(capabilities: string, workflow?: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-layouts-"));
    tempRoots.push(dir);
    await fs.mkdir(path.join(dir, ".mate", "config"), { recursive: true });
    await fs.writeFile(path.join(dir, ".mate", "config", "framework.yaml"), capabilities);
    if (workflow) await fs.writeFile(path.join(dir, ".mate", "config", "workflow.yaml"), workflow);
    return dir;
  }

  test("checks the built-in type with the openspec capability", async () => {
    const dir = await companionWith("capabilities:\n  - name: openspec\n");
    expect(await submittedLayouts(dir)).toHaveLength(1);
  });

  test("checks no type for a companion without a workflow", async () => {
    const dir = await companionWith("capabilities:\n  - name: rtk\n");
    expect(await submittedLayouts(dir)).toEqual([]);
  });

  test("checks only the declared type without the openspec capability", async () => {
    const dir = await companionWith(
      "capabilities:\n  - name: rtk\n",
      `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    archive: notes-history/{id}/
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`,
    );
    expect((await submittedLayouts(dir)).map((layout) => layout.archiveRoot)).toEqual([
      "notes-history",
    ]);
  });
});
