import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { installLiveProgress } from "../../lib/live-progress";
import { getClaudePluginRoot } from "../../lib/package-paths";
import { AGY_MCP_DOCUMENT } from "../../runtime/runtime-document-manifest";
import {
  buildSetupInstallationPlan,
  collectRuntimeContributionInputs,
  executeSetupInstallationPlan,
} from "./engine";
import type {
  CapabilityPlugin,
  ProviderPlugin,
  RuntimeContributions,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "./plugin";

const tempRoots: string[] = [];

async function makeCompanion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "engine-reconcile-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function fakeProvider(id: string, log: string[]): ProviderPlugin {
  return {
    id,
    kind: "provider",
    label: id,
    description: id,
    defaultSelected: true,
    isEnabled: () => true,
    async apply() {
      log.push(`provider:${id}`);
    },
    async teardown() {},
  };
}

function declaringCapability(log: string[], enabled: boolean): CapabilityPlugin {
  return {
    id: "acme",
    kind: "capability",
    label: "Acme",
    description: "declares contributions",
    defaultSelected: false,
    isEnabled: () => enabled,
    async apply() {},
    async teardown() {},
    getRuntimeContributions() {
      log.push("collect:acme");
      return {
        claude: {
          hookGroups: [
            {
              event: "PreToolUse",
              marker: "acme-hook.sh",
              group: { matcher: "Bash", hooks: [{ type: "command", command: "acme-hook.sh" }] },
            },
          ],
          permissionEntries: ["mcp__acme__*"],
        },
        opencode: {
          mcpServers: [{ name: "acme", command: "acme", args: ["serve"] }],
        },
      };
    },
  };
}

async function runPlan(companionPath: string, plugins: (ProviderPlugin | CapabilityPlugin)[]) {
  const config = { allowedAgents: ["claude", "opencode"], capabilities: [] };
  const plan = buildSetupInstallationPlan(config, plugins);
  const ctx: SetupContext = {
    companionPath,
    config,
    mode: "setup",
    activeProviders: plan.activeProviders,
  };
  return executeSetupInstallationPlan(ctx, plugins, plan);
}

/** A Capability shipping a Claude plugin folder, written where Claude would load it. */
async function pluginFolderCapability(
  id: string,
  root: string,
  enabled: boolean,
): Promise<{ capability: CapabilityPlugin; folder: string }> {
  const folder = path.join(root, "plugins", id);
  await fs.mkdir(path.join(folder, ".claude-plugin"), { recursive: true });
  await fs.writeFile(path.join(folder, ".claude-plugin", "plugin.json"), `{"name":"${id}"}\n`);
  return {
    folder,
    capability: {
      id,
      kind: "capability",
      label: id,
      description: "ships a Claude plugin folder",
      defaultSelected: false,
      isEnabled: () => enabled,
      async apply() {},
      async teardown() {},
      getRuntimeContributions: () => ({ claude: { pluginDirectories: [{ path: folder }] } }),
    },
  };
}

describe("engine contribution reconciliation", () => {
  test("enabled capability contributions reach every active runtime after providers", async () => {
    const companionPath = await makeCompanion();
    const log: string[] = [];

    await runPlan(companionPath, [
      fakeProvider("claude", log),
      fakeProvider("opencode", log),
      declaringCapability(log, true),
    ]);

    expect(log.indexOf("provider:claude")).toBeLessThan(log.indexOf("collect:acme"));
    expect(log.indexOf("provider:opencode")).toBeLessThan(log.indexOf("collect:acme"));

    const settings = JSON.parse(
      await fs.readFile(path.join(companionPath, ".claude", "settings.local.json"), "utf8"),
    ) as { hooks: Record<string, unknown[]>; permissions: { allow: string[] } };
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "acme-hook.sh" }] },
    ]);
    expect(settings.permissions.allow).toContain("mcp__acme__*");

    const opencodeConfig = JSON.parse(
      await fs.readFile(path.join(companionPath, ".opencode", "opencode.json"), "utf8"),
    ) as { mcp: { servers: Record<string, unknown> } };
    expect(opencodeConfig.mcp.servers.acme).toEqual({
      type: "local",
      command: ["acme", "serve"],
      disabled: false,
    });
  });

  test("disabled capability contributions are torn down through each runtime", async () => {
    const companionPath = await makeCompanion();
    const log: string[] = [];

    await runPlan(companionPath, [
      fakeProvider("claude", log),
      fakeProvider("opencode", log),
      declaringCapability(log, true),
    ]);
    await runPlan(companionPath, [
      fakeProvider("claude", log),
      fakeProvider("opencode", log),
      declaringCapability(log, false),
    ]);

    const settings = JSON.parse(
      await fs.readFile(path.join(companionPath, ".claude", "settings.local.json"), "utf8"),
    ) as { hooks?: Record<string, unknown[]>; permissions?: { allow?: string[] } };
    expect(settings.hooks?.PreToolUse).toBeUndefined();
    expect(settings.permissions?.allow ?? []).not.toContain("mcp__acme__*");

    const opencodeConfig = JSON.parse(
      await fs.readFile(path.join(companionPath, ".opencode", "opencode.json"), "utf8"),
    ) as { mcp?: Record<string, unknown> };
    expect(opencodeConfig.mcp).toBeUndefined();
  });

  test("the pass returns enabled Capabilities' Claude plugin folders and no disabled one's", async () => {
    const companionPath = await makeCompanion();
    const log: string[] = [];
    const enabled = await pluginFolderCapability("acme", companionPath, true);
    const disabled = await pluginFolderCapability("beta", companionPath, false);

    const outcome = await runPlan(companionPath, [
      fakeProvider("claude", log),
      enabled.capability,
      disabled.capability,
    ]);

    expect(outcome.claudePluginFolders.launch).toEqual([enabled.folder]);
    expect(outcome.claudePluginFolders.loadWarnings).toEqual([]);
  });

  test("the pass leaves out Mate's bundled plugin, which the launch passes already", async () => {
    const companionPath = await makeCompanion();
    const { capability } = await pluginFolderCapability("acme", companionPath, true);
    const declaringBundled: CapabilityPlugin = {
      ...capability,
      getRuntimeContributions: () => ({
        claude: { pluginDirectories: [{ path: getClaudePluginRoot() }] },
      }),
    };

    const outcome = await runPlan(companionPath, [fakeProvider("claude", []), declaringBundled]);

    expect(outcome.claudePluginFolders.launch).toEqual([]);
    expect(outcome.claudePluginFolders.loadWarnings).toEqual([
      expect.stringContaining(getClaudePluginRoot()),
    ]);
  });

  test("a gathered plugin folder is named in no runtime file and printed by no warning", async () => {
    const companionPath = await makeCompanion();
    const log: string[] = [];
    const { capability } = await pluginFolderCapability("acme", companionPath, true);
    const broken: CapabilityPlugin = {
      ...capability,
      id: "broken",
      getRuntimeContributions: () => ({
        claude: { pluginDirectories: [{ path: path.join(companionPath, "nowhere") }] },
      }),
    };

    const outcome = await runPlan(companionPath, [
      fakeProvider("claude", log),
      fakeProvider("opencode", log),
      capability,
      broken,
    ]);

    expect(outcome.claudePluginFolders.loadWarnings).toHaveLength(1);
    expect(outcome.warnings).toEqual([]);
    const written = await Promise.all(
      [".claude/settings.local.json", ".mcp.json", "CLAUDE.md"].map((file) =>
        fs.readFile(path.join(companionPath, file), "utf8").catch(() => ""),
      ),
    );
    for (const content of written) {
      expect(content).not.toContain("plugins/acme");
      expect(content).not.toContain("nowhere");
    }
  });

  test("the pass publishes enabled folders as their own marketplace and withdraws it on disable", async () => {
    const companionPath = await makeCompanion();
    const enabled = await pluginFolderCapability("acme", companionPath, true);
    const disabled = await pluginFolderCapability("beta", companionPath, false);
    const marketplace = (folder: string) =>
      fs
        .readFile(path.join(folder, ".claude-plugin", "marketplace.json"), "utf8")
        .then((text) => JSON.parse(text) as { name: string })
        .catch(() => undefined);

    await runPlan(companionPath, [
      fakeProvider("claude", []),
      enabled.capability,
      disabled.capability,
    ]);
    const published = await marketplace(enabled.folder);
    await runPlan(companionPath, [
      fakeProvider("claude", []),
      { ...enabled.capability, isEnabled: () => false },
    ]);

    expect(published?.name).toBe("mate-plugin-acme");
    expect(await marketplace(disabled.folder)).toBeUndefined();
    expect(await marketplace(enabled.folder)).toBeUndefined();
  });

  test("the pass warns of a folder plain sessions cannot load, and leaves its file alone", async () => {
    const companionPath = await makeCompanion();
    const { capability, folder } = await pluginFolderCapability("acme", companionPath, true);
    const foreign = path.join(folder, ".claude-plugin", "marketplace.json");
    await fs.writeFile(foreign, `{"name":"tools","owner":{"name":"Acme"},"plugins":[]}\n`);

    const outcome = await runPlan(companionPath, [fakeProvider("claude", []), capability]);

    expect(outcome.claudePluginFolders.launch).toEqual([folder]);
    expect(outcome.claudePluginFolders.loadWarnings).toEqual([]);
    expect(
      outcome.claudePluginFolders.publication?.unpublished.map((entry) => entry.warning),
    ).toEqual([
      expect.stringMatching(
        /^acme: Claude plugin folder .* plain `claude` sessions do not load it\.$/,
      ),
    ]);
    expect(await fs.readFile(foreign, "utf8")).toBe(
      `{"name":"tools","owner":{"name":"Acme"},"plugins":[]}\n`,
    );
  });

  const invalidMarkers: [string, RuntimeContributions][] = [
    [
      "an empty group marker",
      {
        hookGroups: [
          {
            event: "PreToolUse",
            marker: "",
            group: { hooks: [{ type: "command", command: "acme-hook.sh" }] },
          },
        ],
      },
    ],
    ["a whitespace-only hookMarkers entry", { hookMarkers: ["  "] }],
  ];

  describe.each(invalidMarkers)("%s", (_label, claude) => {
    const invalid = (): CapabilityPlugin => ({
      ...declaringCapability([], true),
      getRuntimeContributions: () => ({ claude }),
    });

    test("fails the pass naming the Capability and leaves a user hook group alone", async () => {
      const companionPath = await makeCompanion();
      const settingsPath = path.join(companionPath, ".claude", "settings.local.json");
      const before = `${JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "user-hook.sh" }] }] },
      })}\n`;
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(settingsPath, before, "utf8");

      await expect(runPlan(companionPath, [fakeProvider("claude", []), invalid()])).rejects.toThrow(
        /"acme".*invalid hook marker/,
      );
      expect(await fs.readFile(settingsPath, "utf8")).toBe(before);
    });

    test("hands the error to onContributionError", async () => {
      const companionPath = await makeCompanion();
      const plugins = [fakeProvider("claude", []), invalid()];
      const config = { allowedAgents: ["claude"], capabilities: [] };
      const plan = buildSetupInstallationPlan(config, plugins);
      const errors: [string, unknown][] = [];

      const inputs = await collectRuntimeContributionInputs(
        { companionPath, config, mode: "setup", activeProviders: plan.activeProviders },
        plugins,
        plan,
        (capabilityId, error) => errors.push([capabilityId, error]),
      );

      expect(inputs.get("claude")).toBeUndefined();
      expect(errors).toEqual([["acme", expect.any(Error)]]);
    });
  });
});

describe("runtime-neutral MCP servers under the reserved all key", () => {
  const search = { name: "acme-search", command: "acme-search", args: ["serve"] };
  const local = { name: "acme-oc", command: "acme-oc" };

  function neutralCapability(
    contributions: Record<string, RuntimeContributions>,
  ): CapabilityPlugin {
    return {
      id: "acme",
      kind: "capability",
      label: "Acme",
      description: "declares neutral MCP servers",
      defaultSelected: false,
      isEnabled: () => true,
      async apply() {},
      async teardown() {},
      getRuntimeContributions: () => contributions,
    };
  }

  async function serversByRuntime(contributions: Record<string, RuntimeContributions>) {
    const companionPath = await makeCompanion();
    const plugins = [
      fakeProvider("claude", []),
      fakeProvider("opencode", []),
      fakeProvider("agy", []),
      neutralCapability(contributions),
    ];
    const config = { allowedAgents: ["claude", "opencode", "agy"], capabilities: [] };
    const plan = buildSetupInstallationPlan(config, plugins);
    const inputs = await collectRuntimeContributionInputs(
      { companionPath, config, mode: "setup", activeProviders: plan.activeProviders },
      plugins,
      plan,
    );
    return {
      runtimes: [...inputs.keys()],
      names: (runtime: string) =>
        inputs
          .get(runtime)
          ?.flatMap((input) => input.contributions.mcpServers ?? [])
          .map((s) => s.name),
    };
  }

  test("a neutral-only server reaches Claude, OpenCode and agy, and all reaches no Surface", async () => {
    const { runtimes, names } = await serversByRuntime({ all: { mcpServers: [search] } });

    expect(runtimes).not.toContain("all");
    expect(names("claude")).toEqual(["acme-search"]);
    expect(names("opencode")).toEqual(["acme-search"]);
    expect(names("agy")).toEqual(["acme-search"]);
    expect(names("pi")).toBeUndefined();
  });

  test("a runtime's own entry wins, even an empty one", async () => {
    const { names } = await serversByRuntime({
      all: { mcpServers: [search] },
      opencode: { mcpServers: [] },
    });

    expect(names("opencode")).toEqual([]);
    expect(names("claude")).toEqual(["acme-search"]);
  });

  test("agy keeps its OpenCode fallback beside the neutral servers", async () => {
    const { names } = await serversByRuntime({
      all: { mcpServers: [search] },
      opencode: { mcpServers: [local] },
    });

    expect(names("agy")).toEqual(["acme-search", "acme-oc"]);
    expect(names("opencode")).toEqual(["acme-oc"]);
  });

  test("a neutral server wins a name it shares with the OpenCode fallback", async () => {
    const { names } = await serversByRuntime({
      all: { mcpServers: [search] },
      opencode: { mcpServers: [{ ...local, name: "acme-search" }] },
    });

    expect(names("agy")).toEqual(["acme-search"]);
  });

  test("an empty all keeps the OpenCode fallback for agy", async () => {
    const { names } = await serversByRuntime({
      all: { mcpServers: [] },
      opencode: { mcpServers: [local] },
    });

    expect(names("agy")).toEqual(["acme-oc"]);
    expect(names("claude")).toBeUndefined();
  });

  test("any agy entry withholds the OpenCode fallback, but not the all servers", async () => {
    const withheld = await serversByRuntime({
      agy: { guidanceSections: [] },
      opencode: { mcpServers: [local] },
    });
    expect(withheld.names("agy")).toEqual([]);

    const neutral = await serversByRuntime({
      all: { mcpServers: [search] },
      agy: { guidanceSections: [] },
    });
    expect(neutral.names("agy")).toEqual(["acme-search"]);
  });

  test("the all type admits only mcpServers", () => {
    const declared: RuntimeContributionsByRuntime = {
      // @ts-expect-error guidanceSections is not allowed under all
      all: { mcpServers: [search], guidanceSections: [] },
    };
    expect(Object.keys(declared)).toEqual(["all"]);
  });

  test("ignores an undefined key under all", async () => {
    const { names } = await serversByRuntime({
      all: { mcpServers: [search], guidanceSections: undefined, hookGroups: [] },
    });

    expect(names("claude")).toEqual(["acme-search"]);
  });

  test("rejects anything but mcpServers under all", async () => {
    await expect(
      serversByRuntime({
        all: { mcpServers: [search], guidanceSections: [{ content: "acme" }] },
      }),
    ).rejects.toThrow('declares guidanceSections under the runtime-neutral key "all"');
  });

  test("without all, agy still receives the OpenCode servers", async () => {
    const { names } = await serversByRuntime({ opencode: { mcpServers: [local] } });

    expect(names("agy")).toEqual(["acme-oc"]);
    expect(names("claude")).toBeUndefined();
  });

  test("a neutral server is written to the Claude and OpenCode configs", async () => {
    const companionPath = await makeCompanion();

    await runPlan(companionPath, [
      fakeProvider("claude", []),
      fakeProvider("opencode", []),
      neutralCapability({ all: { mcpServers: [search] } }),
    ]);

    const claude = JSON.parse(await fs.readFile(path.join(companionPath, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    const opencode = JSON.parse(
      await fs.readFile(path.join(companionPath, ".opencode", "opencode.json"), "utf8"),
    ) as { mcp: { servers: Record<string, unknown> } };
    expect(Object.keys(claude.mcpServers)).toContain("acme-search");
    expect(Object.keys(opencode.mcp.servers)).toContain("acme-search");
  });

  test("a broken local agy MCP config warns and the withdrawal still leaves Claude and OpenCode", async () => {
    const companionPath = await makeCompanion();
    const providers = ["claude", "opencode", "agy"].map((id) => fakeProvider(id, []));
    await runPlan(companionPath, [
      ...providers,
      neutralCapability({ all: { mcpServers: [search] } }),
    ]);
    const agyConfig = path.join(companionPath, ...AGY_MCP_DOCUMENT.split("/"));
    await fs.mkdir(path.dirname(agyConfig), { recursive: true });
    await fs.writeFile(agyConfig, "{ broken", "utf8");

    const config = {
      allowedAgents: ["claude", "opencode", "agy"],
      capabilities: [],
      audiences: { team: { capabilities: [{ name: "acme" }] } },
    };
    const plan = buildSetupInstallationPlan(config, providers);
    const emitted: string[] = [];
    const restore = installLiveProgress({
      warn: (message) => emitted.push(message),
      releaseTerminal() {},
    });
    try {
      await executeSetupInstallationPlan(
        { companionPath, config, mode: "setup", activeProviders: plan.activeProviders },
        providers,
        plan,
        [neutralCapability({ all: { mcpServers: [search] } })],
      );
    } finally {
      restore();
    }

    expect(emitted).toContain(
      `could not remove withdrawn MCP server "acme-search": ${agyConfig} is not valid JSON; fix or remove it so mate can update it.`,
    );
    const claude = JSON.parse(await fs.readFile(path.join(companionPath, ".mcp.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    const opencode = JSON.parse(
      await fs.readFile(path.join(companionPath, ".opencode", "opencode.json"), "utf8"),
    ) as { mcp?: { servers?: Record<string, unknown> } };
    expect(Object.keys(claude.mcpServers ?? {})).not.toContain("acme-search");
    expect(Object.keys(opencode.mcp?.servers ?? {})).not.toContain("acme-search");
    expect(await fs.readFile(agyConfig, "utf8")).toBe("{ broken");
  });
});
