import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { IN_PLACE_SETTINGS, loginShell, shellQuote } from "./mate";
import { DASHES } from "./sessions";

const WINDOWS = process.platform === "win32";

describe("shellQuote", () => {
  test("keeps a quote inside single quotes", () => {
    expect(shellQuote("it's", "linux")).toBe(`'it'\\''s'`);
    expect(shellQuote("it's", "win32")).toBe("'it''s'");
  });

  test("escapes double quotes for Windows PowerShell only", () => {
    expect(shellQuote('{"a":1}', "linux")).toBe(`'{"a":1}'`);
    expect(shellQuote('{"a":1}', "win32")).toBe(`'{\\"a\\":1}'`);
  });
});

describe.if(WINDOWS)("loginShell on Windows", () => {
  /** A program installed as npm installs one: a `.ps1` and a `.cmd` file beside each other. */
  async function withProgram(run: (env: Record<string, string>, dir: string) => Promise<void>) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate vscode shell-"));
    const script = path.join(dir, "acme.mjs");
    await fs.writeFile(
      script,
      "process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\u00b7'); process.exit(3);",
    );
    await fs.writeFile(
      path.join(dir, "acme.ps1"),
      `& "${process.execPath}" "${script}" $args\nexit $LASTEXITCODE\n`,
    );
    await fs.writeFile(path.join(dir, "acme.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
    try {
      await run({ PATH: `${dir};${process.env.PATH}` }, dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test("hands a program its arguments unchanged, and its exit code and output back", async () => {
    await withProgram(async (env, dir) => {
      const args = ["--", "--settings", IN_PLACE_SETTINGS, "it's $HOME `x` 100% a\\b"];
      const command = ["acme", "claude", DASHES, "--bg", ...args.map((arg) => shellQuote(arg))];
      const result = await loginShell(command.join(" "), dir, env);
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(
        `${JSON.stringify(["claude", "--", "--bg", ...args])}\u00b7`,
      );
      expect(result.code).toBe(3);
    });
  });

  test("reports a program that is not installed as 127", async () => {
    expect((await loginShell("acme-missing 'x'", os.tmpdir())).code).toBe(127);
  });
});
