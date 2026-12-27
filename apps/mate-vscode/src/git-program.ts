import fs from "node:fs";
import path from "node:path";

/**
 * Git by its full path on Windows, from the absolute entries of `PATH`: a bare name is looked up
 * in the current folder first, where a repository could plant its own. Throws without one there.
 */
export function gitProgram(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = fs.existsSync,
): string {
  if (platform !== "win32") return "git";
  const name = Object.keys(env).find((candidate) => candidate.toUpperCase() === "PATH");
  const found = ((name && env[name]) || "")
    .split(";")
    .map((entry) => entry.replaceAll('"', "").trim())
    .filter((entry) => path.win32.isAbsolute(entry))
    .map((entry) => path.win32.join(entry, "git.exe"))
    .find(exists);
  if (!found) throw new Error("git is not on PATH");
  return found;
}
