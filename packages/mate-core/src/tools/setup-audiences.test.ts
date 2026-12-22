import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { getActiveDistribution, setActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import { ConfigStore } from "../lib/orchestrator/config-store";
import type { FrameworkConfig, PluginDeclaration } from "../lib/orchestrator/types";
import * as hydrateModule from "./setup/dynamic-plugins/hydrate";
import * as installModule from "./setup/dynamic-plugins/install";
import type { CapabilityPlugin } from "./setup/plugin";
import { createGitignorePlugin } from "./setup/plugins/gitignore";
import { createClaudePlugin } from "./setup/providers/claude";
import { createOpenCodePlugin } from "./setup/providers/opencode";
import { PluginRegistry } from "./setup/registry";
import { executeSetup, renderAudienceClaudeMcpServers } from "./setup";

const installCalls: Array<[workspace: string, packages: string[]]> = [];
const spies: Array<{ mockRestore: () => void }> = [];

const originalHome = process.env.HOME;
const originalAudience = process.env.MATE_AUDIENCE;
let home: string;
let companion: string;

beforeEach(async () => {
  installCalls.length = 0;
  spies.push(
    spyOn(installModule, "installDeclaredPlugins").mockImplementation(
      async (workspaceRoot: string, declarations: PluginDeclaration[]) => {
        installCalls.push([
          workspaceRoot.slice(workspaceRoot.lastIndexOf(`${path.sep}.mate${path.sep}`) + 1),
          declarations.map((d) => d.package),
        ]);
        return [];
      },
    ),
    spyOn(hydrateModule, "hydrateDynamicPlugins").mockImplementation(async () => {}),
  );
  home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-setup-audiences-"));
  process.env.HOME = home;
  delete process.env.MATE_AUDIENCE;
  companion = path.join(home, "companion");
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate", "config", "framework.yaml"),
    JSON.stringify({
      allowedAgents: [],
      packageManagers: [],
      capabilities: [],
      plugins: [{ package: "@acme/base", version: "1.0.0" }],
      audiences: { ba: { plugins: [{ package: "@acme/analyst", version: "1.0.0" }] } },
    }),
  );
});

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  await fs.rm(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalAudience === undefined) delete process.env.MATE_AUDIENCE;
  else process.env.MATE_AUDIENCE = originalAudience;
});

test("setup installs the base plugins, plus the selected audience's in its own workspace", async () => {
  for (const audience of [undefined, "ba"]) {
    if (audience) process.env.MATE_AUDIENCE = audience;
    else delete process.env.MATE_AUDIENCE;
    await executeSetup({}, { cwd: companion });
  }

  expect(installCalls).toEqual([
    [path.join(".mate", "plugins"), ["@acme/base"]],
    [path.join(".mate", "plugins"), ["@acme/base"]],
    [path.join(".mate", "plugins", "audiences", "ba"), ["@acme/analyst"]],
  ]);
});

test("setup keeps the audiences block in the saved configuration", async () => {
  await executeSetup({}, { cwd: companion });

  const saved = await fs.readFile(
    path.join(companion, ".mate", "config", "framework.yaml"),
    "utf8",
  );
  expect(saved).toContain("audiences:");
  expect(saved).toContain("@acme/analyst");
  expect(saved.match(/@acme\/analyst/g)).toHaveLength(1);
});

async function filesContaining(root: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (file.includes(needle)) hits.push(file);
    else if (entry.isFile() && (await fs.readFile(file, "utf8")).includes(needle)) hits.push(file);
  }
  return hits;
}

function contributingCapability(id: string, skillSource: string): CapabilityPlugin {
  const contributions = {
    mcpServers: [{ name: `${id}-docs`, command: `${id}-mcp` }],
    guidanceSections: [{ content: `${id} guidance` }],
    skillTrees: [{ name: `${id}-skill`, sourceDir: skillSource }],
    agentDefinitions: [{ name: `${id}-agent`, content: `${id} agent` }],
  };
  return {
    id,
    kind: "capability",
    label: id,
    description: "",
    defaultSelected: false,
    isEnabled: () => true,
    async apply(ctx) {
      await ctx.mcp?.register({ name: `${id}-live`, command: `${id}-live-mcp` });
    },
    async teardown() {},
    gitignoreEntries: () => [`/${id}-cache/`],
    getRuntimeContributions: () => ({ claude: contributions, opencode: contributions }),
  };
}

test("setup under an audience writes no audience plugin contribution and runs none of its hooks", async () => {
  const skillSource = path.join(home, "skill-source");
  await fs.mkdir(skillSource, { recursive: true });
  await fs.writeFile(path.join(skillSource, "SKILL.md"), "# skill\n");
  const audiencePlugin = contributingCapability("acme-reader", skillSource);
  const applied = spyOn(audiencePlugin, "apply");
  const registry = new PluginRegistry([
    createClaudePlugin(),
    createOpenCodePlugin(),
    createGitignorePlugin(FRAMEWORK_NAME),
    contributingCapability("acme-base", skillSource),
  ]);
  registry.register({
    plugin: audiencePlugin,
    policy: "optional",
    origin: { kind: "audience", name: "ba" },
  });
  const previous = getActiveDistribution();
  setActiveDistribution({ config: { runtime: "bun", version: "0.0.0" }, registry });
  process.env.MATE_AUDIENCE = "ba";
  try {
    await executeSetup({ allowedAgents: ["claude", "opencode"] }, { cwd: companion });
  } finally {
    setActiveDistribution(previous);
  }

  expect(applied).not.toHaveBeenCalled();
  expect(await filesContaining(home, "acme-reader")).toEqual([]);
  const written = await fs.readFile(path.join(companion, ".mcp.json"), "utf8");
  expect(written).toContain("acme-base-docs");
  expect(written).toContain("acme-base-live");
  expect(await fs.readFile(path.join(companion, ".gitignore"), "utf8")).toContain("acme-base");
});

test("a launch renders the audience plugins' declared Claude servers and no base one", async () => {
  const registry = new PluginRegistry([
    createClaudePlugin(),
    contributingCapability("acme-base", home),
  ]);
  registry.register({
    plugin: contributingCapability("acme-reader", home),
    policy: "optional",
    origin: { kind: "audience", name: "ba" },
  });

  const { servers } = await renderAudienceClaudeMcpServers(
    companion,
    { allowedAgents: ["claude"], capabilities: [] },
    "ba",
    registry,
  );

  expect(servers).toEqual({ "acme-reader-docs": { command: "acme-reader-mcp" } });
});

test("a launch renders the servers an audience enables in mcp.yaml", async () => {
  const configDir = path.join(companion, `.${FRAMEWORK_NAME}`, "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "framework.yaml"),
    "allowedAgents: [claude]\ncapabilities: []\naudiences:\n  ba: {}\n",
  );
  await fs.writeFile(
    path.join(configDir, "mcp.yaml"),
    [
      "servers:",
      "  acme-docs: { command: acme-docs-mcp }",
      "  acme-api: { command: acme-api-mcp }",
      "enabled: { servers: [acme-docs] }",
      "audiences:",
      "  ba: { enable: { servers: [acme-api] } }",
      "",
    ].join("\n"),
  );
  const config = await new ConfigStore(path.join(configDir, "framework.yaml")).load();

  const { servers } = await renderAudienceClaudeMcpServers(
    companion,
    config,
    "ba",
    new PluginRegistry([createClaudePlugin()]),
  );

  expect(servers).toEqual({ "acme-api": { command: "acme-api-mcp" } });
});

test("a launch leaves out an audience server the base set already delivers and names it", async () => {
  const registry = new PluginRegistry([createClaudePlugin()]);
  registry.register({
    plugin: contributingCapability("acme-reader", home),
    policy: "optional",
    origin: { kind: "audience", name: "ba" },
  });
  await fs.mkdir(companion, { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mcp.json"),
    JSON.stringify({ mcpServers: { "acme-reader-docs": { command: "acme-base-mcp" } } }),
  );

  const rendered = await renderAudienceClaudeMcpServers(
    companion,
    { allowedAgents: ["claude"], capabilities: [] },
    "ba",
    registry,
  );

  expect(rendered).toEqual({ servers: {}, shadowed: ["acme-reader-docs"] });
});

test("a launch refuses audience servers it cannot render faithfully", async () => {
  const failing: CapabilityPlugin = {
    ...contributingCapability("acme-broken", home),
    getRuntimeContributions: () => {
      throw new Error("acme-broken contributions failed");
    },
  };
  const registry = new PluginRegistry([createClaudePlugin()]);
  registry.register({
    plugin: failing,
    policy: "optional",
    origin: { kind: "audience", name: "ba" },
  });

  await expect(
    renderAudienceClaudeMcpServers(companion, { allowedAgents: ["claude"] }, "ba", registry),
  ).rejects.toThrow("acme-broken contributions failed");

  const clashing = new PluginRegistry([createClaudePlugin()]);
  clashing.register({
    plugin: contributingCapability("acme-reader", home),
    policy: "optional",
    origin: { kind: "audience", name: "ba" },
  });
  const config = {
    allowedAgents: ["claude"],
    mcpManager: { servers: { "acme-reader-docs": { command: "acme-catalog-mcp" } } },
  } as FrameworkConfig;

  await expect(renderAudienceClaudeMcpServers(companion, config, "ba", clashing)).rejects.toThrow(
    /"acme-reader-docs" \(also declared by the "acme-reader" Capability\)/,
  );
});

test("setup rejects an unknown audience before installing", async () => {
  process.env.MATE_AUDIENCE = "qa";

  await expect(executeSetup({}, { cwd: companion })).rejects.toThrow(/"qa".*ba/);

  expect(installCalls).toEqual([]);
});
