import { expect, spyOn, test } from "bun:test";

import { runMcpCommand } from "./index";

test("mate mcp serve starts no server, names the package and the command, and writes nothing to stdout", () => {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const errSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const outSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  try {
    runMcpCommand();
  } finally {
    errSpy.mockRestore();
    outSpy.mockRestore();
  }
  expect(process.exitCode).toBe(1);
  expect(stderr.join("")).toContain("@uniqbit/mate-mcp");
  expect(stderr.join("")).toContain("mate-mcp serve");
  expect(stdout).toEqual([]);
});
