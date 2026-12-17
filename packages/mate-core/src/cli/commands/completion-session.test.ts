import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { createTempDir } from "../../../../../test/fixtures";
import { testShells, type TestShell } from "../../../test/completion-shells";
import { runtimeCompletionScript, runtimeDirectoryPath } from "../../runtime/runtime-directory";
import { completionScript } from "../completion/scripts";
import type { CompletionShell } from "../completion/shells";
import { channels } from "../print";
import { runCompletionCommand, systemDeps, type CompletionDeps } from "./completion";

/**
 * Starts a session that reads its startup files, and completes `mate companion upd` in it. zsh runs
 * on a pseudo terminal, because its completion answers only to a key press.
 */
const SESSIONS: Record<CompletionShell, { args: string[]; file?: [name: string, source: string] }> =
  {
    bash: {
      args: [
        process.platform === "darwin" ? "-lc" : "-ic",
        `COMP_WORDS=(mate companion upd); COMP_CWORD=2
         if type _mate_completion >/dev/null 2>&1; then _mate_completion; fi
         echo "offered: \${COMPREPLY[*]}"`,
      ],
    },
    zsh: {
      args: ["-f", "session.zsh"],
      file: [
        "session.zsh",
        `zmodload zsh/zpty
# zsh waits for its output to be read before it reads keys.
wait_for() {
  repeat 100; do
    while zpty -r -t session output; do :; done
    [[ -s $1 ]] && return
    sleep 0.1
  done
  print "no $1" >&2
  exit 1
}
zpty session zsh -i
wait_for $HOME/ready
zpty -w -n session $'mate companion upd\\t\\C-g'
wait_for $HOME/buffer
cat $HOME/buffer
zpty -d session
`,
      ],
    },
    fish: { args: ["-c", `echo "offered: "(complete -C "mate companion upd")`] },
    powershell: {
      args: [
        "-NonInteractive",
        "-Command",
        `$line = 'mate companion upd'
         "offered: $((TabExpansion2 $line $line.Length).CompletionMatches.CompletionText)"`,
      ],
    },
  };

/** Tells when the line editor reads keys, and writes the edited line to a file on Ctrl+G. */
const ZSH_PROBE = `
zle-line-init() { echo 1 > $HOME/ready }
dump() { print -r -- "offered: $BUFFER" > $HOME/buffer }
zle -N zle-line-init
zle -N dump
bindkey '^G' dump
`;

let home: string;
let silent: { mockRestore: () => void };

beforeEach(async () => {
  home = await createTempDir("acme-home-");
  silent = spyOn(channels, "out").mockImplementation(() => {});
});

afterEach(async () => {
  silent.mockRestore();
  await fs.rm(home, { recursive: true, force: true });
});

const homeEnv = () => ({ ...process.env, HOME: home, USERPROFILE: home });

async function session(testShell: TestShell): Promise<{ offered: string; err: string }> {
  const { shell, command } = testShell;
  const { args, file } = SESSIONS[shell];
  const sessionArgs = isWindowsPowerShell(testShell)
    ? [
        ...["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"],
        `. '${windowsProfile(command)}'\n${args.at(-1)}`,
      ]
    : args;
  if (file) await fs.writeFile(path.join(home, file[0]), file[1]);
  const run = spawnSync(command, sessionArgs, { cwd: home, encoding: "utf8", env: homeEnv() });
  return { offered: /offered: ?(.*)/.exec(run.stdout)?.[1]?.trim() ?? "", err: run.stderr };
}

const isWindowsPowerShell = ({ shell }: TestShell) =>
  shell === "powershell" && process.platform === "win32";

/**
 * Windows takes the profile folder from the user account, not from the environment. There, each
 * PowerShell still answers for itself, but its profile is swapped for one in the temporary home.
 */
function sessionDeps(shell: TestShell): CompletionDeps {
  const deps = { ...systemDeps(), env: homeEnv(), home };
  if (!isWindowsPowerShell(shell)) return deps;
  return {
    ...deps,
    ask: (command, args, env) => {
      const [profile = "", ...rest] = (deps.ask(command, args, env) ?? "").split(/\r?\n/);
      expect(profile).toEndWith("profile.ps1");
      return [windowsProfile(path.basename(command, ".exe")), ...rest].join("\n");
    },
  };
}

const windowsProfile = (command: string) => path.join(home, `${command}-profile.ps1`);

async function install(shell: TestShell): Promise<void> {
  const script = runtimeCompletionScript(shell.shell, home);
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, completionScript(shell.shell));
  await runCompletionCommand("install", [shell.shell], sessionDeps(shell));
  if (shell.shell === "zsh") await fs.appendFile(path.join(home, ".zshrc"), ZSH_PROBE);
}

const POSIX_STARTUP_FILES: Partial<Record<CompletionShell, string>> = {
  bash: process.platform === "darwin" ? ".bash_profile" : ".bashrc",
  zsh: ".zshrc",
};

test.each(
  testShells.flatMap((shell) => {
    const file = POSIX_STARTUP_FILES[shell.shell];
    return file ? [[shell.id, file, shell] as const] : [];
  }),
)(
  "a new %s session completes when %s has Windows line endings",
  async (_id, file, shell) => {
    await fs.writeFile(path.join(home, file), "export ACME=1\r\n");
    await install(shell);
    const { offered, err } = await session(shell);
    expect(err).not.toContain("syntax error");
    expect(offered).toMatch(/(?:^|companion )update/);
  },
  40_000,
);

describe.each(testShells.map((shell) => [shell.id, shell] as const))(
  "a new %s session",
  (_id, shell) => {
    test("completes after install, and starts quietly once mate is gone", async () => {
      await install(shell);

      const installed = await session(shell);
      expect(installed.offered).toMatch(/(?:^|companion )update/);

      await fs.rm(runtimeDirectoryPath(home), { recursive: true });
      await fs.rm(path.join(home, "buffer"), { force: true });
      await fs.rm(path.join(home, "ready"), { force: true });
      const removed = await session(shell);
      expect(removed.offered).not.toContain("update");
      expect(removed.err).not.toContain("completion");
    }, 40_000);
  },
);
