import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import {
  managedBlock,
  namesManagedBlock,
  readUtf8File,
  removeManagedBlock,
  StartupFileError,
  writeManagedBlock,
} from "../../lib/shell-startup-file";
import { mateHome, runtimeCompletionScript } from "../../runtime/runtime-directory";
import { writeAtomicThroughLink } from "../../runtime/write-atomic";
import { resolveCommandOnPath } from "../../tools/setup/utils";
import { completionScript } from "../completion/scripts";
import { COMPLETION_SHELLS, type CompletionShell } from "../completion/shells";
import { readOptions } from "../options";
import { facts, success } from "../output";
import { print } from "../print";
import { runSubcommand } from "./shared/subcommands";

export interface CompletionDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  /** The path of `command`, when it is on `PATH`. */
  find: (command: string) => string | undefined;
  /** What a shell prints, or null when it cannot answer. */
  ask: (command: string, args: string[], env: NodeJS.ProcessEnv) => string | null;
}

export const systemDeps = (): CompletionDeps => ({
  platform: process.platform,
  env: process.env,
  home: process.env.HOME || os.homedir(),
  find: (command) => resolveCommandOnPath(command, process.env.PATH ?? ""),
  ask: (command, args, env) => {
    const run = spawnSync(command, args, {
      encoding: "utf8",
      env,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return run.status === 0 ? run.stdout : null;
  },
});

/** Why a command does nothing, and what to do instead. */
class CompletionError extends Error {
  override name = "CompletionError";
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

const SUPPORTED = `Supported shells: ${COMPLETION_SHELLS.join(", ")}.`;

function shellNamed(name: string): CompletionShell {
  if (name === "pwsh") return "powershell";
  const shell = COMPLETION_SHELLS.find((candidate) => candidate === name);
  if (shell) return shell;
  throw new CompletionError(
    name === "sh" ? "sh has no programmable completion." : `Unsupported shell: ${name}`,
    SUPPORTED,
  );
}

/** The shell the user names, else the login shell, else PowerShell on Windows. */
function chosenShell(
  named: string | undefined,
  { env, platform }: CompletionDeps,
): CompletionShell {
  if (named) return shellNamed(named);
  const login = env.SHELL?.split(/[\\/]/)
    .at(-1)
    ?.replace(/\.exe$/i, "");
  if (login) return shellNamed(login);
  if (platform === "win32") return "powershell";
  throw new CompletionError("mate cannot tell which shell you use.", `Name it. ${SUPPORTED}`);
}

/** `$HOME/...` in double quotes, so that a shared startup file works on every machine. */
const scriptInHome = (shell: CompletionShell): string =>
  `"$HOME/${path
    .relative(path.dirname(mateHome("/")), runtimeCompletionScript(shell, "/"))
    .split(path.sep)
    .join("/")}"`;

function posixBlock(shell: "bash" | "zsh"): string[] {
  const script = scriptInHome(shell);
  /** `sh` reads `.profile` too, and cannot parse the script. */
  const guard = shell === "bash" ? `[ -n "\${BASH_VERSION:-}" ] && ` : "";
  return [`if ${guard}[ -r ${script} ]; then`, `  . ${script}`, "fi"];
}

/** PowerShell's `$HOME` ignores the `HOME` variable on Windows, which mate follows. */
function powershellBlock(profileHome: string, { home }: CompletionDeps): string[] {
  const script =
    path.resolve(profileHome) === path.resolve(home)
      ? scriptInHome("powershell")
      : `'${runtimeCompletionScript("powershell", home).replaceAll("'", "''")}'`;
  return [`if (Test-Path -LiteralPath ${script}) { . ${script} }`];
}

const FISH_MARKER = `# Written by ${FRAMEWORK_NAME} completion install.`;

function fishLoader(): string {
  const script = scriptInHome("fish");
  return `${FISH_MARKER}\nif test -r ${script}\n    source ${script}\nend\n`;
}

const fishFile = ({ env, home }: CompletionDeps): string =>
  path.join(
    env.XDG_CONFIG_HOME || path.join(home, ".config"),
    "fish",
    "completions",
    `${FRAMEWORK_NAME}.fish`,
  );

/** Asked from zsh, because `.zshenv` can set `ZDOTDIR` without exporting it. */
function zshFile({ ask, env, home }: CompletionDeps): string {
  const answer = ask("zsh", ["-c", "print -r -- ${ZDOTDIR:-$HOME}"], env);
  const folder = answer?.trimEnd().split("\n").at(-1);
  return path.join(folder && path.isAbsolute(folder) ? folder : env.ZDOTDIR || home, ".zshrc");
}

/** bash reads only the first of these for a login shell. */
const BASH_LOGIN_FILES = [".bash_profile", ".bash_login", ".profile"];

const bashFiles = ({ home }: CompletionDeps): string[] =>
  [...BASH_LOGIN_FILES, ".bashrc"].map((name) => path.join(home, name));

async function bashFile(deps: CompletionDeps): Promise<string> {
  for (const file of bashFiles(deps)) if (await namesManagedBlock(file)) return file;
  if (deps.platform !== "darwin") return path.join(deps.home, ".bashrc");
  for (const name of BASH_LOGIN_FILES) {
    const file = path.join(deps.home, name);
    if (await fs.stat(file).catch(() => null)) return file;
  }
  return path.join(deps.home, BASH_LOGIN_FILES[0]!);
}

interface PowerShellProfile {
  command: string;
  file: string;
  home: string;
  policy: string;
}

const POWERSHELL_QUERY = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false",
  "$PROFILE.CurrentUserAllHosts",
  "$HOME",
  "Get-ExecutionPolicy",
].join("; ");

/** PowerShell 7 and Windows PowerShell have a profile each, in a folder that can be redirected. */
function powershellProfiles({ ask, env, find, platform }: CompletionDeps): PowerShellProfile[] {
  const windows = platform === "win32";
  /** Both are inherited from a parent PowerShell and would answer for that one. */
  const { PSModulePath: _modules, PSExecutionPolicyPreference: _policy, ...clean } = env;
  const profiles = (windows ? ["pwsh", "powershell"] : ["pwsh"]).flatMap((command) => {
    const found = find(windows ? `${command}.exe` : command);
    if (!found) return [];
    const answer = ask(
      found,
      ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_QUERY],
      clean,
    );
    const [file, home = "", policy = ""] = (answer ?? "").split(/\r?\n/).filter(Boolean);
    if (!file) {
      throw new CompletionError(
        `${command} did not name its profile.`,
        `Run \`${command} -NoProfile -Command '$PROFILE.CurrentUserAllHosts'\` to see why.`,
      );
    }
    return [{ command, file, home, policy }];
  });
  if (profiles.length > 0) return profiles;
  throw new CompletionError("PowerShell is not on PATH.", SUPPORTED);
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** An unreadable or read-only file, or one that mate cannot edit safely. */
function isFileProblem(error: unknown): boolean {
  return error instanceof StartupFileError || (error as NodeJS.ErrnoException).code !== undefined;
}

/** The files that install changed, and those that had everything already. */
interface Installed {
  changed: string[];
  unchanged: string[];
}

/** Adds the block to every file; one that cannot be edited does not keep the others from it. */
async function installBlocks(
  blocks: readonly { file: string; lines: string[] }[],
): Promise<Installed> {
  const result: Installed = { changed: [], unchanged: [] };
  for (const { file, lines } of blocks) {
    try {
      const changed = await writeManagedBlock(file, lines);
      result[changed ? "changed" : "unchanged"].push(file);
    } catch (error) {
      if (!isFileProblem(error)) throw error;
      const block = managedBlock(lines).join("\n");
      print.error(errorText(error), `Add these lines to ${file} yourself:\n\n${block}`);
      process.exitCode = 1;
    }
  }
  return result;
}

async function installFish(deps: CompletionDeps): Promise<Installed> {
  const file = fishFile(deps);
  const existing = await readUtf8File(file);
  const loader = fishLoader();
  if (existing === loader) return { changed: [], unchanged: [file] };
  if (existing !== null && !existing.startsWith(FISH_MARKER)) {
    throw new CompletionError(
      `${file} was not written by mate.`,
      "Move it away, then run the command again.",
    );
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeAtomicThroughLink(file, loader);
  return { changed: [file], unchanged: [] };
}

function warnAboutPolicy({ command, policy }: PowerShellProfile): void {
  if (policy !== "Restricted" && policy !== "AllSigned") return;
  print.warning(
    `the execution policy ${policy} keeps ${command} from running its profile. ` +
      `To allow it, run this in ${command}: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`,
  );
}

async function install(shell: CompletionShell, deps: CompletionDeps): Promise<void> {
  const profiles = shell === "powershell" ? powershellProfiles(deps) : [];
  const { changed, unchanged } =
    shell === "fish"
      ? await installFish(deps)
      : shell === "powershell"
        ? await installBlocks(
            profiles.map(({ file, home }) => ({ file, lines: powershellBlock(home, deps) })),
          )
        : await installBlocks([
            {
              file: shell === "zsh" ? zshFile(deps) : await bashFile(deps),
              lines: posixBlock(shell),
            },
          ]);
  if (changed.length > 0) {
    print.info(success(`Installed completion for ${shell}.`));
    print.info(facts(changed.map((file) => ["Changed", file])));
    print.info(`Open a new ${shell} session to use it.`);
  } else if (unchanged.length > 0) {
    print.info(success(`Completion for ${shell} is already installed.`));
    print.info(facts(unchanged.map((file) => ["File", file])));
  }
  profiles.forEach(warnAboutPolicy);
}

async function removeFish(deps: CompletionDeps): Promise<string[]> {
  const file = fishFile(deps);
  if (!(await readUtf8File(file))?.startsWith(FISH_MARKER)) return [];
  await fs.unlink(file);
  return [file];
}

async function uninstall(shell: CompletionShell, deps: CompletionDeps): Promise<void> {
  let removed: string[] = [];
  let failed = false;
  if (shell === "fish") {
    removed = await removeFish(deps);
  } else {
    const files =
      shell === "bash"
        ? bashFiles(deps)
        : shell === "zsh"
          ? [zshFile(deps)]
          : powershellProfiles(deps).map(({ file }) => file);
    for (const file of files) {
      try {
        if ((await namesManagedBlock(file)) && (await removeManagedBlock(file))) removed.push(file);
      } catch (error) {
        if (!isFileProblem(error)) throw error;
        print.error(errorText(error), `Remove mate's completion lines from ${file} yourself.`);
        failed = true;
      }
    }
  }
  if (removed.length > 0) {
    print.info(success(`Removed completion for ${shell}.`));
    print.info(facts(removed.map((file) => ["Changed", file])));
  } else if (!failed) {
    print.info(`Completion for ${shell} is not installed.`);
  }
  if (failed) process.exitCode = 1;
}

function printScript(named: string | undefined): void {
  if (!named) throw new CompletionError("Name the shell to print the script for.", SUPPORTED);
  print.info(completionScript(shellNamed(named)).trimEnd());
}

/** `mate completion install|uninstall|print [<shell>]`. */
export async function runCompletionCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: CompletionDeps = systemDeps(),
): Promise<void> {
  const named = (): string | undefined => {
    const [shell, extra] = readOptions(`completion ${subcommand}`, argv).args;
    if (extra) throw new CompletionError(`Unexpected argument: ${extra}`, "Name one shell.");
    return shell;
  };
  try {
    await runSubcommand("completion", subcommand, {
      install: () => install(chosenShell(named(), deps), deps),
      uninstall: () => uninstall(chosenShell(named(), deps), deps),
      print: () => printScript(named()),
    });
  } catch (error) {
    if (!(error instanceof CompletionError) && !isFileProblem(error)) throw error;
    print.error(errorText(error), error instanceof CompletionError ? error.hint : undefined);
    process.exitCode = 1;
  }
}
