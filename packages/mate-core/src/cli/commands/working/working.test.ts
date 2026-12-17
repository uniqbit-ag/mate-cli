import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { resetActiveDistribution, setActiveDistribution } from "../../../distribution";
import { PluginRegistry } from "../../../tools/setup/registry";
import * as cleanup from "./cleanup";
import { runWorkingCommand } from "./working";
import * as worktree from "./worktree";
import { channels } from "../../print";

beforeEach(() => {
  setActiveDistribution({
    config: { runtime: "bun", version: "test" },
    registry: new PluginRegistry([]),
  });
});

afterEach(() => {
  resetActiveDistribution();
});

describe("runWorkingCommand", () => {
  test("dispatches cleanup", async () => {
    const run = spyOn(cleanup, "runWorkingCleanupCommand").mockImplementation(async () => {});
    try {
      await runWorkingCommand("cleanup", []);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      run.mockRestore();
    }
  });

  test("dispatches worktree", async () => {
    const run = spyOn(worktree, "runWorkingWorktreeCommand").mockImplementation(async () => {});
    try {
      await runWorkingCommand("worktree", ["acme-login"]);
      expect(run).toHaveBeenCalledWith(["acme-login"]);
    } finally {
      run.mockRestore();
    }
  });

  test("rejects unknown subcommands", async () => {
    const error = spyOn(channels, "err").mockImplementation(() => {});
    try {
      await runWorkingCommand("nope", []);
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith("mate: Unknown working command: nope");
    } finally {
      error.mockRestore();
    }
  });
});
