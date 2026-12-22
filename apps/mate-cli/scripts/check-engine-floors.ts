#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import path from "node:path";

const SOURCES = ["packages/mate-core/src/*.ts", ":(exclude)*.test.ts"];
const RELEASE = /^\d+\.\d+\.\d+(?:-canary\.\d+)?$/;
const CALL = /(?:const (\w+) =\s*)?engineFloor\(\s*([^)]*?),?\s*\)/g;

function git(root: string, args: string[], accepted: readonly number[] = [0]): string {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (run.status === null || !accepted.includes(run.status)) {
    throw new Error(`git ${args[0]} failed: ${run.stderr || run.error}`);
  }
  return run.stdout;
}

/** The files of `ref`, or of the working tree without one, that hold `text`. */
function filesWith(root: string, text: string, ref?: string): string[] {
  const found = git(
    root,
    ["grep", "-lF", "-e", text, ...(ref ? [ref] : ["--untracked"]), "--", ...SOURCES],
    [0, 1],
  );
  return found.split("\n").filter(Boolean);
}

/**
 * Why a floor in the sources at `root` is wrong. The first release at or above a floor must
 * hold the floor's constant, with any value; otherwise it went out without the feature and
 * `engines.mate` still admits it. A floor above every release is the next one and passes.
 */
export async function engineFloorProblems(root: string): Promise<string[]> {
  const releases = git(root, ["tag", "--list"])
    .split("\n")
    .filter((tag) => RELEASE.test(tag))
    .toSorted((a, b) => Bun.semver.order(a, b));
  const latest = releases.at(-1);
  if (!latest) return ["No release tags here. Run `git fetch --tags`, then check again."];

  const problems: string[] = [];
  let floors = 0;
  for (const file of filesWith(root, "engineFloor(")) {
    const text = await Bun.file(path.join(root, file)).text();
    for (const [call, name, argument = ""] of text.matchAll(CALL)) {
      floors += 1;
      const version = /^"([^"]+)"$/.exec(argument)?.[1];
      if (!name || !version || !RELEASE.test(version)) {
        problems.push(
          `${file}: write ${call} as \`const ACME_VERSION = engineFloor("${latest}")\`, with a release as a string literal.`,
        );
        continue;
      }
      const first = releases.find((tag) => Bun.semver.order(tag, version) >= 0);
      if (!first || filesWith(root, `const ${name} =`, first).length > 0) continue;
      problems.push(
        `${file}: ${name} admits ${first}, which was released without ${name} and so without its feature. ` +
          `Name the first release that has it; for a feature not released yet, the one after ${latest}.`,
      );
    }
  }
  if (floors === 0) problems.push("Found no engineFloor() call in packages/mate-core/src.");
  return problems;
}

if (import.meta.main) {
  const problems = await engineFloorProblems(path.resolve(import.meta.dirname, "../../.."));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
}
