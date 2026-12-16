import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Glob } from "bun";

import { channels, logger } from "./logger";

let out: string[];
let err: string[];
let restore: () => void;

beforeEach(() => {
  out = [];
  err = [];
  const spies = [
    spyOn(channels, "out").mockImplementation((text) => void out.push(Bun.stripANSI(text))),
    spyOn(channels, "err").mockImplementation((text) => void err.push(Bun.stripANSI(text))),
  ];
  restore = () => spies.forEach((spy) => spy.mockRestore());
});

afterEach(() => restore());

test("results go to stdout", () => {
  logger.info("plain");
  logger.info();
  logger.success("Linked");
  logger.facts([["Companion", "/work/acme"]]);
  expect(out).toEqual(["plain", "", "✓ Linked", "  Companion  /work/acme"]);
  expect(err).toEqual([]);
});

test("notes and problems go to stderr", () => {
  logger.note("plain");
  logger.warning("no upstream");
  logger.error("no companion");
  expect(err[0]).toBe("plain");
  expect(err[1]).toEndWith("no upstream");
  expect(err[2]).toEndWith("no companion");
  expect(out).toEqual([]);
});

test("only `fail` makes the command fail", () => {
  logger.error("no companion");
  expect(process.exitCode ?? 0).toBe(0);
  logger.fail("no companion");
  expect(process.exitCode).toBe(1);
  expect(err[1]).toBe(err[0]!);
});

test("commands write to no stream themselves", async () => {
  const allowed = new Set(["logger.ts", "write-json-stdout.ts"]);
  const files = [...new Glob("**/*.{ts,tsx}").scanSync(import.meta.dir)].filter(
    (file) => !file.includes(".test.") && !allowed.has(file),
  );
  const writers: string[] = [];
  for (const file of files) {
    const text = await Bun.file(`${import.meta.dir}/${file}`).text();
    if (/process\.std(out|err)\.write\(/.test(text)) writers.push(file);
  }
  expect(writers).toEqual([]);
});
