import fs from "node:fs/promises";
import path from "node:path";

import { TEST_HOME_ENV } from "../../../../test/isolated-home";

function lockInIsolatedHome(): string {
  const home = process.env[TEST_HOME_ENV];
  if (!home) {
    throw new Error(
      "the Studio dist lock lives in the temporary HOME of test/run-isolated.ts, so a killed run leaves none behind; run `bun run test`",
    );
  }
  return path.join(home, "studio-dist.lock");
}

export async function lockStudioDist(): Promise<void> {
  const lock = lockInIsolatedHome();
  for (;;) {
    try {
      await fs.mkdir(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function unlockStudioDist(): Promise<void> {
  await fs.rm(lockInIsolatedHome(), { recursive: true, force: true });
}
