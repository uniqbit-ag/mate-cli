import { afterEach, expect, spyOn, test } from "bun:test";

import { channels } from "../../print";
import { runMcpCommand } from "./index";

afterEach(() => {
  process.exitCode = 0;
});

test("mate mcp serve starts no server, names the package and the command, and writes nothing to stdout", () => {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const errSpy = spyOn(channels, "err").mockImplementation((line) => void stderr.push(line));
  const outSpy = spyOn(channels, "out").mockImplementation((line) => void stdout.push(line));
  try {
    runMcpCommand();
  } finally {
    errSpy.mockRestore();
    outSpy.mockRestore();
  }
  expect(process.exitCode).toBe(1);
  expect(stderr.join("\n")).toContain("@uniqbit/mate-mcp");
  expect(stderr.join("\n")).toContain("mate-mcp serve");
  expect(stdout).toEqual([]);
});
