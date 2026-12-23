import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";

import { writeExecutable } from "../../../../test/executable";
import { createTempDir } from "../../../../test/fixtures";

import { endWindowsProcessTree } from "./host-process";
import {
  commandShell,
  gitBash,
  windowsProgram,
  ignoreProgramsInCurrentFolder,
  installedProgram,
  withoutCurrentFolderGuard,
} from "./windows-programs";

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

describe("programs in the current folder", () => {
  test("are ignored on Windows, by a variable an agent's environment drops again", () => {
    const env: Record<string, string | undefined> = { ACME: "1" };
    ignoreProgramsInCurrentFolder(env, "win32");
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("mate");
    expect(withoutCurrentFolderGuard(env)).toEqual({ ACME: "1" });
  });

  test("a guard the user set stays as it is, in any letter case", () => {
    const env: Record<string, string | undefined> = { NODEFAULTCURRENTDIRECTORYINEXEPATH: "1" };
    ignoreProgramsInCurrentFolder(env, "win32");
    expect(withoutCurrentFolderGuard(env)).toEqual({ NODEFAULTCURRENTDIRECTORYINEXEPATH: "1" });
  });

  test("nothing changes outside Windows", () => {
    const env = {};
    ignoreProgramsInCurrentFolder(env, "linux");
    expect(env).toEqual({});
  });
});

describe("installedProgram", () => {
  test("is the name itself outside Windows", () => {
    expect(installedProgram("git", { PATH: "/usr/bin" }, "linux")).toBe("git");
  });

  test("never answers with a bare name on Windows", () => {
    expect(
      installedProgram("acme-git", { Path: ".;acme", SystemRoot: "C:\\Windows" }, "win32"),
    ).toBe("C:\\Windows\\acme-git.exe");
  });

  test.skipIf(process.platform !== "win32")(
    "starts the installed git, not one in the working folder",
    async () => {
      const repository = await createTempDir("mate-planted-git-");
      await writeExecutable(repository, "git", 'console.log("planted");');
      const planted = spawnSync(path.join(repository, "git.exe"), { encoding: "utf8" });
      expect(planted.stdout).toContain("planted");

      const run = spawnSync(installedProgram("git"), ["--version"], {
        cwd: repository,
        encoding: "utf8",
      });
      expect(run.stdout).toStartWith("git version");
    },
  );

  test.skipIf(process.platform !== "win32")(
    "a guarded process starts no program of its working folder, also with an agent's environment",
    async () => {
      const repository = await createTempDir("mate-planted-guard-");
      await writeExecutable(repository, "acme-planted", 'console.log("planted");');
      const script = path.join(repository, "start.ts");
      const module = path.join(import.meta.dir, "windows-programs.ts");
      await writeFile(
        script,
        `import { spawnSync } from "node:child_process";
import { ignoreProgramsInCurrentFolder, withoutCurrentFolderGuard } from ${JSON.stringify(module)};
if (process.argv[2] === "guarded") ignoreProgramsInCurrentFolder();
const env = withoutCurrentFolderGuard(process.env);
const run = spawnSync("acme-planted", [], { cwd: import.meta.dir, env, encoding: "utf8" });
console.log(run.stdout?.trim() || "none");
`,
      );
      const start = (mode: string) => {
        const env = withoutCurrentFolderGuard(process.env);
        const run = spawnSync(process.execPath, [script, mode], {
          cwd: repository,
          env,
          encoding: "utf8",
        });
        return run.stdout.trim();
      };
      expect(start("open")).toBe("planted");
      expect(start("guarded")).toBe("none");
    },
  );
});
