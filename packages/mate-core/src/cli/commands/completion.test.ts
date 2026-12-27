import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { createTempDir } from "../../../../../test/fixtures";
import { completionScript } from "../completion/scripts";
import { channels } from "../print";
import { runCompletionCommand, type CompletionDeps } from "./completion";

let home: string;
let out: string[];
let err: string[];
const spies: { mockRestore: () => void }[] = [];

beforeEach(async () => {
  home = await createTempDir("acme-home-");
  out = [];
  err = [];
  spies.push(
    spyOn(channels, "out").mockImplementation((text) => void out.push(text)),
    spyOn(channels, "err").mockImplementation((text) => void err.push(text)),
  );
});

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  await fs.rm(home, { recursive: true, force: true });
});

function acmeDeps(overrides: Partial<CompletionDeps> = {}): CompletionDeps {
  return {
    platform: "linux",
    env: { SHELL: "/bin/zsh" },
    home,
    find: () => undefined,
    ask: () => null,
    ...overrides,
  };
}

const inHome = (...names: string[]) => path.join(home, ...names);
const read = (...names: string[]) => fs.readFile(inHome(...names), "utf8");
const exists = (...names: string[]) => Bun.file(inHome(...names)).exists();
const exitCode = () => process.exitCode ?? 0;

async function seed(content: string | Buffer, ...names: string[]): Promise<void> {
  await fs.mkdir(path.dirname(inHome(...names)), { recursive: true });
  await fs.writeFile(inHome(...names), content);
}

/** A PowerShell for each of `profiles`: its command name, profile file and execution policy. */
function powershells(
  profiles: Record<string, { file: string; home?: string; policy?: string }>,
): Pick<CompletionDeps, "find" | "ask"> {
  const nameOf = (command: string) => path.basename(command).replace(".exe", "");
  return {
    find: (command) => (profiles[nameOf(command)] ? `/acme/${command}` : undefined),
    ask: (command) => {
      const profile = profiles[nameOf(command)]!;
      return `${profile.file}\r\n${profile.home ?? home}\r\n${profile.policy ?? "RemoteSigned"}\r\n`;
    },
  };
}

describe("choosing the shell", () => {
  test("takes the login shell and names it", async () => {
    await runCompletionCommand("install", [], acmeDeps());
    expect(out.join("\n")).toContain("Installed completion for zsh.");
    expect(out.join("\n")).toContain(inHome(".zshrc"));
  });

  test("a shell that is named wins over the login shell", async () => {
    await runCompletionCommand("install", ["bash"], acmeDeps());
    expect(await exists(".bashrc")).toBe(true);
    expect(await exists(".zshrc")).toBe(false);
  });

  test("reads the Windows path that Git Bash sets", async () => {
    const env = { SHELL: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" };
    await runCompletionCommand("install", [], acmeDeps({ platform: "win32", env }));
    expect(await exists(".bashrc")).toBe(true);
  });

  test("is PowerShell on Windows without SHELL", async () => {
    const shells = powershells({ powershell: { file: inHome("profile.ps1") } });
    await runCompletionCommand("install", [], acmeDeps({ platform: "win32", env: {}, ...shells }));
    expect(await exists("profile.ps1")).toBe(true);
  });

  test.each([
    [["sh"], "/bin/zsh", "sh has no programmable completion."],
    [[], "/bin/sh", "sh has no programmable completion."],
    [[], "/usr/bin/nu", "Unsupported shell: nu"],
    [["tcsh"], "/bin/zsh", "Unsupported shell: tcsh"],
    [[], undefined, "mate cannot tell which shell you use."],
    [["powershell"], "/bin/zsh", "PowerShell is not on PATH."],
  ])("refuses %p with the login shell %p", async (argv, shell, message) => {
    await runCompletionCommand("install", argv, acmeDeps({ env: { SHELL: shell } }));
    expect(err[0]).toStartWith(`mate: ${message}`);
    expect(err[0]).toContain("bash, zsh, fish, powershell");
    expect(exitCode()).toBe(1);
    expect(await fs.readdir(home)).toEqual([]);
  });

  test("refuses a second shell before it writes anything", async () => {
    const run = runCompletionCommand(
      "install",
      ["bash", "zsh"],
      acmeDeps({ env: { SHELL: "/bin/zsh" } }),
    );
    await expect(run).rejects.toThrow("Unexpected argument: zsh");
    expect(await fs.readdir(home)).toEqual([]);
  });
});

describe("choosing the startup file", () => {
  test("zsh names its own configuration folder", async () => {
    const ask = () => `loading acme\n${inHome("zdot")}\n`;
    await runCompletionCommand("install", ["zsh"], acmeDeps({ ask }));
    expect(await read("zdot", ".zshrc")).toContain("/completions/mate.zsh");
  });

  test("zsh that cannot answer falls back to ZDOTDIR", async () => {
    await runCompletionCommand("install", ["zsh"], acmeDeps({ env: { ZDOTDIR: inHome("zdot") } }));
    expect(await exists("zdot", ".zshrc")).toBe(true);
  });

  test.each([
    [[], ".bash_profile"],
    [[".profile"], ".profile"],
    [[".profile", ".bash_login"], ".bash_login"],
    [[".profile", ".bash_profile", ".bashrc"], ".bash_profile"],
  ])("bash on macOS with %p uses %s", async (existing, chosen) => {
    for (const name of existing) await seed("export ACME=1\n", name);
    await runCompletionCommand("install", ["bash"], acmeDeps({ platform: "darwin" }));
    expect(await read(chosen)).toContain("/completions/mate.bash");
    for (const name of existing.filter((other) => other !== chosen)) {
      expect(await read(name)).toBe("export ACME=1\n");
    }
  });

  test("bash keeps the file that already has the block", async () => {
    const deps = acmeDeps({ platform: "darwin" });
    await seed("export ACME=1\n", ".profile");
    await runCompletionCommand("install", ["bash"], deps);
    await seed("export ACME=2\n", ".bash_profile");
    await runCompletionCommand("install", ["bash"], deps);
    expect(await read(".bash_profile")).toBe("export ACME=2\n");
    expect(out.join("\n")).toContain("Completion for bash is already installed.");
  });

  test("an unrelated file in another encoding does not matter", async () => {
    await seed(Buffer.from("# acm\xe9\n", "latin1"), ".profile");
    await runCompletionCommand("install", ["bash"], acmeDeps());
    expect(await exists(".bashrc")).toBe(true);
    expect(exitCode()).toBe(0);
  });

  test("fish has a file of its own", async () => {
    await runCompletionCommand("install", ["fish"], acmeDeps());
    expect(await read(".config", "fish", "completions", "mate.fish")).toContain(
      `source "$HOME/.mate/runtime/completions/mate.fish"`,
    );
    const env = { XDG_CONFIG_HOME: inHome("xdg") };
    await runCompletionCommand("install", ["fish"], acmeDeps({ env }));
    expect(await exists("xdg", "fish", "completions", "mate.fish")).toBe(true);
  });

  test("both PowerShell versions get the block in their own profile", async () => {
    const shells = powershells({
      pwsh: { file: inHome("7", "profile.ps1") },
      powershell: { file: inHome("5", "profile.ps1") },
    });
    await runCompletionCommand("install", ["pwsh"], acmeDeps({ platform: "win32", ...shells }));
    for (const version of ["5", "7"]) {
      expect(await read(version, "profile.ps1")).toContain(
        `"$HOME/.mate/runtime/completions/mate.ps1"`,
      );
    }
    expect(err).toEqual([]);
  });

  test("a PowerShell with another home folder gets the whole path", async () => {
    const shells = powershells({ pwsh: { file: inHome("profile.ps1"), home: "/acme/other" } });
    await runCompletionCommand("install", ["powershell"], acmeDeps(shells));
    expect(await read("profile.ps1")).toContain(
      `'${inHome(".mate", "runtime", "completions", "mate.ps1")}'`,
    );
  });

  test("PowerShell is asked without what a parent PowerShell hands down", async () => {
    const seen: NodeJS.ProcessEnv[] = [];
    const shells = powershells({ pwsh: { file: inHome("profile.ps1") } });
    const env = { ACME: "1", PSModulePath: "acme", PSExecutionPolicyPreference: "Bypass" };
    const ask: CompletionDeps["ask"] = (command, args, given) => {
      seen.push(given);
      return shells.ask(command, args, given);
    };
    await runCompletionCommand("install", ["pwsh"], acmeDeps({ ...shells, ask, env }));
    expect(seen).toEqual([{ ACME: "1" }]);
  });
});

describe("what install refuses to edit", () => {
  test("a UTF-16 profile stays, and the other profile is still installed", async () => {
    const utf16 = Buffer.from("\uFEFF$acme = 1\r\n", "utf16le");
    await seed(utf16, "5", "profile.ps1");
    const shells = powershells({
      powershell: { file: inHome("5", "profile.ps1") },
      pwsh: { file: inHome("7", "profile.ps1") },
    });
    const deps = acmeDeps({ platform: "win32", ...shells });
    await runCompletionCommand("install", ["powershell"], deps);
    expect(await fs.readFile(inHome("5", "profile.ps1"))).toEqual(utf16);
    expect(err.join("\n")).toContain(inHome("5", "profile.ps1"));
    expect(err.join("\n")).toContain("# mate managed: completion start\nif (Test-Path");
    expect(await exists("7", "profile.ps1")).toBe(true);
    expect(exitCode()).toBe(1);
  });

  test("a foreign fish file stays, for uninstall too", async () => {
    const file = [".config", "fish", "completions", "mate.fish"];
    await seed("complete -c mate -a acme\n", ...file);
    await runCompletionCommand("install", ["fish"], acmeDeps());
    expect(err[0]).toContain("was not written by mate");
    expect(exitCode()).toBe(1);
    await runCompletionCommand("uninstall", ["fish"], acmeDeps());
    expect(await read(...file)).toBe("complete -c mate -a acme\n");
  });
});

test.each([
  ["Restricted", true],
  ["AllSigned", true],
  ["RemoteSigned", false],
])("the execution policy %s warns: %p", async (policy, warns) => {
  const shells = powershells({ powershell: { file: inHome("profile.ps1"), policy } });
  const deps = acmeDeps({ platform: "win32", ...shells });
  await runCompletionCommand("install", ["powershell"], deps);
  expect(await exists("profile.ps1")).toBe(true);
  expect(err.join("\n").includes("Set-ExecutionPolicy -Scope CurrentUser RemoteSigned")).toBe(
    warns,
  );
  expect(exitCode()).toBe(0);
});

describe("uninstall", () => {
  test("keeps the other lines", async () => {
    await seed("export ACME=1\n", ".zshrc");
    await runCompletionCommand("install", ["zsh"], acmeDeps());
    await runCompletionCommand("uninstall", ["zsh"], acmeDeps());
    expect(await read(".zshrc")).toBe("export ACME=1\n");
    expect(out.join("\n")).toContain("Removed completion for zsh.");
  });

  test("finds the block in every bash file", async () => {
    await runCompletionCommand("install", ["bash"], acmeDeps());
    await fs.copyFile(inHome(".bashrc"), inHome(".bash_profile"));
    await runCompletionCommand("uninstall", ["bash"], acmeDeps());
    expect(await fs.readdir(home)).toEqual([]);
  });

  test("removes fish's file", async () => {
    await runCompletionCommand("install", ["fish"], acmeDeps());
    await runCompletionCommand("uninstall", ["fish"], acmeDeps());
    expect(await exists(".config", "fish", "completions", "mate.fish")).toBe(false);
  });

  test.each(["bash", "zsh", "fish"])("says that %s has nothing to remove", async (shell) => {
    await runCompletionCommand("uninstall", [shell], acmeDeps());
    expect(out).toEqual([`Completion for ${shell} is not installed.`]);
    expect(exitCode()).toBe(0);
  });

  test("names a file whose block has no end", async () => {
    await seed("# mate managed: completion start\nexport ACME=1\n", ".zshrc");
    await runCompletionCommand("uninstall", ["zsh"], acmeDeps());
    expect(err[0]).toContain(inHome(".zshrc"));
    expect(out).toEqual([]);
    expect(exitCode()).toBe(1);
  });
});

describe("print", () => {
  test("writes the script and nothing else, and changes no file", async () => {
    await runCompletionCommand("print", ["zsh"], acmeDeps());
    expect(`${out.join("\n")}\n`).toBe(completionScript("zsh"));
    expect(err).toEqual([]);
    expect(await fs.readdir(home)).toEqual([]);
  });

  test.each([[[]], [["sh"]]])("refuses %p with an empty stdout", async (argv) => {
    await runCompletionCommand("print", argv, acmeDeps());
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(exitCode()).toBe(1);
  });
});
