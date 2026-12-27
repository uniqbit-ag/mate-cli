import { expect, test } from "bun:test";

import { isLockContention } from "./lock-contention";

const failure = (code: string) => Object.assign(new Error(code), { code });

test("an existing lock is contention everywhere", () => {
  expect(isLockContention(failure("EEXIST"), "linux")).toBe(true);
  expect(isLockContention(failure("EEXIST"), "win32")).toBe(true);
});

test("a permission error is contention on Windows only", () => {
  expect(isLockContention(failure("EPERM"), "win32")).toBe(true);
  expect(isLockContention(failure("EPERM"), "linux")).toBe(false);
  expect(isLockContention(failure("ENOENT"), "win32")).toBe(false);
});
