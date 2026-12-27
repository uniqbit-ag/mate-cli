import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import { realpathSync } from "./real-path";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("names a folder as the native lookup does, with no 8.3 short name", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acme-real-path-"));
  roots.push(root);

  expect(realpathSync(root)).toBe(fs.realpathSync.native(root));
  if (process.platform === "win32") expect(realpathSync(root)).not.toContain("~");
});
