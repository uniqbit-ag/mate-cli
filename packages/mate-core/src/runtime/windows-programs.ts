import { existsSync } from "node:fs";
import path from "node:path";

import { resolveCommandOnAbsolutePath } from "./command-path";

type Environment = Record<string, string | undefined>;

/** Windows reads a variable name in any case; a copied environment object does not. */
function variable(env: Environment, name: string): string | undefined {
  const wanted = name.toUpperCase();
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === wanted);
  return key === undefined ? undefined : env[key];
}

function windowsFolder(env: Environment): string {
  const folder = variable(env, "SystemRoot") ?? variable(env, "windir");
  return folder && path.win32.isAbsolute(folder) ? folder : "C:\\Windows";
}

/**
 * A program of the Windows folder by its full path, such as `System32\\taskkill.exe`. Windows looks
 * a bare name up in the child's working folder before `PATH`, so a repository could plant its own.
 */
export function windowsProgram(relative: string, env: Environment = process.env): string {
  return path.win32.join(windowsFolder(env), relative);
}

/** `%ComSpec%` when it is a full path, else `cmd.exe` of System32. */
export function commandShell(env: Environment = process.env): string {
  const comSpec = variable(env, "ComSpec");
  return comSpec && path.win32.isAbsolute(comSpec)
    ? comSpec
    : windowsProgram("System32\\cmd.exe", env);
}

/**
 * The `bash.exe` of Git for Windows, found from the `git` on `PATH` in each install layout
 * (`cmd\\git.exe`, `bin\\git.exe`, `mingw64\\bin\\git.exe`); undefined without one. A bare `bash`
 * finds WSL's in System32 first, or nothing with Git's default `PATH` option.
 */
export function gitBash(
  env: Environment = process.env,
  exists: (file: string) => boolean = existsSync,
): string | undefined {
  const git = resolveCommandOnAbsolutePath("git", variable(env, "PATH") ?? "", {
    platform: "win32",
    pathext: ".EXE",
  });
  if (!git) return undefined;
  const folder = path.win32.dirname(git);
  return [
    path.win32.join(folder, "..", "bin", "bash.exe"),
    path.win32.join(folder, "bash.exe"),
    path.win32.join(folder, "..", "..", "bin", "bash.exe"),
  ].find(exists);
}

const CURRENT_FOLDER_GUARD = "NoDefaultCurrentDirectoryInExePath";
const SET_BY_MATE = "mate";

/**
 * Windows starts a bare name such as `git` from the current folder before `PATH`, so a repository
 * could plant its own; this variable, of any value, turns that off for the process. For processes
 * of mate's own only: code inside another program uses {@link installedProgram}.
 */
export function ignoreProgramsInCurrentFolder(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32" && variable(env, CURRENT_FOLDER_GUARD) === undefined) {
    env[CURRENT_FOLDER_GUARD] = SET_BY_MATE;
  }
}

/** `env` for a user's agent or shell: without mate's guard, which would also stop `gradlew` there. */
export function withoutCurrentFolderGuard<E extends Environment>(env: E): E {
  const kept = Object.entries(env).filter(
    ([name, value]) =>
      name.toUpperCase() !== CURRENT_FOLDER_GUARD.toUpperCase() || value !== SET_BY_MATE,
  );
  return Object.fromEntries(kept) as E;
}

/**
 * The program `name` by its full path, from the absolute entries of `PATH`; `name` itself outside
 * Windows. One that is not installed gets a path that does not exist, so its start fails as missing.
 */
export function installedProgram(
  name: string,
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return name;
  const found = resolveCommandOnAbsolutePath(name, variable(env, "PATH") ?? "", {
    platform,
    pathext: ".EXE",
  });
  return found ?? windowsProgram(`${name}.exe`, env);
}
