import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";
import { MATE_ENV } from "../runtime/env-names";
import { contextFilesDisabled, piLaunchEnvironment, upsertContextFile } from "./extension-core";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Every `MATE_*` variable a shell inside a managed session inherits. */
function inheritedSessionVariables(): Record<string, string> {
  return Object.fromEntries(Object.values(MATE_ENV).map((name) => [name, "inherited"]));
}

describe("piLaunchEnvironment", () => {
  test("is the environment itself when mate launched pi with a guidance payload", () => {
    const env = { ...inheritedSessionVariables(), MATE_GUIDANCE_JSON: '{"version":1}' };

    expect(piLaunchEnvironment(env)).toBe(env);
  });

  test("is empty for a nested pi: inherited variables with the masked payload prove nothing", () => {
    for (const payload of ["", "  ", undefined]) {
      const env = { ...inheritedSessionVariables(), MATE_GUIDANCE_JSON: payload };

      expect(piLaunchEnvironment(env)).toEqual({});
    }
  });

  test("is empty without any mate variable", () => {
    expect(piLaunchEnvironment({ PATH: "/usr/bin" })).toEqual({});
  });
});

describe("contextFilesDisabled", () => {
  test("is true when pi runs with --no-context-files or -nc", () => {
    expect(contextFilesDisabled(["pi", "--no-context-files"])).toBe(true);
    expect(contextFilesDisabled(["pi", "-nc", "-p", "hi"])).toBe(true);
  });

  test("is false otherwise", () => {
    expect(contextFilesDisabled(["pi", "-p", "hi"])).toBe(false);
  });
});

describe("upsertContextFile", () => {
  test("adds the file when pi did not load it", () => {
    const files = [{ path: "/work/app/AGENTS.md", content: "app" }];

    upsertContextFile(files, { path: "/work/companion/AGENTS.md", content: "filled" });

    expect(files).toEqual([
      { path: "/work/app/AGENTS.md", content: "app" },
      { path: "/work/companion/AGENTS.md", content: "filled" },
    ]);
  });

  test("replaces the natively loaded copy of the same real path, even spelled through a link", async () => {
    const root = await createTempDir("pi-context-file-");
    tempRoots.push(root);
    const real = path.join(root, "companion");
    await fs.mkdir(real);
    await fs.writeFile(path.join(real, "AGENTS.md"), "raw $MATE_REPO_PATH");
    const link = path.join(root, "link");
    await fs.symlink(real, link, "dir");
    const files = [
      { path: path.join(link, "AGENTS.md"), content: "raw $MATE_REPO_PATH" },
      { path: "/elsewhere/AGENTS.md", content: "other" },
    ];

    upsertContextFile(files, { path: path.join(real, "AGENTS.md"), content: "filled" });

    expect(files).toEqual([
      { path: path.join(real, "AGENTS.md"), content: "filled" },
      { path: "/elsewhere/AGENTS.md", content: "other" },
    ]);
  });

  test("a second upsert leaves one entry", () => {
    const files: { path: string; content: string }[] = [];

    upsertContextFile(files, { path: "/work/companion/AGENTS.md", content: "one" });
    upsertContextFile(files, { path: "/work/companion/AGENTS.md", content: "two" });

    expect(files).toEqual([{ path: "/work/companion/AGENTS.md", content: "two" }]);
  });
});
