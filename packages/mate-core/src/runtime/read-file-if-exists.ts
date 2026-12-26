import fs from "node:fs/promises";

import { errnoCode } from "./errno";

/** The content of `file`, or null when it does not exist; any other read failure rejects. */
export async function readFileIfExists(file: string): Promise<Buffer | null>;
export async function readFileIfExists(file: string, encoding: "utf8"): Promise<string | null>;
export async function readFileIfExists(
  file: string,
  encoding?: "utf8",
): Promise<Buffer | string | null> {
  try {
    return await fs.readFile(file, encoding ?? null);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}
