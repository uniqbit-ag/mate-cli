/** Test preload: Bun exits with an exitCode a command under test set, and ignores `undefined`, so reset to 0. */
import { afterEach } from "bun:test";

// A file's first test starts at 0 too, so `expect(process.exitCode).toBe(0)` holds there.
process.exitCode = 0;

afterEach(() => {
  process.exitCode = 0;
});
