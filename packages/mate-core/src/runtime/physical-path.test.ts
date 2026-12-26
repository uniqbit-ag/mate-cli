import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { canonicalPath, isStrictlyWithin, isWithin, physicalPath } from "./physical-path";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function linkFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "physical-path-")));
  tempRoots.push(root);
  const real = path.join(root, "outside", "companion");
  fs.mkdirSync(path.join(root, "outside", "sub"), { recursive: true });
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(root, "companion"), { recursive: true });
  fs.symlinkSync(path.join(root, "outside", "sub"), path.join(root, "forward"));
  return { root, real, configured: `${path.join(root, "forward")}/../companion` };
}

describe("physicalPath", () => {
  test("follows a link before the `..` after it", () => {
    const { real, configured } = linkFixture();
    expect(physicalPath(configured)).toBe(real);
  });
});

describe("canonicalPath", () => {
  test("a `link/..` spelling becomes where it leads, not the decoy it normalises to", () => {
    const { real, configured } = linkFixture();
    expect(canonicalPath(configured)).toBe(real);
  });

  test("a path without `..` is only normalised and made absolute", () => {
    const { root } = linkFixture();
    expect(canonicalPath(`${root}/./companion/`)).toBe(path.join(root, "companion"));
    expect(canonicalPath("relative/dir")).toBe(path.resolve("relative/dir"));
  });

  test("a `..` that no link changes keeps the normalised spelling", () => {
    const { root } = linkFixture();
    expect(canonicalPath(`${root}/outside/../companion`)).toBe(path.join(root, "companion"));
  });

  test("a path that does not exist stays as written, and empty stays empty", () => {
    const { root } = linkFixture();
    const missing = `${root}/forward/../missing`;
    expect(canonicalPath(missing)).toBe(missing);
    expect(canonicalPath("")).toBe("");
  });
});

test.each([
  ["a child", "/acme/hub/web", true, true],
  ["a child named with leading dots", "/acme/hub/..cache", true, true],
  ["the root itself", "/acme/hub", true, false],
  ["the direct parent", "/acme", false, false],
  ["a sibling that shares the prefix", "/acme/hub-old", false, false],
])("%s of a root", (_case, target, within, strictlyWithin) => {
  expect(isWithin(target, "/acme/hub")).toBe(within);
  expect(isStrictlyWithin(target, "/acme/hub")).toBe(strictlyWithin);
});
