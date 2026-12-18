import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import { writeExecutable } from "../../../test/executable";
import { createTempDir } from "../../../test/fixtures";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("the written program runs through PATH with its arguments", async () => {
  const dir = await createTempDir("acme-executable-");
  dirs.push(dir);
  writeExecutable(dir, "acme", "console.log(JSON.stringify(process.argv.slice(2)));\n");

  const result = spawnSync("acme", ["one", "two words"], {
    encoding: "utf8",
    env: { ...process.env, PATH: [dir, process.env.PATH].join(path.delimiter) },
    shell: process.platform === "win32",
  });

  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(["one", "two words"]);
});
