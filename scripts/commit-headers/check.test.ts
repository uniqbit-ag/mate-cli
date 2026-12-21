import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { headerProblem, run } from "./check";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-headers-"));
  tempDirs.push(dir);
  return dir;
}

function capture(argv: string[]): { code: number; err: string } {
  let err = "";
  const code = run(argv, (text) => (err += text));
  return { code, err };
}

describe("headerProblem", () => {
  test.each([
    "TAS-39fixing no color",
    "TAS-41 adding cross-platform integration tests",
    "fixes",
    "small fixes",
    "Adding makefile for easier usage in the terminal",
    "Reject option-like Git refs",
    "feat:missing space",
    "Fix(cli): capitalised type",
    "feature(cli): unknown type",
  ])("refuses %p, which changelog generation drops", (header) => {
    expect(headerProblem(header, "commit")).toBe("not-conventional");
  });

  test.each([
    "fix(test): drop inherited session ids from the isolated test env",
    "refactor: drop narrating comments in the rest of mate-core",
    "feat(TAS-40)!: complete commands in every shell",
    "chore(release): 1.1.0-canary.2",
    'Revert "feat: let a second Mate leave the runtime directory alone"',
    "Merge remote-tracking branch 'origin/main' into feature/acme",
  ])("accepts %p", (header) => {
    expect(headerProblem(header, "commit")).toBeNull();
  });

  test("refuses a pull request commit that only reads like git's merge header", () => {
    expect(headerProblem("Merge duplicate helpers into one", "pull-request")).toBe(
      "not-conventional",
    );
  });

  test("lets an autosquash commit through locally but not into a pull request", () => {
    expect(headerProblem("fixup! fix(cli): keep NO_COLOR output plain", "commit")).toBeNull();
    expect(headerProblem("fixup! TAS-39 fixing no color", "commit")).toBe("not-conventional");
    expect(headerProblem("fixup! fix(cli): keep NO_COLOR output plain", "pull-request")).toBe(
      "autosquash",
    );
  });
});

describe("run", () => {
  test("reads the header of a commit message file past git's comment lines", () => {
    const file = path.join(tempDir(), "COMMIT_EDITMSG");
    fs.writeFileSync(file, "# Please enter the commit message\n\nTAS-39 updating print\n\nbody\n");
    const { code, err } = capture(["--message-file", file]);
    expect(code).toBe(1);
    expect(err).toContain('"TAS-39 updating print"');
  });

  test("the commit-msg hook reads a message file whose path has a space", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const config = Bun.YAML.parse(fs.readFileSync(path.join(root, "lefthook.yml"), "utf8")) as {
      "commit-msg": { commands: { "conventional-header": { run: string } } };
    };
    const file = path.join(tempDir(), "acme worktree", "COMMIT_EDITMSG");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "feat(acme): add the thing\n");
    const command = config["commit-msg"].commands["conventional-header"].run.replace("{1}", file);
    const { status, stderr } = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("names every offending commit of a range and skips merge commits", () => {
    const repo = tempDir();
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "dev@acme.test");
    git("config", "user.name", "Acme Dev");
    git("commit", "-q", "--allow-empty", "-m", "chore: start");
    const base = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "acme");
    git("commit", "-q", "--allow-empty", "-m", "feat(acme): add the thing");
    git("commit", "-q", "--allow-empty", "-m", "TAS-41 fixing line endings");
    git("checkout", "-q", "main");
    git("commit", "-q", "--allow-empty", "-m", "fix: on main");
    git("checkout", "-q", "acme");
    git("merge", "-q", "--no-edit", "main");

    const cwd = process.cwd();
    process.chdir(repo);
    try {
      const { code, err } = capture(["--range", `${base}..acme`]);
      expect(code).toBe(1);
      expect(err).toContain('"TAS-41 fixing line endings"');
      expect(err).not.toContain("add the thing");
      expect(err).not.toContain("Merge");
      expect(err).toContain("`<type>(<scope>): <summary>`");
      expect(err).toContain("git rebase -i");
    } finally {
      process.chdir(cwd);
    }
  });
});
