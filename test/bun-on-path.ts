import fs from "node:fs";
import path from "node:path";

import { TEST_HOME_ENV } from "./isolated-home";

/**
 * A folder where this Bun is found as `bun`. The folder of `process.execPath` will not do: the npm
 * package names its binary `bun.exe` on every platform.
 */
export function bunFolder(): string {
  if (process.platform === "win32") return path.dirname(process.execPath);
  const home = process.env[TEST_HOME_ENV];
  if (!home) throw new Error(`${TEST_HOME_ENV} is not set: run the tests with \`bun run test\``);
  const dir = path.join(home, ".test-bun");
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.symlinkSync(process.execPath, path.join(dir, "bun"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return dir;
}
