import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  blocksProfileScripts,
  completionScriptPath,
  completionTargets,
  ensureCompletionBlock,
  loginShell,
  powershellHosts,
  removeCompletion,
  startupFile,
  writeCompletionScripts,
  type PowerShellProbe,
  type ShellEnvironment,
} from "./shell-completion-install";

const scripts = { zsh: "# acme zsh\n", bash: "# acme bash\n", powershell: "# acme ps1\n" };
const BLOCK = [
  "# >>> mate completion >>>",
  '[ -f "$HOME/.mate/completion/mate.zsh" ] && . "$HOME/.mate/completion/mate.zsh"',
  "# <<< mate completion <<<",
].join("\n");
const PS_BLOCK = [
  "# >>> mate completion >>>",
  'if (Test-Path "$HOME\\.mate\\completion\\mate.ps1") { . "$HOME\\.mate\\completion\\mate.ps1" }',
  "# <<< mate completion <<<",
];
const BOM = "﻿";

let home: string;
let env: ShellEnvironment;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "shell-completion-"));
  env = { home, shell: "/bin/zsh", platform: "linux" };
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const read = (file: string) => readFile(file, "utf8");
const zshrc = () => path.join(home, ".zshrc");

/** What install does for an accepted answer. */
async function ensure(target: ShellEnvironment, editStartupFile = true) {
  const { targets, unreached } = await completionTargets(target);
  await writeCompletionScripts(target, scripts, "mate");
  const outcomes = [];
  for (const each of targets) {
    outcomes.push(await ensureCompletionBlock(each, "mate", { editStartupFile }));
  }
  return { outcomes, unreached };
}

describe("loginShell and startupFile", () => {
  test("take zsh and bash only from SHELL", () => {
    expect(loginShell({ ...env, shell: "/usr/local/bin/bash" })).toBe("bash");
    expect(loginShell({ ...env, shell: "/opt/homebrew/bin/fish" })).toBeNull();
    expect(loginShell({ ...env, shell: "/usr/bin/powershell" })).toBeNull();
    expect(loginShell({ ...env, shell: undefined })).toBeNull();
  });

  test("follow ZDOTDIR and the darwin bash profile", () => {
    expect(startupFile("zsh", { ...env, zdotdir: path.join(home, ".config/zsh") })).toBe(
      path.join(home, ".config/zsh/.zshrc"),
    );
    expect(startupFile("bash", env)).toBe(path.join(home, ".bashrc"));
    expect(startupFile("bash", { ...env, platform: "darwin" })).toBe(
      path.join(home, ".bash_profile"),
    );
  });
});

describe("ensureCompletionBlock in zsh and bash", () => {
  test("writes the scripts and appends the block, keeping the other lines", async () => {
    await writeFile(zshrc(), "export ACME=1\nalias a=acme");
    const { outcomes } = await ensure(env);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["loaded"]);
    expect(await read(zshrc())).toBe(`export ACME=1\nalias a=acme\n${BLOCK}\n`);
    expect(await read(completionScriptPath("zsh", home, "mate"))).toBe(scripts.zsh);
    expect(await read(completionScriptPath("bash", home, "mate"))).toBe(scripts.bash);
    expect(await read(completionScriptPath("powershell", home, "mate"))).toBe(scripts.powershell);
    expect(completionScriptPath("powershell", home, "mate").endsWith("mate.ps1")).toBe(true);
  });

  test("creates a missing startup file", async () => {
    await ensure(env);
    expect(await read(zshrc())).toBe(`${BLOCK}\n`);
  });

  test("a second run adds no block", async () => {
    await writeFile(zshrc(), "export ACME=1\n");
    await ensure(env);
    await ensure(env);
    expect(await read(zshrc())).toBe(`export ACME=1\n${BLOCK}\n`);
  });

  test("without editing, reports whether the startup file loads the script", async () => {
    await writeFile(zshrc(), "export ACME=1\n");
    expect((await ensure(env, false)).outcomes.map((outcome) => outcome.status)).toEqual([
      "not-loaded",
    ]);
    expect(await read(zshrc())).toBe("export ACME=1\n");
    await ensure(env);
    expect((await ensure(env, false)).outcomes.map((outcome) => outcome.status)).toEqual([
      "loaded",
    ]);
  });

  test("replaces an outdated block in place", async () => {
    await writeFile(
      zshrc(),
      "export A=1\n# >>> mate completion >>>\nsource old\n# <<< mate completion <<<\nexport B=2\n",
    );
    await ensure(env);
    expect(await read(zshrc())).toBe(`export A=1\n${BLOCK}\nexport B=2\n`);
  });

  test("writes to $ZDOTDIR/.zshrc and leaves ~/.zshrc alone", async () => {
    const zdotdir = path.join(home, ".config/zsh");
    await ensure({ ...env, zdotdir });
    expect(await read(path.join(zdotdir, ".zshrc"))).toBe(`${BLOCK}\n`);
    await expect(lstat(zshrc())).rejects.toThrow();
  });

  test("uses ~/.bash_profile for bash on darwin", async () => {
    await ensure({ ...env, shell: "/bin/bash", platform: "darwin" });
    expect(await read(path.join(home, ".bash_profile"))).toContain(
      '. "$HOME/.mate/completion/mate.bash"',
    );
    await expect(lstat(path.join(home, ".bashrc"))).rejects.toThrow();
  });

  test("edits a symlinked startup file at its target and keeps the mode", async () => {
    const target = path.join(home, "dotfiles", "zshrc");
    await mkdir(path.dirname(target));
    await writeFile(target, "export ACME=1\n");
    await chmod(target, 0o600);
    await symlink(target, zshrc());
    await ensure(env);
    expect((await lstat(zshrc())).isSymbolicLink()).toBe(true);
    expect(await read(target)).toBe(`export ACME=1\n${BLOCK}\n`);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  test("an unsupported shell off Windows has no target", async () => {
    expect((await completionTargets({ ...env, shell: "/bin/fish" })).targets).toEqual([]);
  });

  test("a file that cannot be written is a failed outcome, not a throw", async () => {
    await writeFile(path.join(home, "not-a-folder"), "");
    const outcome = await ensureCompletionBlock(
      { shell: "zsh", startupFile: path.join(home, "not-a-folder", ".zshrc") },
      "mate",
    );
    expect(outcome.status).toBe("failed");
  });
});

describe("PowerShell on Windows", () => {
  let bin: string;
  let profiles: Record<string, string>;

  const probe: PowerShellProbe = async (executable) => {
    const name = path.basename(executable, ".exe");
    return profiles[name] ? { profile: profiles[name], policy: "RemoteSigned" } : null;
  };

  async function addHost(name: string) {
    await writeFile(path.join(bin, `${name}.exe`), "");
    await chmod(path.join(bin, `${name}.exe`), 0o755);
  }

  function windows(extra: Partial<ShellEnvironment> = {}): ShellEnvironment {
    return { home, platform: "win32", path: bin, probe, ...extra };
  }

  beforeEach(async () => {
    bin = path.join(home, "bin");
    await mkdir(bin);
    profiles = {
      pwsh: path.join(home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"),
      powershell: path.join(
        home,
        "Documents",
        "WindowsPowerShell",
        "Microsoft.PowerShell_profile.ps1",
      ),
    };
  });

  test("finds PowerShell on PATH only on Windows", async () => {
    await addHost("pwsh");
    expect(powershellHosts(windows()).map((host) => host.name)).toEqual(["pwsh"]);
    expect(powershellHosts({ ...windows(), platform: "linux" })).toEqual([]);
  });

  test("both PowerShell versions get the block in a new CRLF profile with a BOM", async () => {
    await addHost("pwsh");
    await addHost("powershell");
    const { outcomes } = await ensure(windows());
    expect(outcomes.map((outcome) => [outcome.target.host, outcome.status])).toEqual([
      ["pwsh", "loaded"],
      ["powershell", "loaded"],
    ]);
    for (const profile of Object.values(profiles)) {
      expect(await read(profile)).toBe(`${BOM}${PS_BLOCK.join("\r\n")}\r\n`);
    }
  });

  test("keeps a profile's CRLF and BOM and its other lines", async () => {
    await addHost("pwsh");
    await mkdir(path.dirname(profiles.pwsh), { recursive: true });
    await writeFile(profiles.pwsh, `${BOM}Set-Alias g git\r\nImport-Module acme\r\n`);
    await ensure(windows());
    await ensure(windows());
    expect(await read(profiles.pwsh)).toBe(
      `${BOM}Set-Alias g git\r\nImport-Module acme\r\n${PS_BLOCK.join("\r\n")}\r\n`,
    );
  });

  test("keeps an LF profile without a BOM as it is", async () => {
    await addHost("pwsh");
    await mkdir(path.dirname(profiles.pwsh), { recursive: true });
    await writeFile(profiles.pwsh, "Set-Alias g git\n");
    await ensure(windows());
    expect(await read(profiles.pwsh)).toBe(`Set-Alias g git\n${PS_BLOCK.join("\n")}\n`);
  });

  test("a PowerShell that does not answer is skipped and named", async () => {
    await addHost("pwsh");
    await addHost("powershell");
    delete profiles.powershell;
    const { outcomes, unreached } = await ensure(windows());
    expect(outcomes.map((outcome) => outcome.target.host)).toEqual(["pwsh"]);
    expect(unreached).toEqual(["powershell"]);
  });

  test("Git Bash's SHELL adds ~/.bashrc beside the PowerShell profile", async () => {
    await addHost("pwsh");
    const { targets } = await completionTargets(windows({ shell: "/usr/bin/bash" }));
    expect(targets.map((target) => target.startupFile)).toEqual([
      path.join(home, ".bashrc"),
      profiles.pwsh,
    ]);
  });

  test("removal clears every probed profile and keeps their other lines", async () => {
    await addHost("pwsh");
    await mkdir(path.dirname(profiles.pwsh), { recursive: true });
    await writeFile(profiles.pwsh, `${BOM}Set-Alias g git\r\n`);
    await ensure(windows());
    expect(await removeCompletion(windows(), "mate")).toEqual([profiles.pwsh]);
    expect(await read(profiles.pwsh)).toBe(`${BOM}Set-Alias g git\r\n`);
    await expect(lstat(path.join(home, ".mate", "completion"))).rejects.toThrow();
  });

  test("Restricted and AllSigned block profile scripts", () => {
    expect(blocksProfileScripts("Restricted")).toBe(true);
    expect(blocksProfileScripts("AllSigned")).toBe(true);
    expect(blocksProfileScripts("RemoteSigned")).toBe(false);
    expect(blocksProfileScripts(undefined)).toBe(false);
  });
});

describe("removeCompletion", () => {
  test("removes the block and the scripts, keeping the other lines", async () => {
    await writeFile(zshrc(), "export A=1\n");
    await ensure(env);
    await writeFile(zshrc(), `${await read(zshrc())}export B=2\n`);
    expect(await removeCompletion(env, "mate")).toEqual([zshrc()]);
    expect(await read(zshrc())).toBe("export A=1\nexport B=2\n");
    await expect(lstat(path.join(home, ".mate", "completion"))).rejects.toThrow();
  });

  test("leaves startup files without a block untouched", async () => {
    await writeFile(path.join(home, ".bashrc"), "export A=1");
    expect(await removeCompletion(env, "mate")).toEqual([]);
    expect(await read(path.join(home, ".bashrc"))).toBe("export A=1");
  });
});
