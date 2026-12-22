import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** The `sh` to run a POSIX command line with. Git for Windows ships one but keeps it off PATH. */
export function posixShell(
  platform: NodeJS.Platform = process.platform,
  gitExecPath: () => string = () =>
    execFileSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true }),
  exists: (file: string) => boolean = existsSync,
): string {
  if (platform !== "win32") return "sh";
  try {
    let dir = path.win32.normalize(gitExecPath().trim());
    while (dir !== path.win32.dirname(dir)) {
      dir = path.win32.dirname(dir);
      const shell = path.win32.join(dir, "bin", "sh.exe");
      if (exists(shell)) return shell;
    }
  } catch {}
  return "sh";
}
