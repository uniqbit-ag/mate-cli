import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";
import { frameworkConfigPath, readFrameworkKind } from "./framework";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function rootWith(config?: string): Promise<string> {
  const root = await createTempDir("acme-framework-kind-");
  roots.push(root);
  if (config !== undefined) {
    await fs.mkdir(path.dirname(frameworkConfigPath(root)), { recursive: true });
    await fs.writeFile(frameworkConfigPath(root), config, "utf8");
  }
  return root;
}

describe("readFrameworkKind", () => {
  test("is absent without a framework.yaml", async () => {
    expect(await readFrameworkKind(await rootWith())).toEqual({ kind: "absent" });
  });

  test("is unreadable when the file does not parse", async () => {
    expect(await readFrameworkKind(await rootWith("type: [companion\n"))).toEqual({
      kind: "unreadable",
    });
  });

  test("is unreadable when the file cannot be read", async () => {
    const failing = async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    expect(await readFrameworkKind(await rootWith(), failing)).toEqual({ kind: "unreadable" });
  });

  test("is unreadable for an unknown type", async () => {
    expect(await readFrameworkKind(await rootWith("type: acme\n"))).toEqual({
      kind: "unreadable",
    });
  });

  test("reads an explicit companion", async () => {
    expect(await readFrameworkKind(await rootWith("type: companion\n"))).toEqual({
      kind: "declared",
      type: "companion",
      explicit: true,
    });
  });

  test("counts a file without type as an implicit companion", async () => {
    expect(await readFrameworkKind(await rootWith("allowedAgents: []\n"))).toEqual({
      kind: "declared",
      type: "companion",
      explicit: false,
    });
  });

  test("reads a hub and a working repository", async () => {
    expect(await readFrameworkKind(await rootWith("type: hub\n"))).toEqual({
      kind: "declared",
      type: "hub",
      explicit: true,
    });
    expect(await readFrameworkKind(await rootWith("type: working\n"))).toEqual({
      kind: "declared",
      type: "working",
      explicit: true,
    });
  });
});
