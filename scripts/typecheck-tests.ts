#!/usr/bin/env bun
// The root `typecheck` excludes tests, where main still has type errors; `--all` checks them all.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const TESTS =
  /^(apps\/mate-cli\/src|packages\/mate-core\/(src|opencode-plugin|pi-extension))\/.*\.test\.tsx?$/;
const TEMPLATES = /^packages\/mate-core\/src\/templates\//;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);

const withoutExtension = (file: string) => file.replace(/\.(d\.)?m?[jt]sx?$/, "");

/** The repository-relative modules `file` imports by relative path. */
function relativeImports(file: string): string[] {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  return [...source.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)].map((match) =>
    withoutExtension(path.posix.join(path.posix.dirname(file), match[1]!)),
  );
}

const tests = git("ls-files", "--cached", "--others", "--exclude-standard").filter(
  (file) => TESTS.test(file) && !TEMPLATES.test(file) && fs.existsSync(path.join(root, file)),
);

/** Test files the branch changes, and those that import a module it changes. */
function affectedTests(): string[] {
  const base = git("merge-base", "origin/main", "HEAD")[0]!;
  const changed = new Set([
    ...git("diff", "--name-only", "--diff-filter=d", base),
    ...git("ls-files", "--others", "--exclude-standard"),
  ]);
  const modules = new Set([...changed].map(withoutExtension));
  return tests.filter(
    (file) => changed.has(file) || relativeImports(file).some((module) => modules.has(module)),
  );
}

const named = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const files = named.length > 0 ? named : process.argv.includes("--all") ? tests : affectedTests();
if (files.length === 0) {
  console.log("typecheck:tests: no affected test files");
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mate-typecheck-tests-"));
try {
  const config = path.join(dir, "tsconfig.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      extends: path.join(root, "tsconfig.json"),
      compilerOptions: { types: ["node", "bun"] },
      include: [],
      files: files.map((file) => path.join(root, file)),
    }),
  );
  console.log(`typecheck:tests: ${files.length} test file(s)`);
  const result = spawnSync("bunx", ["tsc", "--noEmit", "-p", config], {
    cwd: root,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
