import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { CompanionResolver } from "../../../lib/orchestrator/repository-link";

import { PluginRegistry } from "../registry";
import type { Plugin } from "../plugin";
import type { PluginHost } from "./host";
import {
  dynamicPluginHydration,
  hydrateDynamicPlugins,
  resetDynamicPluginHydration,
} from "./hydrate";
import {
  audienceOrigin,
  localPluginsFilePath,
  LOCAL_PLUGIN_ORIGIN,
  pluginPackageRoot,
  type PluginOrigin,
  USER_PLUGIN_ORIGIN,
  userPluginsFilePath,
} from "./paths";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import type { CapabilityPlugin, SetupContext } from "../plugin";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

beforeEach(() => {
  resetDynamicPluginHydration();
});

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const PACKAGE = "@acme/custom-plugin";
const VERSION = "1.2.0";

const fakeHost: PluginHost = {
  apiVersion: 1,
  distribution: { name: "acme-mate", version: "0.0.1" },
  ensureCapabilityEnabled: async () => true,
};

const FACTORY_SOURCE = `
export default function createPlugin(config, host) {
  return {
    id: "acme-custom",
    kind: "capability",
    label: "Acme Custom",
    description: "test plugin",
    defaultSelected: false,
    isEnabled: (frameworkConfig) =>
      (frameworkConfig.capabilities ?? []).some((capability) => capability.name === "acme-custom"),
    apply: async () => {},
    teardown: async () => {},
    cliCommands: [{ name: "hello", description: "say hello", run: async () => {} }],
  };
}
`;

async function writeCompanion(options: {
  pluginsYaml?: string[];
  installed?: boolean;
  source?: string;
  audience?: string;
}): Promise<string> {
  const companionPath = await makeTempDir("hydrate-companion-");
  const configDir = path.join(companionPath, ".mate", "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "framework.yaml"),
    ["allowedAgents: []", ...(options.pluginsYaml ?? []), ""].join("\n"),
    "utf8",
  );
  if (options.installed !== false) {
    const root = pluginPackageRoot(
      companionPath,
      PACKAGE,
      audienceOrigin(options.audience ?? null),
    );
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: PACKAGE, version: VERSION, type: "module", main: "index.js" }),
      "utf8",
    );
    await fs.writeFile(path.join(root, "index.js"), options.source ?? FACTORY_SOURCE, "utf8");
  }
  return companionPath;
}

const DECLARED = ["plugins:", `  - package: "${PACKAGE}"`, '    version: "^1.0.0"'];

function makeRegistry(plugins: Plugin[] = []): PluginRegistry {
  return new PluginRegistry(plugins.map((plugin) => ({ plugin, policy: "required" as const })));
}

describe("hydrateDynamicPlugins", () => {
  test("registers and activates a declared plugin with the declared policy default", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED });
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toEqual([]);
    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
    expect(registry.getPolicy("acme-custom")).toBe("optional");
    expect(registry.getAll()[0].isEnabled({ allowedAgents: [], capabilities: [] })).toBe(true);
  });

  test("keeps prototype members of class-instance plugins when activating", async () => {
    const source = `
export default function createPlugin() {
  class AcmePlugin {
    id = "acme-custom";
    kind = "capability";
    label = "Acme Custom";
    description = "class plugin";
    defaultSelected = false;
    isEnabled() { return false; }
    async apply() {}
    async teardown() {}
  }
  return new AcmePlugin();
}
`;
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED, source });
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toEqual([]);
    const plugin = registry.getAll()[0];
    expect(plugin.isEnabled({ allowedAgents: [], capabilities: [] })).toBe(true);
    expect(typeof plugin.apply).toBe("function");
    expect(typeof plugin.teardown).toBe("function");
  });

  test("honors an explicit default policy", async () => {
    const companionPath = await writeCompanion({
      pluginsYaml: [...DECLARED, "    policy: default"],
    });
    const registry = makeRegistry();

    await hydrateDynamicPlugins({ companionPath, registry, host: fakeHost, warn: () => {} });

    expect(registry.getPolicy("acme-custom")).toBe("default");
  });

  test("no plugins entries is a silent no-op", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: [], installed: false });
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toEqual([]);
    expect(registry.getAll()).toEqual([]);
  });

  test("no companion resolves to a silent no-op", async () => {
    const cwd = await makeTempDir("hydrate-nocompanion-");
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      cwd,
      env: {},
      registry: makeRegistry(),
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toEqual([]);
  });

  test("declared-but-uninstalled plugin warns and keeps others working", async () => {
    const companionPath = await writeCompanion({
      pluginsYaml: [
        "plugins:",
        '  - package: "@acme/missing"',
        '    version: "1.0.0"',
        `  - package: "${PACKAGE}"`,
        '    version: "^1.0.0"',
      ],
    });
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("@acme/missing");
    expect(warnings[0]).toContain("install");
    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
  });

  test("required policy in a declaration is refused per-plugin", async () => {
    const companionPath = await writeCompanion({
      pluginsYaml: [...DECLARED, "    policy: required"],
    });
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("required");
    expect(registry.getAll()).toEqual([]);
  });

  test("cap namespace collision warns deterministically and first registration wins", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED });
    const builtin: Plugin = {
      id: "acme-custom",
      kind: "capability",
      label: "Built-in",
      description: "compiled-in plugin owning the namespace",
      defaultSelected: false,
      isEnabled: () => true,
      apply: async () => {},
      teardown: async () => {},
      cliCommands: [{ name: "hello", description: "built-in hello", run: async () => {} }],
    };
    const registry = makeRegistry([builtin]);
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("acme-custom");
    expect(warnings[0]).toContain(PACKAGE);
    expect(warnings[0]).toContain("first registration wins");
    expect(registry.getAll()[0]).toBe(builtin);
  });

  test("re-hydration in the same process does not double-register", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED });
    const registry = makeRegistry();

    await hydrateDynamicPlugins({ companionPath, registry, host: fakeHost, warn: () => {} });
    await hydrateDynamicPlugins({ companionPath, registry, host: fakeHost, warn: () => {} });

    expect(registry.getAll().length).toBe(1);
  });

  test("hydration never throws even when resolution explodes", async () => {
    const warnings: string[] = [];
    await hydrateDynamicPlugins({
      companionPath: "\0invalid",
      registry: makeRegistry(),
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });
    expect(warnings.length).toBeLessThanOrEqual(1);
  });
});

describe("hydrateDynamicPlugins audiences", () => {
  const AUDIENCE_ONLY = [
    "audiences:",
    "  ba:",
    "    plugins:",
    `      - package: "${PACKAGE}"`,
    '        version: "^1.0.0"',
  ];

  async function hydrate(companionPath: string, env: Record<string, string | undefined>) {
    const registry = makeRegistry();
    const warnings: string[] = [];
    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      env,
      warn: (message) => warnings.push(message),
    });
    return { registry, warnings };
  }

  test("an inactive audience's installed plugin is neither imported nor registered", async () => {
    const marker = path.join(await makeTempDir("hydrate-marker-"), "imported");
    const source = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n${FACTORY_SOURCE}`;
    const companionPath = await writeCompanion({
      pluginsYaml: AUDIENCE_ONLY,
      source,
      audience: "ba",
    });

    const { registry, warnings } = await hydrate(companionPath, {});

    expect(warnings).toEqual([]);
    expect(registry.getAll()).toEqual([]);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  test("the active audience's plugin registers from its own workspace", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: AUDIENCE_ONLY, audience: "ba" });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "ba" });

    expect(warnings).toEqual([]);
    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
    expect(registry.getEntries()[0]?.origin).toEqual({ kind: "audience", name: "ba" });
    expect(registry.baseEntries()).toEqual([]);
  });

  test("the audience declaration's own policy applies", async () => {
    const companionPath = await writeCompanion({
      pluginsYaml: [...AUDIENCE_ONLY, "        policy: default"],
      audience: "ba",
    });

    const { registry } = await hydrate(companionPath, { MATE_AUDIENCE: "ba" });

    expect(registry.getPolicy("acme-custom")).toBe("default");
  });

  test("an audience plugin installed only in the shared workspace is not loaded", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: AUDIENCE_ONLY });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "ba" });

    expect(registry.getAll()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("MATE_AUDIENCE=ba mate install");
  });

  test("an active audience that was never installed warns and base still hydrates", async () => {
    const companionPath = await writeCompanion({
      pluginsYaml: [
        ...DECLARED,
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/reader"',
        '        version: "^1.0.0"',
      ],
    });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "ba" });

    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"@acme/reader" is not installed');
    expect(warnings[0]).toContain("MATE_AUDIENCE=ba mate install");
  });

  test("an unknown audience warns once and hydrates base only", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: [...DECLARED, ...AUDIENCE_ONLY] });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "qa" });

    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"qa"');
    expect(warnings[0]).toContain("ba");
  });

  test("an unknown audience with no base plugins still warns and registers nothing", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: AUDIENCE_ONLY });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "qa" });

    expect(registry.getAll()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  test("an empty audience selection behaves like none", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: AUDIENCE_ONLY });

    const { registry, warnings } = await hydrate(companionPath, { MATE_AUDIENCE: "" });

    expect(warnings).toEqual([]);
    expect(registry.getAll()).toEqual([]);
  });
});

describe("dynamicPluginHydration", () => {
  test("names the hydrated companion and the version of each plugin it registered", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED });
    await hydrateDynamicPlugins({
      companionPath,
      registry: makeRegistry(),
      host: fakeHost,
      warn: () => {},
    });

    expect(dynamicPluginHydration()).toEqual({
      companionPath,
      plugins: [{ package: PACKAGE, version: VERSION, pluginId: "acme-custom" }],
    });
  });

  test("is null when no companion resolves", async () => {
    const resolve = spyOn(CompanionResolver.prototype, "resolveWithDiagnostics").mockResolvedValue({
      match: null,
      ambiguousMatches: [],
      failures: [],
    });
    try {
      await hydrateDynamicPlugins({ cwd: os.tmpdir(), env: {}, warn: () => {} });
      expect(dynamicPluginHydration()).toBeNull();
    } finally {
      resolve.mockRestore();
    }
  });
});

describe("hydrateDynamicPlugins' companion look-up", () => {
  test("resolves without writing, so a refusing command leaves a new worktree untouched", async () => {
    const resolve = spyOn(CompanionResolver.prototype, "resolveWithDiagnostics").mockResolvedValue({
      match: null,
      ambiguousMatches: [],
      failures: [],
    });
    try {
      await hydrateDynamicPlugins({ cwd: os.tmpdir(), env: {}, warn: () => {} });
      expect(resolve).toHaveBeenCalledWith(path.resolve(os.tmpdir()), { write: false });
    } finally {
      resolve.mockRestore();
    }
  });
});

describe("user plugin hydration", () => {
  const NOTES = "@acme/notes";
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    process.env.HOME = await makeTempDir("hydrate-user-home-");
    await fs.mkdir(path.dirname(userPluginsFilePath()), { recursive: true });
    await fs.writeFile(
      userPluginsFilePath(),
      `plugins:\n  - package: "${NOTES}"\n    version: "1.0.0"\n`,
    );
  });

  afterEach(() => {
    process.env.HOME = savedHome;
  });

  async function installAt(
    companionPath: string,
    name: string,
    origin: PluginOrigin,
    source: string,
  ): Promise<void> {
    const root = pluginPackageRoot(companionPath, name, origin);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }),
    );
    await fs.writeFile(path.join(root, "index.js"), source);
  }

  const capabilitySource = (id: string, contributions = "") => `
export default () => ({ id: "${id}", kind: "capability", label: "${id}", description: "fixture",
  defaultSelected: false, isEnabled: () => false, apply: async () => {}, teardown: async () => {},
  ${contributions}
  cliCommands: [{ name: "list", description: "list", run: async () => {} }] });`;

  async function register(companionPath: string): Promise<void> {
    await new GlobalConfigStore(path.join(process.env.HOME!, ".mate", "config.yaml")).register(
      companionPath,
    );
  }

  test("a pinned unregistered companion never imports a user plugin", async () => {
    const companionPath = await writeCompanion({ installed: false });
    await installAt(companionPath, NOTES, USER_PLUGIN_ORIGIN, capabilitySource("acme-notes"));
    const imported: string[] = [];

    await hydrateDynamicPlugins({
      env: { MATE_ARTIFACT_PATH: companionPath },
      registry: makeRegistry(),
      host: fakeHost,
      importModule: async (specifier) => {
        imported.push(specifier);
        return import(specifier) as Promise<Record<string, unknown>>;
      },
      warn: () => {},
    });

    expect(imported).toEqual([]);
  });

  test("a registered companion registers the user plugin after a local one", async () => {
    const companionPath = await writeCompanion({ installed: false });
    await fs.writeFile(
      localPluginsFilePath(companionPath),
      'plugins:\n  - package: "@acme/gated"\n    version: "1.0.0"\n',
    );
    await installAt(
      companionPath,
      "@acme/gated",
      LOCAL_PLUGIN_ORIGIN,
      capabilitySource("acme-gated"),
    );
    await installAt(companionPath, NOTES, USER_PLUGIN_ORIGIN, capabilitySource("acme-notes"));
    await register(companionPath);
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      env: { MATE_ARTIFACT_PATH: companionPath },
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(warnings).toEqual([]);
    expect(registry.getEntries().map((entry) => [entry.plugin.id, entry.origin?.kind])).toEqual([
      ["acme-gated", "local"],
      ["acme-notes", "user"],
    ]);
  });

  test("a missing user install warns with the install command", async () => {
    const companionPath = await writeCompanion({ pluginsYaml: DECLARED });
    await register(companionPath);
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });

    expect(registry.getAll().map((plugin) => plugin.id)).toEqual(["acme-custom"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(NOTES);
    expect(warnings[0]).toContain("mate plugin install --user");
  });

  test("a user plugin that declares an MCP server is registered confined", async () => {
    const companionPath = await writeCompanion({ installed: false });
    await installAt(
      companionPath,
      NOTES,
      USER_PLUGIN_ORIGIN,
      capabilitySource(
        "acme-notes",
        `getRuntimeContributions: () => ({ claude: {
    mcpServers: [{ name: "acme-notes", command: "acme-notes" }],
    hookGroups: [{ event: "PreToolUse", marker: "acme-notes", hooks: [] }] } }),`,
      ),
    );
    await register(companionPath);
    const registry = makeRegistry();
    const warnings: string[] = [];

    await hydrateDynamicPlugins({
      companionPath,
      registry,
      host: fakeHost,
      warn: (message) => warnings.push(message),
    });
    const plugin = registry.getAll()[0] as CapabilityPlugin;
    const contributions = await plugin.getRuntimeContributions!({} as SetupContext);

    expect(contributions.claude?.mcpServers).toBeUndefined();
    expect(contributions.claude?.hookGroups).toHaveLength(1);
    expect(warnings.join("\n")).toContain(`user plugin "${NOTES}"`);
    expect(warnings.join("\n")).toContain("MCP servers");
  });
});
