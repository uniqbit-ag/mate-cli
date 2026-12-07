/**
 * Test preload: a command under test sets `process.exitCode`, and Bun exits
 * with it after an all-green run. Bun ignores `process.exitCode = undefined`,
 * so only an explicit 0 clears it.
 */
import { afterEach } from "bun:test";

afterEach(() => {
  process.exitCode = 0;
});
