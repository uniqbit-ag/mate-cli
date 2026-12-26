import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  canonicalPath,
  fromGitBashPath,
  isStrictlyWithin,
  isWithin,
  physicalPath,
} from "./physical-path";

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function linkFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "physical-path-")));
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

describe("fromGitBashPath", () => {
  test("on Windows, a Git Bash drive path becomes the drive path, for any drive letter case", () => {
    expect(fromGitBashPath("/c/acme/companion/design.md", "win32")).toBe(
      "C:\\acme\\companion\\design.md",
    );
    expect(fromGitBashPath("/D/acme", "win32")).toBe("D:\\acme");
    expect(fromGitBashPath("/e", "win32")).toBe("E:\\");
    expect(fromGitBashPath("/c/", "win32")).toBe("C:\\");
  });

  test("on Windows, a path that names no drive stays as written", () => {
    for (const target of [
      "/acme/design.md",
      "/cc/acme",
      "/c.md",
      "C:\\acme\\design.md",
      "C:/acme/design.md",
      "acme/design.md",
      "",
    ]) {
      expect(fromGitBashPath(target, "win32")).toBe(target);
    }
  });

  test("elsewhere, `/c/...` is an ordinary absolute path", () => {
    expect(fromGitBashPath("/c/acme/design.md", "darwin")).toBe("/c/acme/design.md");
    expect(fromGitBashPath("/c/acme/design.md", "linux")).toBe("/c/acme/design.md");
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
