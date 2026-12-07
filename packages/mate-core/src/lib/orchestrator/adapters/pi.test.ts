import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  getActiveDistribution,
  resetActiveDistribution,
  setActiveDistribution,
} from "../../../distribution";
import { writeFrictionSwitch } from "../../../runtime/friction-switch";
import { mateHome } from "../../../runtime/runtime-directory";
import type { PrepareResult } from "../session-prepare";
import { LaunchPreflightError } from "../types";
import type { AdapterContext } from "./base";
import { PiAdapter } from "./pi";
import { withEnv } from "../../../../../../test/fixtures";

const tempRoots: string[] = [];

afterEach(async () => {
  resetActiveDistribution();
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

/** A distribution asset root that ships a `pi-extension/` folder, with or without its entry. */
async function useExtensionAssets(options: { withEntry: boolean }): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-adapter-assets-"));
  tempRoots.push(root);
  await fs.mkdir(path.join(root, "pi-extension"), { recursive: true });
  if (options.withEntry) {
    await fs.writeFile(path.join(root, "pi-extension", "index.ts"), "export default () => {};\n");
  }
  const { config, registry } = getActiveDistribution();
  setActiveDistribution({ config: { ...config, assetRoots: [root] }, registry });
}

const context: AdapterContext = {
  repository: { id: "app", path: "/tmp/app" },
  launchWorkingDirectory: "/tmp/app",
  allowedAgents: ["pi"],
  companionPath: "/tmp/companion",
  capabilities: [],
};

const MIN_VERSION_MESSAGE = /1\.7\.0/;

describe("PiAdapter launch", () => {
  test("is an interactive pi launch", () => {
    const adapter = new PiAdapter(() => "1.7.0");

    expect(adapter.toolName).toBe("pi");
    expect(adapter.interactive).toBe(true);
  });

  test("loads the runtime-directory extension entry ahead of the operator's arguments", () => {
    const entry = path.join(mateHome(), "runtime", "pi-extension", "index.ts");

    expect(new PiAdapter(() => "1.7.0").buildArgs(context, ["--model", "x"])).toEqual([
      "-e",
      entry,
      "--model",
      "x",
    ]);
  });

  test("passes the companion's environment and a guidance payload to pi", async () => {
    const previous = process.env.MATE_GUIDANCE_JSON;
    process.env.MATE_GUIDANCE_JSON = '{"stale":true}';
    try {
      const launch = await new PiAdapter(() => "1.7.0").prepareLaunch(context, ["--model", "x"]);

      expect(launch.command).toBe("pi");
      expect(launch.args.slice(-2)).toEqual(["--model", "x"]);
      for (const name of [
        "MATE_ARTIFACT_PATH",
        "MATE_REPO_PATH",
        "MATE_REPO_ID",
        "MATE_WRAPPER_BIN_PATH",
        "MATE_POLICY_JSON",
        "MATE_GUIDANCE_JSON",
      ]) {
        expect(launch.env[name]).toBeTruthy();
      }
      expect(launch.env.PATH?.startsWith(launch.env.MATE_WRAPPER_BIN_PATH ?? "?")).toBe(true);
      expect(JSON.parse(launch.env.MATE_GUIDANCE_JSON ?? "{}").version).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.MATE_GUIDANCE_JSON;
      else process.env.MATE_GUIDANCE_JSON = previous;
    }
  });

  test("the payload carries the friction section and the declared workflow stages, as OpenCode's does", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "pi-adapter-home-"));
    const companion = await fs.mkdtemp(path.join(os.tmpdir(), "pi-adapter-companion-"));
    tempRoots.push(home, companion);
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "workflow.yaml"),
      [
        "version: 1",
        "stages:",
        "  - id: apply",
        "    steps: [{ skill: acme-verify }]",
        "  - id: submit",
        "    artifact: openspec",
        "    steps: [{ skill: mate-submit-change }]",
        "  - id: publish",
        "    steps: [{ skill: mate-publish-artifact }]",
        "",
      ].join("\n"),
    );
    writeFrictionSwitch(true, home);

    const launch = await withEnv({ HOME: home }, () =>
      new PiAdapter(() => "1.7.0").prepareLaunch({ ...context, companionPath: companion }, []),
    );

    const payload = launch.env.MATE_GUIDANCE_JSON ?? "";
    expect(payload).toContain("## Friction");
    expect(payload).toContain("workflow-stages");
  });

  test("a companion-scope launch carries no repository variables but still the payload", async () => {
    const launch = await new PiAdapter(() => "1.7.0").prepareLaunch(
      { ...context, repository: undefined, launchWorkingDirectory: "/tmp/companion" },
      [],
    );

    expect(launch.env.MATE_REPO_PATH).toBeUndefined();
    expect(launch.env.MATE_REPO_ID).toBeUndefined();
    expect(JSON.parse(launch.env.MATE_GUIDANCE_JSON ?? "{}").version).toBe(1);
  });
});

describe("PiAdapter preflight", () => {
  test.each(["1.6.9", "1.4.0", "0.9.0", "unknown", ""])(
    "refuses pi %p and names 1.7.0",
    async (output) => {
      await useExtensionAssets({ withEntry: true });

      const failure = new PiAdapter(() => output).validateLaunch(context);

      await expect(failure).rejects.toBeInstanceOf(LaunchPreflightError);
      await expect(failure).rejects.toThrow(MIN_VERSION_MESSAGE);
    },
  );

  test("refuses a pi that cannot run and names 1.7.0", async () => {
    await useExtensionAssets({ withEntry: true });

    const failure = new PiAdapter(() => undefined).validateLaunch(context);

    await expect(failure).rejects.toBeInstanceOf(LaunchPreflightError);
    await expect(failure).rejects.toThrow(/not installed|failed/);
    await expect(failure).rejects.toThrow(MIN_VERSION_MESSAGE);
  });

  test.each(["1.7.0", "1.10.2", "2.0.0", "pi 1.7.1"])("accepts pi %p", async (output) => {
    await useExtensionAssets({ withEntry: true });

    await expect(new PiAdapter(() => output).validateLaunch(context)).resolves.toBeUndefined();
  });

  test("refuses a launch whose bundled extension entry is missing", async () => {
    await useExtensionAssets({ withEntry: false });

    const failure = new PiAdapter(() => "1.7.0").validateLaunch(context);

    await expect(failure).rejects.toBeInstanceOf(LaunchPreflightError);
    await expect(failure).rejects.toThrow(/index\.ts/);
    await expect(failure).rejects.toThrow(/[Rr]einstall/);
  });
});

function failedPrepare(overrides: Partial<PrepareResult> = {}): PrepareResult {
  return {
    ok: false,
    mode: "attended",
    runtime: "pi",
    runtimes: ["pi"],
    repositoryId: "repo",
    companionPath: "/tmp/companion",
    steps: [
      { step: "working-target", outcome: "ok", detail: "current" },
      { step: "preflight", outcome: "failed", detail: "acme" },
      { step: "git-sync", outcome: "failed" },
    ],
    warnings: [],
    failure: new Error("acme"),
    ...overrides,
  };
}

describe("a failed pi prepare", () => {
  test("in a Working Repository reads as one summary naming pi", () => {
    const failure = new PiAdapter(() => "1.7.0").launchFailure(failedPrepare());

    expect(failure).toBeInstanceOf(LaunchPreflightError);
    expect((failure as Error).message).toBe(
      ["mate: preparing repo for pi failed.", "- preflight: acme", "- git-sync: failed"].join("\n"),
    );
  });

  test("without a repository raises the failed step's own error", () => {
    const own = new Error("acme");

    const failure = new PiAdapter(() => "1.7.0").launchFailure(
      failedPrepare({ repositoryId: undefined, failure: own }),
    );

    expect(failure).toBe(own);
  });
});
