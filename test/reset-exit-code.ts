/** Test preload: Bun exits with an exitCode a command under test set, and ignores `undefined`, so reset to 0. */
import { afterEach } from "bun:test";

process.exitCode = 0;

afterEach(() => {
  process.exitCode = 0;
});
