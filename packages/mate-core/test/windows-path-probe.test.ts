import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test } from "bun:test";

import { checkoutCommonDir, readGitLayout, sameClone } from "../src/runtime/git-layout";

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=acme", "-c", "user.email=acme@example.com", ...args],
    {
      encoding: "utf8",
    },
  ).trim();

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (error) {
    return `unreadable: ${(error as Error).message}`;
  }
};

test.skipIf(process.platform !== "win32")("reports how a worktree's paths read on Windows", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acme-probe-"));
  const main = path.join(root, "acme");
  const worktree = path.join(root, "acme-fix");
  fs.mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", "-b", "acme-fix", worktree);

  const facts = {
    tmpdir: os.tmpdir(),
    root,
    realpathSync: fs.realpathSync(root),
    realpathSyncNative: fs.realpathSync.native(root),
    worktreeDotGit: read(path.join(worktree, ".git")),
    gitdirFile: read(path.join(main, ".git", "worktrees", "acme-fix", "gitdir")),
    worktreeList: git(main, "worktree", "list", "--porcelain"),
    layoutMain: readGitLayout(main),
    layoutWorktree: readGitLayout(worktree),
    commonDirMain: checkoutCommonDir(main),
    commonDirWorktree: checkoutCommonDir(worktree),
    sameClone: sameClone(main, worktree),
  };
  const text = JSON.stringify(facts, null, 2).replaceAll("%", "%25").replaceAll("\n", "%0A");
  process.stdout.write(`::notice title=Windows path probe::${text}\n`);
  fs.rmSync(root, { recursive: true, force: true });
  expect(true).toBe(true);
});
