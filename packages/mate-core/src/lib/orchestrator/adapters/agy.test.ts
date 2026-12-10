import { describe, expect, test } from "bun:test";

import type { PrepareResult } from "../session-prepare";
import { LaunchPreflightError } from "../types";
import { AgyAdapter } from "./agy";
import type { AdapterContext } from "./base";
import { versionStatus } from "./version-floor";

const context: AdapterContext = {
  repository: { id: "acme", path: "/tmp/acme" },
  launchWorkingDirectory: "/tmp/acme",
  allowedAgents: ["agy"],
  companionPath: "/tmp/acme-companion",
  capabilities: [],
};

const companionContext: AdapterContext = { ...context, repository: undefined };

describe("AgyAdapter launch", () => {
  test("is an interactive agy launch", () => {
    const adapter = new AgyAdapter(
      () => "1.5.16",
      () => true,
    );

    expect(adapter.toolName).toBe("agy");
    expect(adapter.interactive).toBe(true);
  });

  test("a working-repository launch adds the companion folder ahead of the operator's arguments", () => {
    expect(
      new AgyAdapter(
        () => "1.5.16",
        () => true,
      ).buildArgs(context, ["--model", "acme-model"]),
    ).toEqual(["--add-dir", "/tmp/acme-companion", "--model", "acme-model"]);
  });

  test("a companion launch adds no folder", () => {
    expect(
      new AgyAdapter(
        () => "1.5.16",
        () => true,
      ).buildArgs(companionContext, ["-c"]),
    ).toEqual(["-c"]);
  });

  test("names the runtime and the companion in the session environment", async () => {
    const previous = process.env.MATE_AGENT_RUNTIME;
    process.env.MATE_AGENT_RUNTIME = "claude";
    try {
      const launch = await new AgyAdapter(
        () => "1.5.16",
        () => true,
      ).prepareLaunch(context, []);

      expect(launch.command).toBe("agy");
      expect(launch.env.MATE_AGENT_RUNTIME).toBe("agy");
      expect(launch.env.MATE_ARTIFACT_PATH).toBe("/tmp/acme-companion");
      expect(launch.env.MATE_REPO_PATH).toBe("/tmp/acme");
    } finally {
      if (previous === undefined) delete process.env.MATE_AGENT_RUNTIME;
      else process.env.MATE_AGENT_RUNTIME = previous;
    }
  });

  test("refuses a missing agy and names the minimum version", async () => {
    const launch = new AgyAdapter(
      () => undefined,
      () => true,
    ).validateLaunch(context);

    await expect(launch).rejects.toBeInstanceOf(LaunchPreflightError);
    await expect(launch).rejects.toThrow(/agy is not installed[\s\S]*1\.5\.0/);
  });

  test("refuses an agy older than 1.5.0", async () => {
    await expect(
      new AgyAdapter(
        () => "agy 1.4.2",
        () => true,
      ).validateLaunch(context),
    ).rejects.toThrow(/agy agy 1\.4\.2 is not supported[\s\S]*1\.5\.0/);
  });

  test("accepts 1.5.0 and newer", async () => {
    for (const version of ["1.5.0", "1.5.16", "2.0.0"]) {
      await expect(
        new AgyAdapter(
          () => version,
          () => true,
        ).validateLaunch(context),
      ).resolves.toBeUndefined();
    }
  });

  test("refuses when the guard entry the hooks run is missing", async () => {
    await expect(
      new AgyAdapter(
        () => "1.5.16",
        () => false,
      ).validateLaunch(context),
    ).rejects.toThrow(/guard[\s\S]*is missing/);
  });

  test("a failed prepare of a repository reads as one Antigravity CLI summary", () => {
    const failure = new AgyAdapter(
      () => "1.5.16",
      () => true,
    ).launchFailure({
      runtime: "agy",
      runtimes: ["agy"],
      repositoryId: "acme",
      steps: [{ step: "working-target", outcome: "failed", detail: "acme broke" }],
      warnings: [],
    } as unknown as PrepareResult);

    expect(failure).toBeInstanceOf(LaunchPreflightError);
    expect((failure as Error).message).toContain("for Antigravity CLI failed");
    expect((failure as Error).message).toContain("acme broke");
  });
});

describe("versionStatus", () => {
  test("reads missing, unsupported and supported versions", () => {
    expect(versionStatus(undefined, [1, 5, 0])).toEqual({ status: "missing" });
    expect(versionStatus("agy 1.4.9", [1, 5, 0])).toEqual({
      status: "unsupported",
      version: "1.4.9",
    });
    expect(versionStatus("1.5.16", [1, 5, 0])).toEqual({ status: "ok", version: "1.5.16" });
  });
});
