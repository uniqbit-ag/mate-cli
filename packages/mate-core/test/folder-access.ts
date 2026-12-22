import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";

const EVERYONE = "*S-1-1-0";

/**
 * Makes `dir` refuse new entries, as mode 0o555 does on POSIX. Windows keeps no mode bits, so
 * there a deny entry for everyone in the folder's ACL refuses adding files and folders.
 */
export async function makeFolderUnwritable(dir: string): Promise<void> {
  if (process.platform === "win32") icacls(dir, "/deny", `${EVERYONE}:(W)`);
  else await fs.chmod(dir, 0o555);
}

/** Undoes {@link makeFolderUnwritable}. */
export async function makeFolderWritable(dir: string): Promise<void> {
  if (process.platform === "win32") icacls(dir, "/remove:d", EVERYONE);
  else await fs.chmod(dir, 0o755);
}

function icacls(dir: string, ...args: string[]): void {
  const result = spawnSync("icacls", [dir, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`icacls ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
}
