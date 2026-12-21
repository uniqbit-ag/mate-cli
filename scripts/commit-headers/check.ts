#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import fs from "node:fs";

export const COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
] as const;

const HEADER = new RegExp(`^(${COMMIT_TYPES.join("|")})(\\([^()\\r\\n]+\\))?!?: \\S`);
const GIT_MERGE = /^Merge /;
const GIT_REVERT = /^Revert "/;
const AUTOSQUASH = /^(fixup|squash|amend)! /;

export type Mode = "commit" | "pull-request";

export type Problem = "not-conventional" | "autosquash";

const FIX: Record<Problem, string> = {
  "not-conventional": [
    "The release changelog leaves out a header that is not Conventional Commits.",
    "Write `<type>(<scope>): <summary>`, such as `fix(cli): keep NO_COLOR output plain`.",
    `Types: ${COMMIT_TYPES.join(", ")}. A ticket such as TAS-39 goes in the scope or the body.`,
  ].join("\n"),
  autosquash:
    "Squash autosquash commits with `git rebase -i --autosquash <base>` before the merge.",
};

const SAID: Record<Problem, string> = {
  "not-conventional": "is not a Conventional Commits header",
  autosquash: "is an autosquash commit",
};

/** Why `header` cannot land on main, or null when it can. */
export function headerProblem(header: string, mode: Mode): Problem | null {
  if (GIT_REVERT.test(header)) return null;
  if (mode === "commit" && GIT_MERGE.test(header)) return null;
  if (AUTOSQUASH.test(header)) {
    return mode === "pull-request"
      ? "autosquash"
      : headerProblem(header.replace(AUTOSQUASH, ""), mode);
  }
  return HEADER.test(header) ? null : "not-conventional";
}

function firstLine(message: string): string {
  return (
    message
      .split(/\r?\n/)
      .find((line) => line.trim() !== "" && !line.startsWith("#"))
      ?.trim() ?? ""
  );
}

function commitsIn(range: string): { sha: string; header: string }[] {
  const log = spawnSync("git", ["log", "--no-merges", "--format=%h%x00%s", range], {
    encoding: "utf8",
  });
  if (log.status !== 0) throw new Error(`git log ${range} failed: ${log.stderr.trim()}`);
  return log.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha = "", header = ""] = line.split("\0");
      return { sha, header };
    });
}

const USAGE = "usage: check.ts --message-file <file> | --range <base>..<head>";

export function run(argv: string[], stderr: (text: string) => void): number {
  const [flag, value] = argv;
  if (!value || (flag !== "--message-file" && flag !== "--range")) {
    stderr(`${USAGE}\n`);
    return 2;
  }
  const commits =
    flag === "--message-file"
      ? [{ sha: "commit", header: firstLine(fs.readFileSync(value, "utf8")) }]
      : commitsIn(value);
  const mode: Mode = flag === "--message-file" ? "commit" : "pull-request";
  const found = new Set<Problem>();
  for (const { sha, header } of commits) {
    const problem = headerProblem(header, mode);
    if (!problem) continue;
    found.add(problem);
    stderr(`${sha} "${header}" ${SAID[problem]}.\n`);
  }
  if (found.size === 0) return 0;
  for (const problem of found) stderr(`${FIX[problem]}\n`);
  if (mode === "pull-request") {
    stderr("Reword with `git rebase -i <base>`, then push with --force-with-lease.\n");
  }
  return 1;
}

if (import.meta.main) {
  process.exitCode = run(process.argv.slice(2), (text) => process.stderr.write(text));
}
