/** @test-requires sockets */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  DEFAULT_TEST_TIMEOUT_MS,
  createScenario,
  installCompanion,
  runMate,
  setupCompanion,
  removeScenarios,
} from "./cli-e2e-support";

setDefaultTimeout(DEFAULT_TEST_TIMEOUT_MS);
afterEach(removeScenarios);

describe("mate CLI e2e: retired capability commands and validation", () => {
  test("cap reports retired TokenSave and Graphify commands clearly", async () => {
    const scenario = await createScenario("mate-cli-e2e-cap-retired-");
    expect((await setupCompanion(scenario)).exitCode).toBe(0);
    expect((await installCompanion(scenario)).exitCode).toBe(0);

    for (const command of ["tokensave", "graphify", "index", "sync"]) {
      const result = await runMate(scenario, {
        cwd: scenario.companion,
        args: ["cap", command],
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`mate cap ${command}`);
      expect(result.stderr).toContain("removed");
    }
  });

  test("cap rejects unknown capability names", async () => {
    const scenario = await createScenario("mate-cli-e2e-cap-unknown-");
    expect((await setupCompanion(scenario)).exitCode).toBe(0);
    expect((await installCompanion(scenario)).exitCode).toBe(0);

    const result = await runMate(scenario, {
      cwd: scenario.companion,
      args: ["cap", "unknown"],
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unknown capability command");
  });

  test("top-level setup is rejected", async () => {
    const scenario = await createScenario("mate-cli-e2e-setup-top-level-rejected-");
    expect((await setupCompanion(scenario)).exitCode).toBe(0);
    expect((await installCompanion(scenario)).exitCode).toBe(0);

    const result = await runMate(scenario, {
      cwd: scenario.companion,
      args: ["setup"],
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Unknown command: setup");
  });
});
