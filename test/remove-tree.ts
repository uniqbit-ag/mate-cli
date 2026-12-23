import fs from "node:fs";

/** The codes Windows gives a removal while a process still holds something in the tree. */
export const HELD_TREE_CODES: ReadonlySet<string> = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);
const HELD_FOR_MS = 15_000;

/** Removes `dir`. Windows refuses while a process that is just ending still works in it. */
export function removeTree(dir: string): void {
  const deadline = Date.now() + (process.platform === "win32" ? HELD_FOR_MS : 0);
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (
        !HELD_TREE_CODES.has((error as NodeJS.ErrnoException).code ?? "") ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      Bun.sleepSync(100);
    }
  }
}
