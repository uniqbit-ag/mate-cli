import { accessSync, constants } from "node:fs";
import path from "node:path";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

export interface CommandLookupOptions {
  platform?: NodeJS.Platform;
  /** Windows only; defaults to `PATHEXT`, else `.COM;.EXE;.BAT;.CMD`. */
  pathext?: string;
}

/**
 * The names `command` runs as. Windows runs only files with an executable extension, so an
 * extensionless name is tried with each, and the extensionless shell script npm writes is skipped.
 */
function candidateNames(command: string, platform: NodeJS.Platform, pathext?: string): string[] {
  if (platform !== "win32") return [command];
  const extensions = (pathext || process.env.PATHEXT || DEFAULT_PATHEXT)
    .split(";")
    .map((extension) => extension.trim())
    .filter((extension) => extension.startsWith("."));
  const own = path.win32.extname(command).toLowerCase();
  if (own && extensions.some((extension) => extension.toLowerCase() === own)) return [command];
  return extensions.map((extension) => command + extension.toLowerCase());
}

/** The first `command` on `pathValue`, as that entry names it. */
export function resolveCommandOnPath(
  command: string,
  pathValue: string,
  options: CommandLookupOptions = {},
): string | undefined {
  if (!pathValue) return undefined;
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const names = candidateNames(command, platform, options.pathext);
  for (const entry of pathValue.split(windows ? path.win32.delimiter : path.delimiter)) {
    const dir = windows ? entry.replaceAll('"', "").trim() : entry;
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, windows ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return undefined;
}

export function isCommandOnPath(
  command: string,
  pathValue: string,
  options: CommandLookupOptions = {},
): boolean {
  return resolveCommandOnPath(command, pathValue, options) !== undefined;
}

/**
 * {@link resolveCommandOnPath} over the absolute entries of `pathValue` alone. A relative entry
 * resolves against the current folder, which may be a repository that planted its own program.
 */
export function resolveCommandOnAbsolutePath(
  command: string,
  pathValue: string,
  options: CommandLookupOptions = {},
): string | undefined {
  const flavor = (options.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  const absolute = pathValue
    .split(flavor.delimiter)
    .filter((entry) => flavor.isAbsolute(entry.replaceAll('"', "").trim()));
  return resolveCommandOnPath(command, absolute.join(flavor.delimiter), options);
}
