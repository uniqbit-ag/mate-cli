import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, test } from "bun:test";

import { prepareWorkspace, type ShellRunner } from "./mate";

const CLI = path.join(import.meta.dirname, "../../mate-cli/src/cli.ts");

test("prepareWorkspace finds its options in the help of this checkout's mate", async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "mate-vscode-help-"));
  const prepared = { workspacePath: path.join(folder, "acme.mate.code-workspace") };
  const run: ShellRunner = async (command, cwd) => {
    if (command !== "mate '--help'") {
      return { code: 0, stdout: JSON.stringify(prepared), stderr: "" };
    }
    const help = spawnSync(process.execPath, [CLI, "--help"], { cwd, encoding: "utf8" });
    return { code: help.status ?? 1, stdout: help.stdout, stderr: help.stderr };
  };
  try {
    expect(await prepareWorkspace(folder, run)).toEqual(prepared);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});
