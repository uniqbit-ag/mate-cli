import { errnoCode } from "./errno";

const DELETION_IN_PROGRESS = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Whether creating a lock file failed because another process has it. On Windows a file whose
 * deletion is not finished refuses its name with a permission error, so a caller that gives up
 * waiting should report the error itself: the folder may be unwritable.
 */
export function isLockContention(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const code = errnoCode(error);
  return code === "EEXIST" || (platform === "win32" && DELETION_IN_PROGRESS.has(code ?? ""));
}
