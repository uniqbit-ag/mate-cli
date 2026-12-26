import fs from "node:fs/promises";
import path from "node:path";

import { afterAll, beforeAll, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";
import { readFileIfExists } from "./read-file-if-exists";

let dir: string;

beforeAll(async () => {
  dir = await createTempDir("mate-read-file-if-exists-");
  await fs.writeFile(path.join(dir, "acme"), "acme");
});

afterAll(() => fs.rm(dir, { recursive: true, force: true }));

test("reads text or bytes, and gives null for a missing file", async () => {
  expect(await readFileIfExists(path.join(dir, "acme"), "utf8")).toBe("acme");
  expect(await readFileIfExists(path.join(dir, "acme"))).toEqual(Buffer.from("acme"));
  expect(await readFileIfExists(path.join(dir, "missing"), "utf8")).toBeNull();
});

test("rejects when something exists that cannot be read", async () => {
  await expect(readFileIfExists(dir, "utf8")).rejects.toMatchObject({ code: "EISDIR" });
});
