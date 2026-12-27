import fs from "node:fs";
import path from "node:path";

/** The program an npm command shim runs, and the arguments it puts before the caller's. */
export interface ShimTarget {
  command: string;
  args: string[];
  /**
   * Folders the shim gives `NODE_PATH`: as its value while it is unset, and before its value
   * when `prepend` is set.
   */
  nodePath?: { folders: string; prepend: boolean };
}

export interface ShimReader {
  readFile: (file: string) => string;
  exists: (file: string) => boolean;
}

const defaultReader: ShimReader = {
  readFile: (file) => fs.readFileSync(file, "utf8"),
  exists: (file) => fs.existsSync(file),
};

const PROGRAM_BESIDE = /^SET "_prog=%dp0%\\([\w.-]+\.exe)"$/i;
const PROGRAM_ON_PATH = /^SET "_prog=([\w.-]+)"$/i;
const SCRIPT_RUN =
  /^(?:endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?"%_prog%"\s+"%dp0%\\([^"%]+)"\s+%\*$/i;
const EXECUTABLE_RUN = /^"%dp0%\\([^"%]+)"\s+%\*$/i;
const FRAME = [
  /^@ECHO off$/i,
  /^GOTO start$/i,
  /^:find_dp0$/i,
  /^SET dp0=%~dp0$/i,
  /^EXIT \/b$/i,
  /^:start$/i,
  /^SETLOCAL$/i,
  /^CALL :find_dp0$/i,
  /^IF EXIST "%dp0%\\[\w.-]+\.exe" \($/i,
  /^\) ELSE \($/i,
  /^SET PATHEXT=%PATHEXT:;\.JS;=;%$/i,
  /^\)$/,
  PROGRAM_BESIDE,
  PROGRAM_ON_PATH,
];

/**
 * What the npm command shim `shim`, a Windows `.cmd` file, runs. npm writes one per installed
 * command: it starts a script with its interpreter, the one beside the shim when there is one,
 * or an executable directly, both from the shim's own folder. Null for any other batch file, and
 * for a shim holding a line npm does not write, such as an interpreter flag or another `SET`, so
 * that `cmd.exe` runs it as written.
 */
export function npmShimTarget(shim: string, reader: ShimReader = defaultReader): ShimTarget | null {
  let text: string;
  try {
    text = reader.readFile(shim);
  } catch {
    return null;
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const run = lines.at(-1);
  if (!run) return null;
  if (!lines.some((line) => /^:find_dp0$/i.test(line))) {
    return classicShimTarget(lines, path.win32.dirname(shim), reader);
  }
  if (!lines.slice(0, -1).every((line) => FRAME.some((pattern) => pattern.test(line)))) return null;

  const folder = path.win32.dirname(shim);
  const inFolder = (relative: string) => `${folder}\\${relative}`;

  const script = SCRIPT_RUN.exec(run);
  if (script) {
    const beside = lines.map((line) => PROGRAM_BESIDE.exec(line)?.[1]).find(Boolean);
    const onPath = lines.map((line) => PROGRAM_ON_PATH.exec(line)?.[1]).find(Boolean);
    const program = beside && reader.exists(inFolder(beside)) ? inFolder(beside) : onPath;
    return program ? { command: program, args: [inFolder(script[1]!)] } : null;
  }

  const executable = EXECUTABLE_RUN.exec(run);
  return executable ? { command: inFolder(executable[1]!), args: [] } : null;
}

const CLASSIC_NODE_RUN = /^"%~dp0\\node\.exe"\s+"%~dp0\\([^"%]+)"\s+%\*$/i;
const CLASSIC_PATH_NODE_RUN = /^node\s+"%~dp0\\([^"%]+)"\s+%\*$/i;
const CLASSIC_EXECUTABLE_RUN = /^@?"%~dp0\\([^"%]+\.exe)"\s+%\*$/i;
const CLASSIC_NODE_PATH = /^@SET "NODE_PATH=([^"%]+)"$/i;
const CLASSIC_NODE_PATH_BEFORE = /^@SET "NODE_PATH=([^"%]+);%NODE_PATH%"$/i;
const CLASSIC_FRAME = [
  /^@SETLOCAL$/i,
  /^@IF NOT DEFINED NODE_PATH \($/i,
  /^@IF EXIST "%~dp0\\node\.exe" \($/i,
  /^\) ELSE \($/i,
  /^@SET PATHEXT=%PATHEXT:;\.JS;=;%$/i,
  /^\)$/,
];

/**
 * The command shim of pnpm or Yarn 1, as cmd-shim writes it without the `:find_dp0` frame: a
 * script run with the node beside the shim or with `node`, or an executable, each with no
 * argument of its own, and maybe `NODE_PATH` set.
 */
function classicShimTarget(
  lines: readonly string[],
  folder: string,
  reader: ShimReader,
): ShimTarget | null {
  const inFolder = (relative: string) => path.win32.join(folder, relative);
  let scripts: string[] = [];
  let executable: string | undefined;
  let folders: string | undefined;
  let prepend = false;
  for (const line of lines) {
    const script = (CLASSIC_NODE_RUN.exec(line) ?? CLASSIC_PATH_NODE_RUN.exec(line))?.[1];
    const program = CLASSIC_EXECUTABLE_RUN.exec(line)?.[1];
    const only = CLASSIC_NODE_PATH.exec(line)?.[1];
    const before = CLASSIC_NODE_PATH_BEFORE.exec(line)?.[1];
    if (script !== undefined) scripts = [...scripts, script];
    else if (program !== undefined && executable === undefined) executable = program;
    else if (only !== undefined && folders === undefined) folders = only;
    else if (before !== undefined && (folders === undefined || folders === before)) {
      folders = before;
      prepend = true;
    } else if (!CLASSIC_FRAME.some((pattern) => pattern.test(line))) return null;
  }
  const nodePath = folders === undefined ? {} : { nodePath: { folders, prepend } };
  if (executable !== undefined) {
    return scripts.length === 0 ? { command: inFolder(executable), args: [], ...nodePath } : null;
  }
  if (scripts.length !== 2 || scripts[0] !== scripts[1]) return null;
  const beside = inFolder("node.exe");
  const command = reader.exists(beside) ? beside : "node";
  return { command, args: [inFolder(scripts[0]!)], ...nodePath };
}
