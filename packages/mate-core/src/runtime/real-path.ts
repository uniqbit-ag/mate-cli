import fs from "node:fs";

/**
 * The canonical path of an existing `candidate`. On Windows the native lookup, which spells an 8.3
 * short name such as `RUNNER~1` out in full, as Git and the asynchronous `realpath` do; the
 * synchronous JavaScript one keeps it, and the same folder then reads as two.
 */
export function realpathSync(candidate: string): string {
  return process.platform === "win32"
    ? fs.realpathSync.native(candidate)
    : fs.realpathSync(candidate);
}
