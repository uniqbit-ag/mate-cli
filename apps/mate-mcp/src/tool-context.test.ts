import { expect, test } from "bun:test";

import { ToolRefusal } from "./guards";
import { runTool, type ToolContext } from "./tool-context";

function contextLogging(lines: string[]): ToolContext {
  return { log: (line: string) => lines.push(line) } as unknown as ToolContext;
}

test("a refusal reaches the client with its message", async () => {
  const lines: string[] = [];
  const result = await runTool(contextLogging(lines), "read_file", async () => {
    throw new ToolRefusal("src/a.ts: not found");
  });
  expect(result).toEqual({
    isError: true,
    content: [{ type: "text", text: "read_file: src/a.ts: not found" }],
  });
  expect(lines).toEqual([]);
});

test("another failure reaches the client without its message, which only the log names", async () => {
  const lines: string[] = [];
  const result = await runTool(contextLogging(lines), "read_file", async () => {
    throw new Error("EACCES: permission denied, open '/acme/home/repo/src/a.ts'");
  });
  expect(result).toEqual({
    isError: true,
    content: [{ type: "text", text: "read_file: failed, the server log names the cause" }],
  });
  expect(lines).toEqual(["read_file: EACCES: permission denied, open '/acme/home/repo/src/a.ts'"]);
});
