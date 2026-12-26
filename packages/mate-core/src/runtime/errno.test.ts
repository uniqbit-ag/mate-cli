import fs from "node:fs/promises";
import path from "node:path";

import { expect, test } from "bun:test";

import { errnoCode } from "./errno";

test("reads the code of a failed file system call", async () => {
  const error = await fs.readFile(path.join(import.meta.dir, "acme-missing")).catch((e) => e);
  expect(errnoCode(error)).toBe("ENOENT");
});

test("gives undefined for a rejection without a code instead of throwing", () => {
  for (const error of [null, undefined, "acme", new Error("acme"), { code: 1 }]) {
    expect(errnoCode(error)).toBeUndefined();
  }
});
