import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Glob } from "bun";

import { channels, print } from "./print";
import { facts, success } from "./output";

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
  print.info("plain");
  print.info();
  print.info(success("Linked"));
  print.info(facts([["Companion", "/work/acme"]]));
  expect(out).toEqual(["plain", "", "✓ Linked", "  Companion  /work/acme"]);
  expect(err).toEqual([]);
});

test("notes and problems go to stderr", () => {
  print.note("plain");
  print.warning("no upstream");
  print.error("no companion");
  expect(err[0]).toBe("plain");
  expect(err[1]).toEndWith("no upstream");
  expect(err[2]).toEndWith("no companion");
  expect(out).toEqual([]);
});

test("an error prints its detail and leaves the exit code to the command", () => {
  print.error("no companion", "Run `mate companion link` first.");
  expect(err).toHaveLength(1);
  expect(err[0]).toEndWith("no companion\nRun `mate companion link` first.");
  expect(process.exitCode ?? 0).toBe(0);
});

test("debug prints only with MATE_DEBUG", () => {
  const before = process.env.MATE_DEBUG;
  try {
    delete process.env.MATE_DEBUG;
    print.debug("hidden");
    process.env.MATE_DEBUG = "1";
    print.debug("shown");
  } finally {
    if (before === undefined) delete process.env.MATE_DEBUG;
    else process.env.MATE_DEBUG = before;
  }
  expect(err).toEqual(["shown"]);
  expect(out).toEqual([]);
});

test("commands write to no stream themselves", async () => {
  const allowed = new Set(["print.ts", "write-json-stdout.ts"]);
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
