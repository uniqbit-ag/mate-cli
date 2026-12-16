import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { runArtifactCommand } from "../artifact/artifact";
import { runCompanionCommand } from "../companion/companion";
import { runFrictionCommand } from "../friction";
import { runWorkflowCommand } from "../workflow/workflow";
import { runWorkingCommand } from "../working/working";
import { channels } from "../../logger";

let stderr: string[] = [];

afterEach(() => {
  stderr = [];
});

const groups: [string, () => Promise<void>][] = [
  ["artifact", () => runArtifactCommand(undefined, [])],
  ["companion", () => runCompanionCommand(undefined, [])],
  ["friction", () => runFrictionCommand(undefined, [])],
  ["working", () => runWorkingCommand(undefined, [])],
  ["workflow", () => runWorkflowCommand(undefined, [], { stderr: (line) => stderr.push(line) })],
];

describe("a command group without a subcommand", () => {
  test.each(groups)("mate %s names its subcommands and exits 1", async (group, run) => {
    const error = spyOn(channels, "err").mockImplementation((line: string) => {
      stderr.push(line);
    });
    try {
      await run();
    } finally {
      error.mockRestore();
    }

    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toStartWith(`mate: ${group} command required. Use \`mate ${group} `);
    expect(process.exitCode).toBe(1);
  });
});
