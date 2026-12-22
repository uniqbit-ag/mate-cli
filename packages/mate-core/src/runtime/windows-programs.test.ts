import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";

import { endWindowsProcessTree } from "./host-process";
import { commandShell, gitBash, windowsProgram } from "./windows-programs";

describe("windowsProgram", () => {
  test("names the program inside the Windows folder", () => {
    expect(windowsProgram("System32\\taskkill.exe", { SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\taskkill.exe",
    );
    expect(windowsProgram("System32\\taskkill.exe", { SYSTEMROOT: "D:\\WINDOWS" })).toBe(
      "D:\\WINDOWS\\System32\\taskkill.exe",
    );
    expect(windowsProgram("System32\\taskkill.exe", { windir: "E:\\Windows" })).toBe(
      "E:\\Windows\\System32\\taskkill.exe",
    );
  });

  test("ignores a relative Windows folder", () => {
    expect(windowsProgram("System32\\taskkill.exe", { SystemRoot: "acme" })).toBe(
      "C:\\Windows\\System32\\taskkill.exe",
    );
  });

  test("taskkill ends a process tree by its full path", () => {
    const calls: unknown[][] = [];
    endWindowsProcessTree(42, ((...args: unknown[]) => {
      calls.push(args);
    }) as never);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatch(/^[A-Z]:\\.+\\System32\\taskkill\.exe$/i);
    expect(calls[0]![1]).toEqual(["/pid", "42", "/T", "/F"]);
  });
});

describe("commandShell", () => {
  test("is %ComSpec% when it is a full path", () => {
    expect(commandShell({ ComSpec: "D:\\Windows\\system32\\cmd.exe" })).toBe(
      "D:\\Windows\\system32\\cmd.exe",
    );
  });

  test("is System32's cmd.exe otherwise", () => {
    expect(commandShell({ ComSpec: "cmd.exe", SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\cmd.exe",
    );
  });
});

describe("gitBash", () => {
  test.each([
    ["cmd", ["..", "bin", "bash.exe"]],
    ["bin", ["bash.exe"]],
    [path.join("mingw64", "bin"), ["..", "..", "bin", "bash.exe"]],
  ])("finds the bash of Git for Windows from git in %s", async (gitFolder, bash) => {
    const root = await createTempDir("acme-git-");
    try {
      const folder = path.join(root, "Git", gitFolder);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "git.exe"), "");
      const expected = path.win32.join(folder, ...bash);
      const env = { PATH: [path.join(root, "System32"), folder].join(";") };

      expect(gitBash(env, (file) => file === expected)).toBe(expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("finds none without git on an absolute PATH entry, never WSL's bash", () => {
    expect(gitBash({ PATH: "acme;." }, () => true)).toBeUndefined();
  });
});
