import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ClaudeExecutableError,
  olderThan,
  pinnedClaudeVersion,
  type ResolveClaudeOptions,
  resolveClaudeExecutable,
} from "./claude-executable";
import { writeExecutable } from "../../../../../test/executable";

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

let versions = 0;

async function claudeReporting(output: string): Promise<string> {
  const file = writeExecutable(bin, "claude", `console.log(${JSON.stringify(output)});\n`);
  // On Windows each version shares one launcher file, so only its time tells them apart.
  versions += 1;
  await fs.utimes(file, versions, versions);
  return file;
}

const resolve = (minimum = "2.1.319") =>
  resolveClaudeExecutable({
    env: { PATH: [path.join(root, "none"), bin].join(path.delimiter) },
    minimum,
  });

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
    await fs.appendFile(file, "\n");
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(file, later, later);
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
  const resolveOnWindows = (options: Partial<ResolveClaudeOptions> = {}) =>
    resolveClaudeExecutable({
      env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      platform: "win32",
      minimum: "2.1.319",
      versionOf: async () => "2.1.319 (Claude Code)",
      ...options,
    });

  async function npmInstall(target: string): Promise<{ shim: string; file: string }> {
    const file = path.join(root, "npm", target);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "");
    const shim = path.join(bin, "claude.cmd");
    await fs.writeFile(shim, "@ECHO off\r\n");
    return { shim, file };
  }

  test("finds claude.exe", async () => {
    const file = path.join(bin, "claude.exe");
    await fs.writeFile(file, "", { mode: 0o755 });
    expect(await resolveOnWindows()).toEqual({ path: file, version: "2.1.319" });
  });

  test("finds an npm claude.cmd through PATHEXT and hands the SDK the program it starts", async () => {
    const { shim, file } = await npmInstall("claude.exe");
    const shims: string[] = [];
    const shimTarget = (seen: string) => {
      shims.push(seen);
      return { command: file, args: [] };
    };
    expect(await resolveOnWindows({ shimTarget })).toEqual({ path: file, version: "2.1.319" });
    expect(shims).toEqual([shim]);
  });

  test("hands the SDK the script an npm shim runs, which it starts with its own runtime", async () => {
    const { file } = await npmInstall("cli.js");
    const shimTarget = () => ({ command: path.join(root, "npm", "node.exe"), args: [file] });
    expect(await resolveOnWindows({ shimTarget })).toEqual({ path: file, version: "2.1.319" });
  });

  test("reads the version through the program the shim starts", async () => {
    const program = writeExecutable(
      path.join(root, "npm"),
      "acme-claude",
      'console.log(`2.1.400 (Claude Code) ${process.argv.slice(2).join(" ")}`);\n',
    );
    await fs.writeFile(path.join(bin, "claude.cmd"), "@ECHO off\r\n");
    const shimTarget = () => ({ command: program, args: [] });
    expect(await resolveOnWindows({ shimTarget, versionOf: undefined })).toEqual({
      path: program,
      version: "2.1.400",
    });
  });

  test("prefers claude.exe to claude.cmd in one folder, in PATHEXT's order", async () => {
    const exe = path.join(bin, "claude.exe");
    await fs.writeFile(exe, "");
    await fs.writeFile(path.join(bin, "claude.cmd"), "@ECHO off\r\n");
    expect(await resolveOnWindows({ shimTarget: () => null })).toEqual({
      path: exe,
      version: "2.1.319",
    });
  });

  test("refuses a claude.cmd that is no npm shim, which needs a shell to start", async () => {
    const shim = path.join(bin, "claude.cmd");
    await fs.writeFile(shim, "@ECHO off\r\nacme.exe %*\r\n");
    const failure = resolveOnWindows({ shimTarget: () => null });
    await expect(failure).rejects.toBeInstanceOf(ClaudeExecutableError);
    await expect(failure).rejects.toThrow(`${shim} is a batch file but no npm command shim`);
  });

  test("names the interpreter an npm shim runs that is on no PATH entry", async () => {
    await npmInstall("cli.js");
    const shimTarget = () => ({ command: "acme-node", args: [path.join(root, "npm", "cli.js")] });
    await expect(resolveOnWindows({ shimTarget })).rejects.toThrow(
      /cannot find acme-node, .* on PATH, so the chat cannot start it/,
    );
  });

  test("skips an extensionless claude and a relative PATH entry", async () => {
    await fs.writeFile(path.join(bin, "claude"), "", { mode: 0o755 });
    await expect(resolveOnWindows()).rejects.toThrow(/not installed: the chat needs `claude`/);
    await fs.mkdir(path.join(root, "relative"));
    await fs.writeFile(path.join(root, "relative", "claude.exe"), "");
    const env = { PATH: `relative;${bin}`, PATHEXT: ".EXE" };
    const previous = process.cwd();
    process.chdir(root);
    try {
      await expect(resolveOnWindows({ env })).rejects.toThrow(/not installed/);
    } finally {
      process.chdir(previous);
    }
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
