import { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import path from "node:path";

const LOCK_FILE = path.resolve(import.meta.dirname, "../node_modules/.cache/mate/studio-dist.lock");

let held: Database | undefined;

function tryLock(file: string): Database | undefined {
  const database = new Database(file, { create: true });
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.exec("BEGIN EXCLUSIVE");
    return database;
  } catch (error) {
    database.close();
    if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
}

/**
 * Keeps other test processes of this checkout, in any package, from packing or serving the
 * Studio build. The system releases it when its process dies.
 */
export async function lockStudioDist(): Promise<void> {
  await fs.mkdir(path.dirname(LOCK_FILE), { recursive: true });
  while (!(held = tryLock(LOCK_FILE))) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export function unlockStudioDist(): void {
  held?.close();
  held = undefined;
}
