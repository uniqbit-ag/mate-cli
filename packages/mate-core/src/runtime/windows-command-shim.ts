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

const QUOTED = /"([^"]*)"/g;
const PROGRAM = /SET "_prog=([^"]+)"/gi;

/**
 * What the npm command shim `shim`, a Windows `.cmd` file, runs. npm writes one per installed
 * command: it starts a script with its interpreter, the one beside the shim when there is one,
 * or an executable directly, both from the shim's own folder. Null for any other batch file.
 */
export function npmShimTarget(shim: string, reader: ShimReader = defaultReader): ShimTarget | null {
  let text: string;
  try {
    text = reader.readFile(shim);
  } catch {
    return null;
  }
  const folder = path.win32.dirname(shim);
  const expand = (value: string) =>
    value.replaceAll("%dp0%", folder).replaceAll("%~dp0", `${folder}\\`);
  const run = text
    .split(/\r?\n/)
    .toReversed()
    .find((line) => /%\*\s*$/.test(line));
  if (!run) return null;
  const tokens = [...run.matchAll(QUOTED)].map((match) => match[1]!);

  const programAt = tokens.indexOf("%_prog%");
  if (programAt !== -1) {
    const programs = [...text.matchAll(PROGRAM)].map((match) => match[1]!);
    const beside = programs.find((program) => program.includes("%dp0%"));
    const program =
      beside && reader.exists(expand(beside))
        ? expand(beside)
        : programs.find((candidate) => !candidate.includes("%"));
    const args = tokens.slice(programAt + 1).map(expand);
    if (!program || args.length === 0 || !isBeside(args[0]!, folder)) return null;
    return { command: program, args };
  }

  const [target, ...args] = tokens.map(expand);
  if (!target || !isBeside(target, folder)) return null;
  return { command: target, args };
}

function isBeside(target: string, folder: string): boolean {
  return target.toLowerCase().startsWith(`${folder}\\`.toLowerCase());
}
