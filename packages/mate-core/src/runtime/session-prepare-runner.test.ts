import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir, overrideEnv } from "../../../../test/fixtures";
import { hiddenPrepareSync, spawnPrepareRunner } from "./session-prepare-runner";
import { writeExecutable } from "../../../../test/executable";

const roots: string[] = [];
let restoreEnv: (() => void) | undefined;

afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("the launcher sees no agent session id, so a failed prepare is not agent friction", async () => {
  const root = await createTempDir("mate-prepare-runner-");
  roots.push(root);
  const launcher = writeExecutable(
    root,
    "mate",
    "console.log(JSON.stringify({ ok: true, warnings: [`${process.env.CLAUDE_CODE_SESSION_ID ?? 'unset'} ${process.env.OPENCODE_SESSION_ID ?? 'unset'}`] }));\n",
  );
  restoreEnv = overrideEnv({ CLAUDE_CODE_SESSION_ID: "s-claude", OPENCODE_SESSION_ID: "s-oc" });

  const run = await spawnPrepareRunner(launcher, root)({ sync: false });

  expect(run.notes).toEqual(["unset unset"]);
});

describe("hiddenPrepareSync", () => {
  const bin = "C:\\Users\\Acme Corp\\.mate\\runtime\\bin\\mate.cmd";

  test("starts the launcher detached, through PowerShell, in a hidden console", () => {
    const start = hiddenPrepareSync(bin, "C:\\work\\my repo", { SystemRoot: "D:\\Windows" });

    expect(start.command).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(start.args.at(-1)).toContain("Start-Process -FilePath $file");
    expect(start.args.at(-1)).toContain("-WindowStyle Hidden");
    expect(start.options).toMatchObject({
      cwd: "C:\\work\\my repo",
      detached: true,
      windowsHide: true,
      windowsVerbatimArguments: false,
    });
    expect(start.options.env.MATE_HIDDEN_START_FILE).toBe(bin);
    expect(start.options.env.MATE_HIDDEN_START_ARGUMENTS).toBe(
      'session prepare --repo "C:\\work\\my repo" --json --sync',
    );
  });

  test("refuses an argument cmd.exe would expand when it runs the launcher", () => {
    expect(() => hiddenPrepareSync(bin, "C:\\work\\100%PATH%", {})).toThrow("through cmd.exe");
  });
});
