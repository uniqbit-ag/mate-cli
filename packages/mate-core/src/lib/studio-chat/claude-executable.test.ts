import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ClaudeExecutableError,
  olderThan,
  pinnedClaudeVersion,
  resolveClaudeExecutable,
} from "./claude-executable";

let root: string;
let bin: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mate-claude-executable-")));
  bin = path.join(root, "bin");
  await fs.mkdir(bin);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function claudeReporting(output: string): Promise<string> {
  const file = path.join(bin, "claude");
  await fs.writeFile(file, `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
  return file;
}

const resolve = (minimum = "2.1.319") =>
  resolveClaudeExecutable({ env: { PATH: `${path.join(root, "none")}:${bin}` }, minimum });

describe("resolveClaudeExecutable", () => {
  test("a missing claude names the minimum version", async () => {
    const failure = resolve();
    await expect(failure).rejects.toBeInstanceOf(ClaudeExecutableError);
    await expect(failure).rejects.toThrow(
      /Claude Code is not installed: the chat needs `claude` 2\.1\.319 or later on PATH/,
    );
  });

  test("skips a claude that is not executable", async () => {
    await fs.writeFile(path.join(bin, "claude"), "", { mode: 0o644 });
    await expect(resolve()).rejects.toThrow(/not installed/);
  });

  test("a claude that reports no version is refused", async () => {
    const file = await claudeReporting("acme");
    await expect(resolve()).rejects.toThrow(`${file} --version reported no version`);
  });

  test("an older claude names the version found and the minimum", async () => {
    await claudeReporting("2.1.290 (Claude Code)");
    await expect(resolve()).rejects.toThrow(
      "Claude Code 2.1.290 is too old: the chat needs 2.1.319 or later.",
    );
  });

  test("an equal or newer claude resolves to its path", async () => {
    const file = await claudeReporting("2.1.319 (Claude Code)");
    expect(await resolve()).toEqual({ path: file, version: "2.1.319" });
    await claudeReporting("2.10.0 (Claude Code)");
    expect(await resolve()).toEqual({ path: file, version: "2.10.0" });
  });

  test("reads the version once until the claude file changes", async () => {
    let runs = 0;
    const versionOf = async () => {
      runs += 1;
      return "2.1.319 (Claude Code)";
    };
    const env = { PATH: bin };
    const file = await claudeReporting("unused");
    for (let turn = 0; turn < 3; turn += 1) {
      expect(await resolveClaudeExecutable({ env, minimum: "2.1.319", versionOf })).toEqual({
        path: file,
        version: "2.1.319",
      });
    }
    expect(runs).toBe(1);
    await fs.writeFile(file, "#!/bin/sh\necho updated\n", { mode: 0o755 });
    await resolveClaudeExecutable({ env, minimum: "2.1.319", versionOf });
    expect(runs).toBe(2);
  });

  test("defaults the minimum to the harness's pinned Claude Code", async () => {
    const pin = await pinnedClaudeVersion();
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    await claudeReporting("0.0.1 (Claude Code)");
    await expect(resolveClaudeExecutable({ env: { PATH: bin } })).rejects.toThrow(
      `the chat needs ${pin} or later`,
    );
  });
});

describe("on Windows", () => {
  const versionOf = async () => "2.1.319 (Claude Code)";
  const resolveOnWindows = (PATHEXT?: string) =>
    resolveClaudeExecutable({
      env: { PATH: `${path.join(root, "none")}${path.delimiter}${bin}`, PATHEXT },
      platform: "win32",
      minimum: "2.1.319",
      versionOf,
    });

  test("finds claude.exe", async () => {
    const file = path.join(bin, "claude.exe");
    await fs.writeFile(file, "", { mode: 0o755 });
    expect(await resolveOnWindows()).toEqual({ path: file, version: "2.1.319" });
    expect(await resolveOnWindows(".COM;.EXE;.BAT;.CMD")).toEqual({
      path: file,
      version: "2.1.319",
    });
  });

  test("does not run claude.cmd or an extensionless claude", async () => {
    await fs.writeFile(path.join(bin, "claude.cmd"), "", { mode: 0o755 });
    await fs.writeFile(path.join(bin, "claude"), "", { mode: 0o755 });
    await expect(resolveOnWindows()).rejects.toThrow(/not installed/);
  });

  test("finds no claude.exe when PATHEXT leaves out .exe", async () => {
    await fs.writeFile(path.join(bin, "claude.exe"), "", { mode: 0o755 });
    await expect(resolveOnWindows(".CMD")).rejects.toThrow(/not installed/);
  });
});

test("elsewhere only a file named claude is found", async () => {
  await fs.writeFile(path.join(bin, "claude.exe"), "", { mode: 0o755 });
  await expect(
    resolveClaudeExecutable({ env: { PATH: bin }, platform: "linux", minimum: "2.1.319" }),
  ).rejects.toThrow(/not installed/);
});

test("olderThan compares versions numerically", () => {
  expect(olderThan("2.1.9", "2.1.10")).toBe(true);
  expect(olderThan("2.1.10", "2.1.9")).toBe(false);
  expect(olderThan("2.1.319", "2.1.319")).toBe(false);
  expect(olderThan("1.99.99", "2.0.0")).toBe(true);
});
