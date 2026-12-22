import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import { engineFloorProblems } from "./check-engine-floors";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-floors-"));
  roots.push(root);
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (run.status !== 0) throw new Error(run.stderr);
  };
  git("init", "-q");
  git("config", "user.email", "dev@acme.test");
  git("config", "user.name", "Acme Dev");
  const write = (source: string) => {
    const file = path.join(root, "packages/mate-core/src/lib/acme.ts");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  };
  const release = (version: string, source: string) => {
    write(source);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", `chore(release): ${version}`);
    git("tag", version);
  };
  return { root, write, release };
}

const floor = (version: string) =>
  `export const ACME_VERSION = engineFloor(${JSON.stringify(version)});\n`;

describe("engineFloorProblems", () => {
  test("refuses a floor whose release went out before the feature merged", async () => {
    const { root, write, release } = repository();
    release("1.0.2-canary.9", "export {};\n");
    release("1.0.2-canary.10", "export {};\n");
    write(floor("1.0.2-canary.10"));

    const problems = await engineFloorProblems(root);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("ACME_VERSION admits 1.0.2-canary.10");
    expect(problems[0]).toContain("the one after 1.0.2-canary.10");
  });

  test("refuses a skipped number when the next release lacks the feature", async () => {
    const { root, write, release } = repository();
    release("1.1.0-canary.0", "export {};\n");
    write(floor("1.0.2-canary.11"));

    expect((await engineFloorProblems(root))[0]).toContain("ACME_VERSION admits 1.1.0-canary.0");
  });

  test("accepts the next release, and a floor corrected to the release that has the feature", async () => {
    const { root, write, release } = repository();
    release("1.0.2-canary.3", "export {};\n");
    write(floor("1.0.2-canary.4"));
    expect(await engineFloorProblems(root)).toEqual([]);

    release("1.0.2-canary.4", floor("1.0.2-canary.3"));
    write(floor("1.0.2-canary.4"));
    expect(await engineFloorProblems(root)).toEqual([]);
  });

  test("refuses a floor it cannot read and a clone without release tags", async () => {
    const { root, write, release } = repository();
    write(floor("1.0.2-canary.4"));
    expect((await engineFloorProblems(root))[0]).toContain("git fetch --tags");

    release("1.0.2-canary.4", "export const ACME_VERSION = engineFloor(NEXT);\n");
    expect((await engineFloorProblems(root))[0]).toContain("as a string literal");
  });
});
