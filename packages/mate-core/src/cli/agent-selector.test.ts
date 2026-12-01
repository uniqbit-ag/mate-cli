import { describe, expect, test } from "bun:test";
import { selectAgent } from "./agent-selector";
import type { FoundAgent } from "../lib/triage/launch";
import { createTtyInput, createTtyOutput } from "../../test/helpers";

const agents: FoundAgent[] = [
  { agent: "claude", binary: "/acme/bin/claude", version: "2.1.0 (Claude Code)" },
  { agent: "opencode", binary: "/acme/bin/opencode", version: null },
];

async function runSelector(keys: string[]): Promise<{ result: FoundAgent | null; output: string }> {
  const stdin = createTtyInput();
  const stdout = createTtyOutput();
  const stderr = createTtyOutput();

  const promise = selectAgent(agents, { stdin, stdout, stderr });

  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const key of keys) {
    stdin.write(key);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const result = await promise;
  return { result, output: stdout.read()?.toString() ?? "" };
}

describe("selectAgent", () => {
  test("labels each agent with its version, or its name alone", async () => {
    const { output } = await runSelector(["\r"]);

    expect(output).toContain("Claude Code 2.1.0");
    expect(output).not.toContain("(Claude Code)");
    expect(output).toContain("OpenCode");
    expect(output).not.toContain("OpenCode null");
  });

  test("selects the first agent by default on enter", async () => {
    const { result } = await runSelector(["\r"]);

    expect(result).toEqual(agents[0]!);
  });
});
