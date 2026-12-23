/** The shells and the sample project of `installed-cli.test.ts`. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { createTempDir } from "../../../../test/fixtures";
import { writeExecutable } from "../../../../test/executable";
import { isolatedTestEnv } from "../../../../test/isolated-home";
import { HELD_TREE_CODES } from "../../../../test/remove-tree";

const isWindows = process.platform === "win32";
const CALL_TIMEOUT_MS = 90_000;
const START_TIMEOUT_MS = 10_000;
/** PATH is set anew, and the suite acts as a person in a plain terminal: no agent, no editor. */
const LEFT_OUT = /^(?:path$|CLAUDE_CODE_|CURSOR_|TERM_PROGRAM|__CFBundleIdentifier$)/i;

interface ShellCall {
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export interface Shell {
  /** The name `TEST_REQUIRED_SHELLS` uses. */
  id: string;
  command: string;
  probe: string[];
  platforms?: readonly NodeJS.Platform[];
  /** Starts an installed program, such as `mate`, through `PATH`. */
  call(program: string, args: readonly string[], scratch: string): ShellCall | Promise<ShellCall>;
}

const powershell = (id: string, platforms?: readonly NodeJS.Platform[]): Shell => ({
  id,
  command: id,
  probe: ["-NoProfile", "-Command", "exit 0"],
  platforms,
  async call(program, args, scratch) {
    const script = path.join(scratch, `call-${program}.ps1`);
    await fs.writeFile(script, `${program} @args\nexit $LASTEXITCODE\n`);
    const options = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"];
    return { args: [...options, "-File", script, ...args] };
  },
});

const fishQuoted = (value: string) => `'${value.replaceAll(/[\\']/g, "\\$&")}'`;

export const SHELLS: readonly Shell[] = [
  {
    id: "bash",
    command: process.platform === "darwin" ? "/bin/bash" : "bash",
    probe: ["-c", "exit 0"],
    call: (program, args) => ({
      args: ["--noprofile", "--norc", "-c", `${program} "$@"`, "bash", ...args],
    }),
  },
  {
    id: "zsh",
    command: "zsh",
    probe: ["-c", "exit 0"],
    call: (program, args) => ({ args: ["-f", "-c", `${program} "$@"`, "zsh", ...args] }),
  },
  {
    id: "fish",
    command: "fish",
    probe: ["-c", "exit 0"],
    // fish reads an argument after `-c` that looks like an option as its own, so the arguments go into the command.
    call: (program, args) => ({
      args: ["--no-config", "-c", [program, ...args.map(fishQuoted)].join(" ")],
    }),
  },
  powershell("pwsh"),
  powershell("powershell", ["win32"]),
  {
    id: "cmd",
    command: "cmd",
    probe: ["/d", "/c", "exit 0"],
    platforms: ["win32"],
    call: (program, args) => ({
      args: ["/d", "/s", "/c", `"${program} ${args.map((arg) => `"${arg}"`).join(" ")}"`],
      windowsVerbatimArguments: true,
    }),
  },
];

export const requiredShells = (process.env.TEST_REQUIRED_SHELLS ?? "").split(",").filter(Boolean);

export function starts({ command, probe }: Shell): boolean {
  return spawnSync(command, probe, { stdio: "ignore" }).status === 0;
}

/** The shells to test here. One that `TEST_REQUIRED_SHELLS` names stays, so its tests fail when it is missing. */
export function shellsToTest(): Shell[] {
  return SHELLS.filter(
    (shell) =>
      requiredShells.includes(shell.id) ||
      ((shell.platforms?.includes(process.platform) ?? true) && starts(shell)),
  );
}

/** Agents a user installs with npm, which writes a `.cmd` command shim for each on Windows. */
const AGENT_STAND_INS = ["claude", "opencode", "pi", "agy"];
/** Programs mate starts for the user. Each stand-in only leaves a file with its name. */
const PROGRAM_STAND_INS = ["code", "cursor", "open", "xdg-open"];
const STAND_IN_VERSION = "2.0.23";

/** npm's command shim for a script, as `npm install --global` writes it on Windows. */
const npmShim = (script: string) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*`,
    "",
  ].join("\r\n");

const standInSource = (marker: string) =>
  [
    'import fs from "node:fs";',
    `if (process.argv[2] === "--version") { console.log("${STAND_IN_VERSION}"); process.exit(0); }`,
    `fs.writeFileSync(${JSON.stringify(marker)}, "");`,
    "",
  ].join("\n");

/**
 * Agents are npm command shims on Windows, as an npm install leaves them; mate starts their
 * script without `cmd.exe`, which could not pass an agent's system prompt. Other programs, and
 * every stand-in outside Windows, are executables.
 */
async function writeStandIns(tools: string, started: string): Promise<void> {
  await fs.mkdir(started);
  for (const name of [...AGENT_STAND_INS, ...PROGRAM_STAND_INS]) {
    const source = standInSource(path.join(started, name));
    if (isWindows && AGENT_STAND_INS.includes(name)) {
      const script = path.join("node_modules", "acme-stand-ins", `${name}.mjs`);
      await fs.mkdir(path.join(tools, path.dirname(script)), { recursive: true });
      await fs.writeFile(path.join(tools, script), source);
      await fs.writeFile(path.join(tools, `${name}.cmd`), npmShim(script));
    } else {
      writeExecutable(tools, name, source);
    }
  }
}

const forwardSlashes = (file: string) => file.replaceAll("\\", "/");

/** Serves `ssh://git@git.example.invalid/acme/<name>.git` from the folder `remotes`. */
async function writeSshStandIn(root: string, remotes: string): Promise<string> {
  const script = path.join(root, "ssh-stand-in.sh");
  await fs.writeFile(
    script,
    [
      "for command; do :; done",
      `cd "${forwardSlashes(remotes)}" || exit 1`,
      `eval "$(printf '%s' "$command" | sed -e "s#^git-#git #" -e "s#'/acme/#'./#")"`,
      "",
    ].join("\n"),
  );
  return `sh "${forwardSlashes(script)}"`;
}

/**
 * A new folder for one sample project. `MATE_TEST_SAMPLE_PARENT` puts it in another place than the
 * temporary folder, such as the Windows drive of a WSL distribution.
 */
async function sampleRoot(): Promise<string> {
  const parent = process.env.MATE_TEST_SAMPLE_PARENT;
  if (!parent) return createTempDir("mate installed cli ");
  await fs.mkdir(parent, { recursive: true });
  return fs.realpath(await fs.mkdtemp(path.join(parent, "mate installed cli ")));
}

export interface MateResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface SampleProject {
  root: string;
  companion: string;
  working: string;
  hub: string;
  mate(cwd: string, args: readonly string[], input?: string): Promise<MateResult>;
  /** Runs another installed program, such as `mate-mcp`, the way `mate` runs. */
  program(name: string, cwd: string, args: readonly string[], input?: string): Promise<MateResult>;
  /** Starts a `mate` that keeps running, and answers with the address it prints. */
  serve(cwd: string, args: readonly string[]): Promise<{ url: string; stop(): Promise<void> }>;
  git(cwd: string, ...args: string[]): void;
  /** Commits all files of `dir` and pushes them to a new remote `acme/<name>`. */
  publish(dir: string, name: string): Promise<void>;
  forgetStart(program: string): Promise<void>;
  /** Waits for the start of a stand-in, which mate does not wait for itself. */
  wasStarted(program: string): Promise<boolean>;
  remove(): Promise<void>;
}

export async function createSampleProject(
  shell: Shell,
  installedBin: string,
): Promise<SampleProject> {
  const root = await sampleRoot();
  const folder = (name: string) => path.join(root, name);
  const [home, remotes, started] = [folder("home"), folder("remotes"), folder("started")];
  const project = {
    root,
    companion: folder("companion"),
    working: folder("working"),
    hub: folder("hub"),
  };
  for (const dir of [home, remotes, project.companion, project.working, project.hub]) {
    await fs.mkdir(dir);
  }
  await writeStandIns(folder("tools"), started);

  const isolated = isolatedTestEnv(process.env, home, os.homedir(), { containers: false });
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(isolated).filter(([name]) => !LEFT_OUT.test(name))),
    PATH: [folder("tools"), installedBin, process.env.PATH].join(path.delimiter),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    GIT_SSH_COMMAND: await writeSshStandIn(root, remotes),
    // With CI set, mate does not read the confirmation of `companion setup` from a pipe.
    CI: "",
  };

  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.error ?? result.stderr}`);
    }
  };

  async function program(name: string, cwd: string, args: readonly string[], input = "") {
    const call = await shell.call(name, args, root);
    const result = spawnSync(shell.command, call.args, {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: CALL_TIMEOUT_MS,
      windowsVerbatimArguments: call.windowsVerbatimArguments,
    });
    if (result.error) throw result.error;
    return result;
  }

  return {
    ...project,
    git,
    program,
    mate: (cwd, args, input) => program("mate", cwd, args, input),
    async serve(cwd, args) {
      const call = await shell.call("mate", args, root);
      const child = spawn(shell.command, call.args, {
        cwd,
        env,
        detached: !isWindows,
        stdio: ["ignore", "pipe", "pipe"],
        windowsVerbatimArguments: call.windowsVerbatimArguments,
      });
      const stop = () => stopTree(child);
      try {
        return { url: await printedUrl(child), stop };
      } catch (error) {
        await stop();
        throw error;
      }
    },
    async publish(dir, name) {
      const remote = path.join(remotes, `${name}.git`);
      await fs.mkdir(remote);
      git(remote, "init", "--quiet", "--bare");
      git(dir, "add", ".");
      git(dir, "commit", "--quiet", "--message", "initial state");
      git(dir, "remote", "add", "origin", `ssh://git@git.example.invalid/acme/${name}.git`);
      git(dir, "push", "--quiet", "--set-upstream", "origin", "main");
    },
    forgetStart: (name) => fs.rm(path.join(started, name), { force: true }),
    async wasStarted(name) {
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (existsSync(path.join(started, name))) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    },
    async remove() {
      if (isWindows) stopProcessesNaming(root);
      const removing = Date.now();
      let reported = false;
      for (;;) {
        try {
          await fs.rm(root, { recursive: true, force: true });
          if (reported) annotate("notice", `released after ${seconds(removing)} s`);
          return;
        } catch (error) {
          if (!isWindows || !HELD_TREE_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
            throw error;
          }
          if (!reported) {
            annotate("notice", `${root} is held open by:\n${processesNaming(root)}`);
            reported = true;
          }
          if (Date.now() - removing > HELD_OPEN_LIMIT_MS) {
            annotate(
              "warning",
              `${root} stayed open for ${seconds(removing)} s and is left behind`,
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    },
  };
}

function printedUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    const fail = (reason: string) => reject(new Error(`${reason}\n${output}`));
    const timer = setTimeout(() => fail("No address was printed."), CALL_TIMEOUT_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const url = output.match(/(http:\/\/\S+)\s/)?.[1];
      if (!url) return;
      clearTimeout(timer);
      resolve(url);
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.once("error", (error) => fail(error.message));
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(`The server exited with ${code}.`);
    });
  });
}

/** The shell is the direct child, so the server behind it has to be stopped with it. */
async function stopTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const closed = new Promise((resolve) => child.once("close", resolve));
  if (isWindows) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    process.kill(-child.pid, "SIGTERM");
  }
  await closed;
}

const HELD_OPEN_LIMIT_MS = 10_000;
const seconds = (since: number) => Math.round((Date.now() - since) / 1000);

/** A workflow annotation: public on the run's checks, where the job log needs a login. */
function annotate(level: "notice" | "warning", message: string): void {
  const text = message.replaceAll("%", "%25").replaceAll("\r", "").replaceAll("\n", "%0A");
  process.stdout.write(`::${level} title=Sample project held open::${text}\n`);
}

/**
 * Stops the processes whose command line names `folder`: on Windows `mate studio` opens the
 * default browser, which no stand-in replaces, with its profile in the sample home.
 */
function stopProcessesNaming(folder: string): void {
  const script = [
    "Get-CimInstance Win32_Process",
    `| Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${folder.replaceAll("'", "''")}') }`,
    "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ].join(" ");
  spawnSync("powershell", ["-NoProfile", "-Command", script], { stdio: "ignore" });
}

/** The processes whose command line names `folder` or mate, which may hold it open. */
function processesNaming(folder: string): string {
  const script = [
    "Get-CimInstance Win32_Process",
    `| Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and ($_.CommandLine.Contains('${folder.replaceAll("'", "''")}') -or $_.CommandLine -match 'mate') }`,
    '| ForEach-Object { "$($_.ProcessId) $($_.Name): $($_.CommandLine)" }',
  ].join(" ");
  const listed = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
  return (listed.stdout || listed.stderr || "nothing listed").trim().slice(0, 4000);
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Writes a complete change of `acme/working` that adds or modifies one requirement. */
export async function writeChange(
  companion: string,
  name: string,
  operation: "ADDED" | "MODIFIED",
): Promise<void> {
  const dir = path.join(companion, "openspec", "changes", name);
  const scopes = "scopes:\n  - repository: acme/working\n    area: .";
  const head = (type: string) => `---\ntype: ${type}\nchange: ${name}\n${scopes}\n---\n`;
  const purpose =
    operation === "ADDED"
      ? "## Purpose\n\nSample capability that the suite for the installed CLI delivers.\n\n"
      : "";
  const files = {
    "proposal.md": `${head("change-proposal")}
## Why

The sample project needs a change to deliver.

## What Changes

- The requirement of acme.

## Capabilities

- \`acme\`

## Impact

None.
`,
    "design.md": `${head("change-design")}\n## Context\n\nSample.\n`,
    "tasks.md": `${head("change-tasks")}\n## 1. Work\n\n- [x] 1.1 Deliver acme\n`,
    "specs/acme/spec.md": `<!-- mate:delta
change: ${name}
capability: acme
${scopes}
-->

${purpose}## ${operation} Requirements

### Requirement: ${REQUIREMENT}

${requirementBody(`Acme SHALL answer for ${name}.`)}`,
  };
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  }
}

export const REQUIREMENT = "Acme answers";

export const requirementBody = (text: string) => `${text}

**Area:** \`.\`

#### Scenario: Asked

- **WHEN** acme is asked
- **THEN** it answers
`;

/** Writes a plugin that adds `mate cap acme echo`, and answers with its folder. */
export async function writePlugin(root: string): Promise<string> {
  const dir = path.join(root, "acme-plugin");
  await fs.mkdir(dir);
  await fs.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "@acme/plugin",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      mate: { pluginApiVersion: 1 },
    }),
  );
  await fs.writeFile(
    path.join(dir, "index.js"),
    `export default () => ({
  id: "acme",
  kind: "capability",
  label: "Acme",
  description: "Sample plugin",
  defaultSelected: false,
  isEnabled: () => true,
  apply: async () => {},
  teardown: async () => {},
  cliCommands: [
    {
      name: "echo",
      description: "Print the arguments",
      run: async (argv) => void process.stdout.write(JSON.stringify(argv)),
    },
  ],
});
`,
  );
  return dir;
}
