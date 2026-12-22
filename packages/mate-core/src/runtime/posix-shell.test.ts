import { spawnSync } from "node:child_process";

import { describe, expect, test } from "bun:test";

import { posixShell } from "./posix-shell";

describe("posixShell", () => {
  test("is Git's own shell on Windows, found from where Git keeps its programs", () => {
    const shell = "C:\\Program Files\\Git\\bin\\sh.exe";
    const execPath = () => "C:/Program Files/Git/mingw64/libexec/git-core\n";
    expect(posixShell("win32", execPath, (file) => file === shell)).toBe(shell);
  });

  test("falls back to PATH without Git", () => {
    const missing = () => {
      throw new Error("ENOENT");
    };
    expect(posixShell("win32", missing, () => false)).toBe("sh");
    expect(posixShell("linux")).toBe("sh");
  });

  test("runs a command line with its arguments here", () => {
    const run = spawnSync(posixShell(), ["-c", 'printf %s "$1"', "sh", "acme change"], {
      encoding: "utf8",
    });
    expect(run.stdout).toBe("acme change");
  });
});
