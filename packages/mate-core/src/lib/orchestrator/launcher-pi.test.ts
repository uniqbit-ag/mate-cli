import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { resetActiveDistribution, setActiveDistribution } from "../../distribution";
import { PluginRegistry } from "../../tools/setup/registry";
import type { AdapterContext } from "./adapters/base";
import { PiAdapter } from "./adapters/pi";
import type { LaunchContext } from "./framework-context";
import { CompanionRegistryStore } from "./companion-registry-store";
import { ConfigStore } from "./config-store";
import { FrameworkLauncher, launcherDeps } from "./launcher";
import { CompanionStore } from "./repository-link";
import { ToolNotAllowedError, type LaunchRequest } from "./types";

class TestPiAdapter extends PiAdapter {
  readonly validated = mock(async (_context: AdapterContext) => {});
  readonly started = mock(async (_context: AdapterContext, _args: string[]) => ({
    exitCode: 0,
    stdout: "ok",
    stderr: "",
  }));

  override async validateLaunch(context: AdapterContext): Promise<void> {
    await this.validated(context);
    await super.validateLaunch(context);
  }

  override async run(context: AdapterContext, args: string[]) {
    return this.started(context, args);
  }
}

const original = { prepareSession: launcherDeps.prepareSession };
const prepared: string[] = [];

const tempRoots: string[] = [];
const spies: Array<{ mockRestore: () => void }> = [];

/** The extension entry ships with a later part of the package; the launch only needs it to exist. */
async function bundledExtensionRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "launcher-pi-assets-"));
  tempRoots.push(root);
  await fs.mkdir(path.join(root, "pi-extension"));
  await fs.writeFile(path.join(root, "pi-extension", "index.ts"), "export default () => {};\n");
  return root;
}

function piLauncher(
  allowedAgents: string[],
  adapter?: PiAdapter,
  assetRoots?: string[],
  wrap: { detail: string; runtimes?: string[] } = { detail: "current" },
) {
  setActiveDistribution({
    config: { runtime: "bun", version: "1.0.0", ...(assetRoots ? { assetRoots } : {}) },
    registry: new PluginRegistry([]),
  });
  const launcher = new FrameworkLauncher() as unknown as Pick<
    FrameworkLauncher,
    keyof FrameworkLauncher
  > & {
    adapters: Map<string, unknown>;
    resolveConfig(): Promise<LaunchContext>;
  };
  if (adapter) launcher.adapters.set("pi", adapter);
  const configStore = new ConfigStore("/tmp/companion/.mate/config/framework.yaml");
  configStore.load = async () => ({ allowedAgents, capabilities: [], git: "auto" });
  launcher.resolveConfig = async () => ({
    companionPath: "/tmp/companion",
    repositoryId: "repo",
    contextKind: "working-repo",
    configStore,
    workingRepoStore: new CompanionRegistryStore("/tmp/companion/registry.yaml"),
  });
  spies.push(
    spyOn(CompanionStore.prototype, "getRepository").mockResolvedValue({
      id: "repo",
      path: "/tmp/repo",
    }),
  );
  launcherDeps.prepareSession = mock(async (input: { runtime: string; mode: string }) => {
    prepared.push(`${input.runtime}:${input.mode}`);
    return {
      ok: true,
      mode: input.mode,
      runtime: input.runtime,
      runtimes: [input.runtime],
      repositoryId: "repo",
      companionPath: "/tmp/companion",
      steps: [
        {
          step: "working-target" as const,
          outcome: "ok" as const,
          detail: wrap.detail,
          ...(wrap.runtimes ? { runtimes: wrap.runtimes } : {}),
        },
      ],
      warnings: [],
    };
  }) as never;
  return launcher;
}

function request(overrides: Partial<LaunchRequest> = {}): LaunchRequest {
  return { tool: "pi", args: ["--model", "x"], ...overrides };
}

beforeEach(() => {
  prepared.length = 0;
});

afterEach(async () => {
  Object.assign(launcherDeps, original);
  resetActiveDistribution();
  while (spies.length > 0) spies.pop()?.mockRestore();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("a managed pi launch", () => {
  test("the launcher ships a pi adapter", () => {
    const launcher = new FrameworkLauncher() as unknown as { adapters: Map<string, unknown> };

    expect(launcher.adapters.get("pi")).toBeInstanceOf(PiAdapter);
  });

  test("prepares attended for pi, preflights, then runs pi", async () => {
    const adapter = new TestPiAdapter(() => "1.7.0");
    const launcher = piLauncher(["pi"], adapter, [await bundledExtensionRoot()]);

    await (await launcher.prepare(request())).execute();

    expect(prepared).toEqual(["pi:attended"]);
    expect(adapter.validated).toHaveBeenCalled();
    expect(adapter.started).toHaveBeenCalledWith(expect.anything(), ["--model", "x"]);
  });

  test("a companion that does not allow pi refuses before anything is prepared", async () => {
    const adapter = new TestPiAdapter(() => "1.7.0");
    const launcher = piLauncher(["claude", "opencode"], adapter);

    const failure = launcher.prepare(request());

    await expect(failure).rejects.toBeInstanceOf(ToolNotAllowedError);
    await expect(failure).rejects.toThrow(/disallowed by policy: pi/);
    expect(prepared).toEqual([]);
    expect(adapter.started).not.toHaveBeenCalled();
  });

  test("a pi that is too old stops the launch before pi starts", async () => {
    const adapter = new TestPiAdapter(() => "1.6.0");
    const launcher = piLauncher(["pi"], adapter);

    await expect(launcher.prepare(request())).rejects.toThrow(/1\.7\.0/);
    expect(adapter.started).not.toHaveBeenCalled();
  });

  test("a launch for pi never falls through to the unsupported-adapter refusal", async () => {
    const launcher = piLauncher(["pi"]);
    const adapters = (launcher as unknown as { adapters: Map<string, unknown> }).adapters;

    expect(adapters.has("pi")).toBe(true);
    await expect(launcher.resolveLaunchPreview(request())).resolves.toEqual(
      expect.objectContaining({ tool: "pi", repositoryId: "repo" }),
    );
  });
});

describe("the wrap notice of a launch", () => {
  async function noticeFor(wrap: { detail: string; runtimes?: string[] }): Promise<string[]> {
    const adapter = new TestPiAdapter(() => "1.7.0");
    const launcher = piLauncher(["pi"], adapter, [await bundledExtensionRoot()], wrap);
    const errors = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await launcher.prepare(request());
      return errors.mock.calls.map((call) => String(call[0]).trimEnd());
    } finally {
      errors.mockRestore();
    }
  }

  test("names pi for a wrap pi's launch wrote", async () => {
    const lines = await noticeFor({
      detail: "updated (wrote .pi/extensions/mate.ts)",
      runtimes: ["pi"],
    });

    expect(lines).toContain("mate: wrapped repo for pi: updated (wrote .pi/extensions/mate.ts)");
  });

  test("keeps the Claude wording byte for byte", async () => {
    const lines = await noticeFor({ detail: "updated (wrote x)", runtimes: ["claude"] });

    expect(lines).toContain("mate: wrapped repo for Claude: updated (wrote x)");
  });

  test("keeps the OpenCode wording byte for byte", async () => {
    const lines = await noticeFor({ detail: "updated (wrote x)", runtimes: ["opencode"] });

    expect(lines).toContain("mate: wrapped repo for OpenCode: updated (wrote x)");
  });

  test("a wrap step without runtimes names the launch's runtime", async () => {
    const lines = await noticeFor({ detail: "updated (wrote x)" });

    expect(lines).toContain("mate: wrapped repo for pi: updated (wrote x)");
  });

  test("a current wrap is not reported", async () => {
    const lines = await noticeFor({ detail: "current", runtimes: ["pi"] });

    expect(lines.some((line) => line.includes("wrapped"))).toBe(false);
  });
});
