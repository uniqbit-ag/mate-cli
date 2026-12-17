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
  completionScriptPath,
  ensureCompletion,
  loginShell,
  removeCompletion,
  startupFile,
  type ShellEnvironment,
} from "./shell-completion-install";

const scripts = { zsh: "# acme zsh\n", bash: "# acme bash\n" };
const BLOCK = [
  "# >>> mate completion >>>",
  '[ -f "$HOME/.mate/completion/mate.zsh" ] && . "$HOME/.mate/completion/mate.zsh"',
  "# <<< mate completion <<<",
].join("\n");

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

describe("loginShell and startupFile", () => {
  test("support zsh and bash only", () => {
    expect(loginShell({ ...env, shell: "/usr/local/bin/bash" })).toBe("bash");
    expect(loginShell({ ...env, shell: "/opt/homebrew/bin/fish" })).toBeNull();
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

describe("ensureCompletion", () => {
  test("writes both scripts and appends the block, keeping the other lines", async () => {
    await writeFile(zshrc(), "export ACME=1\nalias a=acme");
    expect(await ensureCompletion(env, scripts, "mate")).toEqual({
      shell: "zsh",
      startupFile: zshrc(),
      edited: true,
    });
    expect(await read(zshrc())).toBe(`export ACME=1\nalias a=acme\n${BLOCK}\n`);
    expect(await read(completionScriptPath("zsh", home, "mate"))).toBe(scripts.zsh);
    expect(await read(completionScriptPath("bash", home, "mate"))).toBe(scripts.bash);
  });

  test("creates a missing startup file", async () => {
    await ensureCompletion(env, scripts, "mate");
    expect(await read(zshrc())).toBe(`${BLOCK}\n`);
  });

  test("a second run adds no block and rewrites the script", async () => {
    await writeFile(zshrc(), "export ACME=1\n");
    await ensureCompletion(env, scripts, "mate");
    await ensureCompletion(env, { ...scripts, zsh: "# acme zsh 2\n" }, "mate");
    expect(await read(zshrc())).toBe(`export ACME=1\n${BLOCK}\n`);
    expect(await read(completionScriptPath("zsh", home, "mate"))).toBe("# acme zsh 2\n");
  });

  test("leaves the startup file alone when told to", async () => {
    await writeFile(zshrc(), "export ACME=1\n");
    expect(await ensureCompletion(env, scripts, "mate", { editStartupFile: false })).toEqual({
      shell: "zsh",
      startupFile: zshrc(),
      edited: false,
    });
    expect(await read(zshrc())).toBe("export ACME=1\n");
    expect(await read(completionScriptPath("zsh", home, "mate"))).toBe(scripts.zsh);
  });

  test("replaces an outdated block in place", async () => {
    await writeFile(
      zshrc(),
      "export A=1\n# >>> mate completion >>>\nsource old\n# <<< mate completion <<<\nexport B=2\n",
    );
    await ensureCompletion(env, scripts, "mate");
    expect(await read(zshrc())).toBe(`export A=1\n${BLOCK}\nexport B=2\n`);
  });

  test("writes to $ZDOTDIR/.zshrc and leaves ~/.zshrc alone", async () => {
    const zdotdir = path.join(home, ".config/zsh");
    await ensureCompletion({ ...env, zdotdir }, scripts, "mate");
    expect(await read(path.join(zdotdir, ".zshrc"))).toBe(`${BLOCK}\n`);
    await expect(lstat(zshrc())).rejects.toThrow();
  });

  test("uses ~/.bash_profile for bash on darwin", async () => {
    await ensureCompletion({ ...env, shell: "/bin/bash", platform: "darwin" }, scripts, "mate");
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
    await ensureCompletion(env, scripts, "mate");
    expect((await lstat(zshrc())).isSymbolicLink()).toBe(true);
    expect(await read(target)).toBe(`export ACME=1\n${BLOCK}\n`);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  test("does nothing for an unsupported shell", async () => {
    expect(await ensureCompletion({ ...env, shell: "/bin/fish" }, scripts, "mate")).toBeNull();
    await expect(lstat(path.join(home, ".mate"))).rejects.toThrow();
  });
});

describe("removeCompletion", () => {
  test("removes the block and the scripts, keeping the other lines", async () => {
    await writeFile(zshrc(), "export A=1\n");
    await ensureCompletion(env, scripts, "mate");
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
