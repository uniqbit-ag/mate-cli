import fs from "node:fs";
import path from "node:path";

/** The program an npm command shim runs, and the arguments it puts before the caller's. */
export interface ShimTarget {
  command: string;
  args: string[];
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
  if (!run || !lines.some((line) => /^:find_dp0$/i.test(line))) return null;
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
