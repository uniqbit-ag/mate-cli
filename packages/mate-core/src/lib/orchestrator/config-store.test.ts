import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parse, stringify } from "yaml";

import {
  AUDIENCE_ISOLATION_VERSION,
  ConfigStore,
  MCP_FILE_VERSION,
  defaultConfig,
  mergeWithDefaults,
} from "./config-store";
import { CompanionUnavailableError } from "./companion-unavailable";
import { checkEngineRequirement } from "./engine-guard";
import type { FrameworkConfig } from "./types";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("engines parsing", () => {
  test("framework.yaml without an engines key parses with engines undefined", async () => {
    const root = await makeTempDir("config-store-engines-none-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents:\n  - claude\n", "utf8");

    const config = await new ConfigStore(configPath).load();
    expect(config.engines).toBeUndefined();
    expect(config.allowedAgents).toEqual(["claude"]);
  });

  test("framework.yaml with engines.mate parses into config", async () => {
    const root = await makeTempDir("config-store-engines-mate-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents: []\nengines:\n  mate: '>=0.15.0'\n", "utf8");

    const config = await new ConfigStore(configPath).load();
    expect(config.engines?.mate).toBe(">=0.15.0");
  });

  test("framework.yaml with a custom distribution engines key parses into config", async () => {
    const root = await makeTempDir("config-store-engines-custom-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents: []\nengines:\n  acme-mate: '>=1.2.0'\n", "utf8");

    const config = await new ConfigStore(configPath).load();
    expect(config.engines?.["acme-mate"]).toBe(">=1.2.0");
  });
});

describe("studio.terminal.agent parsing", () => {
  test.each([
    {
      name: "a name",
      yaml: "studio:\n  terminal:\n    agent: acme-analyst\n",
      agent: "acme-analyst",
    },
    { name: "no key", yaml: "", agent: undefined },
    { name: "an unrelated studio key", yaml: "studio:\n  other: 1\n", agent: undefined },
  ])("loads $name", async ({ yaml, agent }) => {
    const root = await makeTempDir("config-store-studio-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, `allowedAgents: []\n${yaml}`, "utf8");

    const config = await new ConfigStore(configPath).load();
    expect(config.studio?.terminal?.agent).toBe(agent);
  });
});

describe("hub manifest parsing", () => {
  test("loads Git source provenance and materialized commit", async () => {
    const root = await makeTempDir("config-store-hub-git-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "type: hub",
        "hub:",
        "  companions:",
        "    - id: product",
        "      path: companions/product",
        "      source:",
        "        kind: git",
        "        url: https://example.test/product.git",
        "        ref: main",
        "      materializedCommit: abc123",
        "allowedAgents: []",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = await new ConfigStore(configPath).load();

    expect(config.type).toBe("hub");
    expect(config.hub?.companions[0]).toEqual({
      id: "product",
      path: "companions/product",
      source: { kind: "git", url: "https://example.test/product.git", ref: "main" },
      materializedCommit: "abc123",
    });
  });

  test("rejects a Git member without a materialized commit", async () => {
    const root = await makeTempDir("config-store-hub-missing-commit-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      "type: hub\nhub:\n  companions:\n    - id: product\n      path: product\n      source:\n        kind: git\n        url: https://example.test/product.git\nallowedAgents: []\n",
      "utf8",
    );

    await expect(new ConfigStore(configPath).load()).rejects.toThrow(/materializedCommit/);
  });
});

describe("mergeWithDefaults", () => {
  test("adds default capabilities when existing config has none", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["claude"],
    };

    const merged = mergeWithDefaults(existing);

    const names = merged.capabilities?.map((c) => c.name);
    expect(names).toContain("react-doctor");
    expect(names).toContain("openspec");
  });

  test("does not duplicate capabilities already present", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["claude"],
      capabilities: [{ name: "react-doctor" }],
    };

    const merged = mergeWithDefaults(existing);

    const count = merged.capabilities?.filter((c) => c.name === "react-doctor").length;
    expect(count).toBe(1);
  });

  test("preserves existing openspec capability metadata", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["claude"],
      capabilities: [{ name: "openspec", protectedBranches: ["release/*"] }],
    };

    const merged = mergeWithDefaults(existing);

    expect(merged.capabilities).toContainEqual({
      name: "openspec",
      protectedBranches: ["release/*"],
    });
  });

  test("does not resurrect a default-selected capability the user deliberately deselected", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["claude"],
      capabilities: [{ name: "tokensave" }],
    };

    const merged = mergeWithDefaults(existing);

    expect(merged.capabilities?.map((c) => c.name)).toEqual(["tokensave"]);
  });

  test("preserves existing unknown capabilities", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["claude"],
      capabilities: [{ name: "custom-cap" }],
    };

    const merged = mergeWithDefaults(existing);

    expect(merged.capabilities?.map((c) => c.name)).toContain("custom-cap");
  });

  test("preserves all other fields from existing config", () => {
    const existing: FrameworkConfig = {
      allowedAgents: ["opencode"],
    };

    const merged = mergeWithDefaults(existing);

    expect(merged.allowedAgents).toEqual(existing.allowedAgents);
  });

  test("preserves existing packageManagers when present and defaults to bun otherwise", () => {
    expect(
      mergeWithDefaults({
        allowedAgents: ["claude"],
        packageManagers: ["bun", "uv"],
      }).packageManagers,
    ).toEqual(["bun", "uv"]);

    expect(
      mergeWithDefaults({
        allowedAgents: ["claude"],
      }).packageManagers,
    ).toEqual(["bun"]);
  });
});

describe("unknown root keys", () => {
  test("a key the loaded view does not know survives load and save in place", async () => {
    const root = await makeTempDir("config-store-unknown-key-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      ["allowedAgents: []", "futureField: 1", "packageManagers: []", ""].join("\n"),
      "utf8",
    );

    const store = new ConfigStore(configPath);
    const loaded = await store.load();
    await store.save(loaded);
    const text = await fs.readFile(configPath, "utf8");

    expect(text).toContain("futureField: 1");
    const keys = Object.keys(parse(text) as Record<string, unknown>);
    expect(keys.indexOf("futureField")).toBe(keys.indexOf("allowedAgents") + 1);
  });
});

describe("plugins parsing", () => {
  test("framework.yaml with a plugins entry preserves it verbatim", async () => {
    const root = await makeTempDir("config-store-plugins-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "allowedAgents: []",
        "plugins:",
        '  - package: "@acme/custom-plugin"',
        '    version: "^1.0.0"',
        "    config:",
        "      companions:",
        "        - git: git@acme.example:foo-companion.git",
        "      token: ${ACME_TOKEN}",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = await new ConfigStore(configPath).load();
    expect(config.plugins).toEqual([
      {
        package: "@acme/custom-plugin",
        version: "^1.0.0",
        config: {
          companions: [{ git: "git@acme.example:foo-companion.git" }],
          token: "${ACME_TOKEN}",
        },
      },
    ]);
  });

  test("framework.yaml without plugins loads with plugins undefined", async () => {
    const root = await makeTempDir("config-store-plugins-none-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents: []\n", "utf8");

    const config = await new ConfigStore(configPath).load();
    expect(config.plugins).toBeUndefined();
  });

  test("plugins entry with policy required is rejected", async () => {
    const root = await makeTempDir("config-store-plugins-required-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "allowedAgents: []",
        "plugins:",
        '  - package: "@acme/custom-plugin"',
        '    version: "1.0.0"',
        "    policy: required",
        "",
      ].join("\n"),
      "utf8",
    );

    expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /"@acme\/custom-plugin".*required.*(default|optional)/,
    );
  });

  test("plugins entry with an optional or default policy is accepted", async () => {
    const root = await makeTempDir("config-store-plugins-policy-ok-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "allowedAgents: []",
        "plugins:",
        '  - package: "@acme/a"',
        '    version: "1.0.0"',
        "    policy: default",
        '  - package: "@acme/b"',
        "    version: latest",
        "    policy: optional",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = await new ConfigStore(configPath).load();
    expect(config.plugins?.map((plugin) => plugin.policy)).toEqual(["default", "optional"]);
  });
});

describe("audiences parsing", () => {
  async function loadYaml(prefix: string, lines: readonly string[]): Promise<FrameworkConfig> {
    const root = await makeTempDir(prefix);
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, ["allowedAgents: []", ...lines, ""].join("\n"), "utf8");
    return new ConfigStore(configPath).load();
  }

  test("an audience adds plugins and a default agent", async () => {
    const config = await loadYaml("config-store-audiences-ok-", [
      "audiences:",
      "  ba:",
      "    plugins:",
      '      - package: "@acme/analyst"',
      '        version: "1.0.0"',
      "        policy: default",
      "    studio:",
      "      terminal:",
      "        agent: business-analyst",
    ]);

    expect(config.audiences?.ba?.plugins).toEqual([
      { package: "@acme/analyst", version: "1.0.0", policy: "default" },
    ]);
    expect(config.audiences?.ba?.studio?.terminal?.agent).toBe("business-analyst");
  });

  test("no audiences key leaves audiences undefined", async () => {
    const config = await loadYaml("config-store-audiences-none-", []);
    expect(config.audiences).toBeUndefined();
  });

  test("the audiences block survives load and save verbatim", async () => {
    const root = await makeTempDir("config-store-audiences-roundtrip-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "allowedAgents: []",
        "plugins:",
        '  - package: "@acme/base"',
        '    version: "1.0.0"',
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
        "    studio:",
        "      terminal:",
        "        agent: business-analyst",
        "",
      ].join("\n"),
      "utf8",
    );

    const store = new ConfigStore(configPath);
    const loaded = await store.load();
    await store.save(loaded);
    const reloaded = await store.load();

    expect(reloaded.audiences).toEqual(loaded.audiences);
    expect(reloaded.plugins).toEqual([{ package: "@acme/base", version: "1.0.0" }]);
    expect(await fs.readFile(configPath, "utf8")).toContain("audiences:");
  });

  test("legacy profiles migration leaves audiences untouched", async () => {
    const config = await loadYaml("config-store-audiences-profiles-", [
      "profiles:",
      "  default:",
      "    allowedAgents:",
      "      - claude",
      "audiences:",
      "  ba:",
      "    studio:",
      "      terminal:",
      "        agent: business-analyst",
    ]);

    expect(config.audiences?.ba?.studio?.terminal?.agent).toBe("business-analyst");
  });

  test.each([
    {
      name: "a non-mapping audiences value",
      lines: ["audiences:", "  - ba"],
      error: /audiences.*mapping/,
    },
    {
      name: "an unsafe audience name",
      lines: ["audiences:", '  "BA Team":', "    plugins: []"],
      error: /audience name "BA Team"/,
    },
    {
      name: "a non-mapping audience",
      lines: ["audiences:", "  ba: nope"],
      error: /audience "ba".*mapping/,
    },
    {
      name: "an unknown audience key",
      lines: ["audiences:", "  ba:", "    plugin: []"],
      error: /audience "ba".*"plugin"/,
    },
    {
      name: "a non-array plugins value",
      lines: ["audiences:", "  ba:", "    plugins: nope"],
      error: /audience "ba".*plugins/,
    },
    {
      name: "a malformed plugin entry",
      lines: ["audiences:", "  ba:", "    plugins:", "      - package: 1"],
      error: /audience "ba".*plugins/,
    },
    {
      name: "a disallowed plugin policy",
      lines: [
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
        "        policy: required",
      ],
      error: /audience "ba".*"@acme\/analyst".*required/,
    },
    {
      name: "a non-array capabilities value",
      lines: ["audiences:", "  ba:", "    capabilities: nope"],
      error: /audience "ba".*capabilities must be a list/,
    },
    {
      name: "a capability without a name",
      lines: ["audiences:", "  ba:", "    capabilities:", "      - {}"],
      error: /audience "ba".*capabilities entry/,
    },
    {
      name: "a built-in capability",
      lines: ["audiences:", "  ba:", "    capabilities:", "      - name: openspec"],
      error: /audience "ba".*"openspec".*built in/,
    },
    {
      name: "a capability declared twice in one audience",
      lines: [
        "audiences:",
        "  ba:",
        "    capabilities:",
        "      - name: acme-reader",
        "      - name: acme-reader",
      ],
      error: /audience "ba".*"acme-reader".*more than once/,
    },
    {
      name: "a non-string studio agent",
      lines: ["audiences:", "  ba:", "    studio:", "      terminal:", "        agent: 7"],
      error: /audience "ba".*studio\.terminal\.agent/,
    },
  ])("rejects $name", async ({ lines, error }) => {
    await expect(loadYaml("config-store-audiences-bad-", lines)).rejects.toThrow(error);
  });

  test("rejects a capability declared in base and an audience", async () => {
    await expect(
      loadYaml("config-store-audiences-cap-base-", [
        "capabilities:",
        "  - name: acme-reader",
        "audiences:",
        "  ba:",
        "    capabilities:",
        "      - name: acme-reader",
      ]),
    ).rejects.toThrow(/"ba".*"acme-reader".*base/);
  });

  test("an audience may declare plugin-provided capabilities", async () => {
    const config = await loadYaml("config-store-audiences-cap-ok-", [
      "audiences:",
      "  ba:",
      "    capabilities:",
      "      - name: acme-reader",
    ]);
    expect(config.audiences?.ba?.capabilities).toEqual([{ name: "acme-reader" }]);
  });

  test("rejects a package declared in base and an audience", async () => {
    await expect(
      loadYaml("config-store-audiences-dup-base-", [
        "plugins:",
        '  - package: "@acme/analyst"',
        '    version: "1.0.0"',
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
      ]),
    ).rejects.toThrow(/"ba".*"@acme\/analyst"/);
  });

  test("rejects a package declared twice in one audience", async () => {
    await expect(
      loadYaml("config-store-audiences-dup-self-", [
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
      ]),
    ).rejects.toThrow(/"ba".*"@acme\/analyst"/);
  });

  test("allows one package in two audiences at the same version", async () => {
    const config = await loadYaml("config-store-audiences-shared-", [
      "audiences:",
      "  ba:",
      "    plugins:",
      '      - package: "@acme/analyst"',
      '        version: "1.0.0"',
      "        config:",
      "          mode: ba",
      "  qa:",
      "    plugins:",
      '      - package: "@acme/analyst"',
      '        version: "1.0.0"',
      "        config:",
      "          mode: qa",
    ]);

    expect(Object.keys(config.audiences ?? {})).toEqual(["ba", "qa"]);
  });

  test("rejects one package at different versions in two audiences", async () => {
    await expect(
      loadYaml("config-store-audiences-version-", [
        "audiences:",
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "1.0.0"',
        "  qa:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        '        version: "2.0.0"',
      ]),
    ).rejects.toThrow(/"@acme\/analyst".*"ba".*"qa"/);
  });

  test("rejects audiences on a hub root", async () => {
    await expect(
      loadYaml("config-store-audiences-hub-", [
        "type: hub",
        "hub:",
        "  companions: []",
        "audiences:",
        "  ba:",
        "    plugins: []",
      ]),
    ).rejects.toThrow(/only companions may declare audiences/i);
  });

  test("an audience selects from the mcpManager catalog", async () => {
    const config = await loadYaml("config-store-audiences-mcp-", [
      "mcpManager:",
      "  servers:",
      "    acme-db: { command: acme-db-mcp, env: [ACME_DB_URL] }",
      "  enabled: { servers: [acme-db] }",
      "audiences:",
      "  ba:",
      "    mcpManager:",
      "      disable: { servers: [acme-db] }",
    ]);

    expect(config.audiences?.ba?.mcpManager).toEqual({ disable: { servers: ["acme-db"] } });
  });

  test("rejects an invalid mcpManager section on load", async () => {
    await expect(
      loadYaml("config-store-mcp-invalid-", [
        "mcpManager:",
        "  servers:",
        "    acme-db: { command: acme-db-mcp, env: { ACME_DB_URL: secret } }",
      ]),
    ).rejects.toThrow(/acme-db: env lists variable names only/);
  });

  test("a save holding mcpManager writes mcp.yaml and raises engines.mate", async () => {
    const root = await makeTempDir("config-store-mcp-floor-");
    const configPath = path.join(root, "framework.yaml");
    const store = new ConfigStore(configPath);

    const mcpManager = { servers: { "acme-docs": { command: "acme-docs-mcp" } } };
    await store.save({ allowedAgents: [], engines: { mate: ">=0.21.0" }, mcpManager });
    const saved = parse(await fs.readFile(configPath, "utf8"));
    expect(saved.engines.mate).toBe(`>=${MCP_FILE_VERSION}`);
    expect(saved.mcpManager).toBeUndefined();
    expect(parse(await fs.readFile(path.join(root, "mcp.yaml"), "utf8"))).toEqual(mcpManager);

    await store.save({ allowedAgents: [], engines: { mate: ">=0.21.0" } });
    expect(parse(await fs.readFile(configPath, "utf8")).engines.mate).toBe(`>=${MCP_FILE_VERSION}`);
  });

  test("a save without audiences or mcp.yaml keeps engines.mate", async () => {
    const root = await makeTempDir("config-store-no-floor-");
    const configPath = path.join(root, "framework.yaml");
    await new ConfigStore(configPath).save({ allowedAgents: [], engines: { mate: ">=0.21.0" } });
    expect(parse(await fs.readFile(configPath, "utf8")).engines.mate).toBe(">=0.21.0");
  });

  test("a save declaring an audience raises engines.mate past every leaking release", async () => {
    const root = await makeTempDir("config-store-audience-floor-");
    const configPath = path.join(root, "framework.yaml");

    await new ConfigStore(configPath).save({
      allowedAgents: [],
      engines: { mate: ">=0.21.0" },
      audiences: { ba: {} },
    } as FrameworkConfig);

    const saved = parse(await fs.readFile(configPath, "utf8"));
    expect(saved.engines.mate).toBe(`>=${AUDIENCE_ISOLATION_VERSION}`);
    expect(checkEngineRequirement(saved, "mate", AUDIENCE_ISOLATION_VERSION).ok).toBe(true);
    for (const earlier of ["1.0.2-canary.3", "1.0.2-canary.2", "1.0.1"]) {
      expect(checkEngineRequirement(saved, "mate", earlier).ok).toBe(false);
    }
  });

  test("rejects mcpManager on a hub root", async () => {
    await expect(
      loadYaml("config-store-mcp-hub-", [
        "type: hub",
        "hub:",
        "  companions: []",
        "mcpManager: {}",
      ]),
    ).rejects.toThrow(/only companions may declare mcpManager/i);
  });
});

describe("legacy profiles migration", () => {
  test("collapses profiles.default.allowedAgents into flat allowedAgents on load", async () => {
    const root = await makeTempDir("config-store-legacy-profiles-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      // prettier-ignore
      "profiles:" + "\n  default:\n    name: default\n    allowedAgents:\n      - claude\n      - opencode\n",
      "utf8",
    );

    const config = await new ConfigStore(configPath).load();

    expect(config.allowedAgents).toEqual(["claude", "opencode"]);
    expect(Reflect.get(config, "profiles")).toBeUndefined();
  });

  test("legacy config without a default profile migrates to an empty list", async () => {
    const root = await makeTempDir("config-store-legacy-no-default-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      "profiles:\n  strict:\n    name: strict\n    allowedAgents:\n      - claude\n",
      "utf8",
    );

    const config = await new ConfigStore(configPath).load();

    expect(config.allowedAgents).toEqual([]);
  });

  test("saving a new agent keeps the profiles layout and other profiles", async () => {
    const root = await makeTempDir("config-store-legacy-rewrite-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "profiles:",
        "  default:",
        "    name: default",
        "    allowedAgents:",
        "      - claude",
        "      - opencode",
        "  strict:",
        "    name: strict",
        "    allowedAgents:",
        "      - claude",
        "",
      ].join("\n"),
      "utf8",
    );

    const store = new ConfigStore(configPath);
    const config = await store.load();
    await store.save({ ...config, allowedAgents: ["claude", "opencode", "pi"] });

    const written = parse(await fs.readFile(configPath, "utf8")) as Record<string, any>;
    expect(written.profiles.default.allowedAgents).toEqual(["claude", "opencode", "pi"]);
    expect(written.profiles.strict.allowedAgents).toEqual(["claude"]);
    expect(written.allowedAgents).toBeUndefined();
    expect((await store.load()).allowedAgents).toEqual(["claude", "opencode", "pi"]);
  });

  test("a save writes the defaults a legacy file lacks, so a later default change cannot reach it silently", async () => {
    const root = await makeTempDir("config-store-legacy-defaults-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents:\n  - claude\n", "utf8");

    const store = new ConfigStore(configPath);
    await store.save(await store.load());

    const written = parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
    expect(written.capabilities).toEqual([
      { name: "openspec" },
      ...(defaultConfig().capabilities ?? []),
    ]);
    expect(written.packageManagers).toEqual(defaultConfig().packageManagers);
    expect(written.type).toBe(defaultConfig().type);
  });

  test("saving an unchanged profiles file that holds every default leaves the bytes alone", async () => {
    const root = await makeTempDir("config-store-legacy-bytes-");
    const configPath = path.join(root, "framework.yaml");
    const { type, packageManagers, capabilities } = defaultConfig();
    const original = stringify({
      type,
      packageManagers,
      capabilities,
      profiles: { default: { name: "default", allowedAgents: ["claude"] } },
    });
    await fs.writeFile(configPath, original, "utf8");

    const store = new ConfigStore(configPath);
    await store.save(await store.load());

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  test("saving an unchanged flat file leaves the bytes alone", async () => {
    const root = await makeTempDir("config-store-flat-bytes-");
    const configPath = path.join(root, "framework.yaml");
    const store = new ConfigStore(configPath);
    await store.save(defaultConfig());
    const original = await fs.readFile(configPath, "utf8");

    await store.save(await store.load());

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  test("saving into a flat file changes the top-level allowedAgents and adds only the missing defaults", async () => {
    const root = await makeTempDir("config-store-flat-save-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "type: companion\nallowedAgents:\n  - claude\n", "utf8");

    const store = new ConfigStore(configPath);
    const config = await store.load();
    await store.save({ ...config, allowedAgents: ["claude", "pi"] });

    expect(parse(await fs.readFile(configPath, "utf8"))).toEqual({
      type: "companion",
      allowedAgents: ["claude", "pi"],
      packageManagers: defaultConfig().packageManagers,
      capabilities: [{ name: "openspec" }, ...(defaultConfig().capabilities ?? [])],
    });
  });
});

describe("ConfigStore", () => {
  test("loading an existing configuration leaves the file byte-identical", async () => {
    const root = await makeTempDir("config-store-pure-read-");
    const configPath = path.join(root, "framework.yaml");
    const original = "allowedAgents:\n  - claude\n";
    await fs.writeFile(configPath, original, "utf8");
    const store = new ConfigStore(configPath);

    const config = await store.load();

    expect(await fs.readFile(configPath, "utf8")).toBe(original);
    expect(config.capabilities).not.toContainEqual({ name: "rtk" });
    expect(config.packageManagers).toEqual(["bun"]);
  });

  test("repeated loads persist nothing and agree with one another", async () => {
    const root = await makeTempDir("config-store-idempotent-read-");
    const configPath = path.join(root, "framework.yaml");
    const original = "allowedAgents:\n  - claude\ncapabilities:\n  - name: rtk\n";
    await fs.writeFile(configPath, original, "utf8");
    const store = new ConfigStore(configPath);

    const first = await store.load();
    const second = await store.load();

    expect(second).toEqual(first);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  test("loading a missing configuration names both remedies and writes nothing", async () => {
    const root = await makeTempDir("config-store-missing-");
    const configPath = path.join(root, ".mate", "config", "framework.yaml");

    const error = await new ConfigStore(configPath).load().catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(CompanionUnavailableError);
    const { message } = error as Error;
    expect(message).toContain(configPath);
    expect(message).toContain("Git");
    expect(message).toContain("mate companion setup");
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("loading from a missing companion folder names the folder and does not create it", async () => {
    const root = await makeTempDir("config-store-missing-folder-");
    const companion = path.join(root, "acme-companion");

    await expect(
      new ConfigStore(path.join(companion, ".mate", "config", "framework.yaml")).load(),
    ).rejects.toThrow(`companion folder not found: ${companion}`);
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("setup starts a missing configuration from the defaults, without OpenSpec, writing nothing", async () => {
    const root = await makeTempDir("config-store-setup-defaults-");
    const configPath = path.join(root, "framework.yaml");

    const config = await new ConfigStore(configPath).loadForSetup();

    expect(config).toEqual(defaultConfig());
    expect(config.capabilities?.some((entry) => entry.name === "openspec")).toBe(false);
    expect(await fs.stat(configPath).catch(() => null)).toBeNull();
  });

  test("setup reads an existing configuration as it is", async () => {
    const root = await makeTempDir("config-store-setup-existing-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(configPath, "allowedAgents: []\ncapabilities:\n  - name: rtk\n", "utf8");

    const config = await new ConfigStore(configPath).loadForSetup();

    expect(config.capabilities).toEqual([{ name: "rtk" }]);
  });

  test("an unrecognized capability name survives a load untouched", async () => {
    const root = await makeTempDir("config-store-unknown-capability-");
    const configPath = path.join(root, "framework.yaml");
    const original = "allowedAgents: []\ncapabilities:\n  - name: retired-capability\n";
    await fs.writeFile(configPath, original, "utf8");
    const store = new ConfigStore(configPath);

    const config = await store.load();

    expect(config.capabilities?.map((capability) => capability.name)).toEqual([
      "retired-capability",
    ]);
    expect(await fs.readFile(configPath, "utf8")).toBe(original);
  });

  test("a persisted migrations list round-trips unchanged and none is appended", async () => {
    const root = await makeTempDir("config-store-migrations-slot-");
    const configPath = path.join(root, "framework.yaml");
    const store = new ConfigStore(configPath);
    await store.save({
      allowedAgents: [],
      capabilities: [],
      migrations: ["rtk-capability-split-v1"],
    });

    const config = await store.load();
    expect(config.migrations).toEqual(["rtk-capability-split-v1"]);

    await store.save(config);
    expect(await fs.readFile(configPath, "utf8")).toContain("- rtk-capability-split-v1");

    const bare = path.join(root, "bare.yaml");
    await fs.writeFile(bare, "allowedAgents: []\ncapabilities: []\n", "utf8");
    const bareConfig = await new ConfigStore(bare).load();
    expect(bareConfig.migrations).toBeUndefined();
    expect(await fs.readFile(bare, "utf8")).not.toContain("migrations");
  });
});

describe("the Mate 0.18.4 audiences.base shape", () => {
  test("loads with the base set at the root and saves back in the root shape", async () => {
    const root = await makeTempDir("config-store-base-audience-");
    const configPath = path.join(root, "framework.yaml");
    await fs.writeFile(
      configPath,
      [
        "allowedAgents:",
        "  - claude",
        "audiences:",
        "  base:",
        "    capabilities:",
        "      - name: openspec",
        "        protectedBranches:",
        '          - "release/*"',
        "  ba:",
        "    plugins:",
        '      - package: "@acme/analyst"',
        "        version: ^1.0.0",
        "",
      ].join("\n"),
      "utf8",
    );
    const store = new ConfigStore(configPath);

    const config = await store.load();
    expect(config.capabilities).toEqual([{ name: "openspec", protectedBranches: ["release/*"] }]);
    expect(Object.keys(config.audiences ?? {})).toEqual(["ba"]);

    await store.save(config);
    const saved = parse(await fs.readFile(configPath, "utf8")) as FrameworkConfig;
    expect(saved.capabilities).toEqual([{ name: "openspec", protectedBranches: ["release/*"] }]);
    expect(Object.keys(saved.audiences ?? {})).toEqual(["ba"]);
  });
});

describe("mcp.yaml", () => {
  const mcpYaml = [
    "servers:",
    "  # acme database",
    "  acme-db: { command: acme-db-mcp, env: [ACME_DB_URL] }",
    "enabled: { servers: [acme-db] }",
    "audiences:",
    "  ba:",
    "    disable: { servers: [acme-db] }",
    "",
  ].join("\n");

  async function companion(
    prefix: string,
    framework: readonly string[],
    mcp: string | null,
  ): Promise<{ configPath: string; mcpPath: string }> {
    const root = await makeTempDir(prefix);
    const configPath = path.join(root, "framework.yaml");
    const mcpPath = path.join(root, "mcp.yaml");
    await fs.writeFile(configPath, ["allowedAgents: []", ...framework, ""].join("\n"), "utf8");
    if (mcp !== null) await fs.writeFile(mcpPath, mcp, "utf8");
    return { configPath, mcpPath };
  }

  test("loads as mcpManager and audiences.<name>.mcpManager", async () => {
    const { configPath } = await companion(
      "config-store-mcp-file-",
      ["audiences:", "  ba: {}"],
      mcpYaml,
    );
    const config = await new ConfigStore(configPath).load();
    expect(config.mcpManager).toEqual({
      servers: { "acme-db": { command: "acme-db-mcp", env: ["ACME_DB_URL"] } },
      enabled: { servers: ["acme-db"] },
    });
    expect(config.audiences?.ba?.mcpManager).toEqual({ disable: { servers: ["acme-db"] } });
  });

  test("refuses mcpManager in both files", async () => {
    const { configPath } = await companion(
      "config-store-mcp-both-",
      ["mcpManager: {}", "audiences:", "  ba: {}"],
      mcpYaml,
    );
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /both mcp\.yaml and framework\.yaml/,
    );
  });

  test("refuses an audience selection mcp.yaml declares only", async () => {
    const { configPath } = await companion("config-store-mcp-undeclared-", [], mcpYaml);
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /audience "ba" is not declared in framework\.yaml/,
    );
  });

  test("refuses an audience declared without a mapping even when mcp.yaml selects for it", async () => {
    const { configPath } = await companion(
      "config-store-mcp-null-audience-",
      ["audiences:", "  ba:"],
      mcpYaml,
    );
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      'audience "ba" must be a mapping.',
    );
  });

  test("a malformed mcp.yaml is named without repeating its content", async () => {
    const { configPath } = await companion(
      "config-store-mcp-malformed-",
      [],
      "servers:\n  acme-db: { command: acme-db-mcp, env: { ACME: s3cr3t }\n",
    );
    const error: unknown = await new ConfigStore(configPath).load().catch((caught) => caught);
    expect(String(error)).toMatch(/mcp\.yaml is not valid YAML at line \d+, column \d+/);
    expect(String(error)).not.toContain("s3cr3t");
  });

  test("a save of an empty legacy section writes no mcp.yaml", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-empty-section-",
      ["mcpManager: {}"],
      null,
    );
    const store = new ConfigStore(configPath);

    await store.save(await store.load());

    expect(parse(await fs.readFile(configPath, "utf8"))).not.toHaveProperty("mcpManager");
    await expect(fs.access(mcpPath)).rejects.toThrow();
  });

  test("refuses a selection for base", async () => {
    const { configPath } = await companion(
      "config-store-mcp-base-",
      [],
      "audiences:\n  base: { enable: {} }\n",
    );
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /audiences\.base is not allowed/,
    );
  });

  test("refuses an mcpManager wrapper key", async () => {
    const { configPath } = await companion("config-store-mcp-wrapper-", [], "mcpManager: {}\n");
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /mcp\.yaml: unknown key "mcpManager"/,
    );
  });

  test("refuses mcp.yaml on a hub", async () => {
    const { configPath } = await companion(
      "config-store-mcp-hub-",
      ["type: hub", "hub:", "  companions: []"],
      "servers: {}\n",
    );
    await expect(new ConfigStore(configPath).load()).rejects.toThrow(
      /only companions may declare MCP servers.*mcp\.yaml/i,
    );
  });

  test("a save moves a legacy section into mcp.yaml", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-move-",
      [
        "mcpManager:",
        "  servers:",
        "    # acme database",
        "    acme-db: { command: acme-db-mcp, env: [ACME_DB_URL] }",
        "  enabled: { servers: [acme-db] }",
        "audiences:",
        "  ba:",
        "    plugins: []",
        "    mcpManager:",
        "      disable: { servers: [acme-db] }",
      ],
      null,
    );
    const store = new ConfigStore(configPath);

    await store.save(await store.load());

    const movedText = await fs.readFile(mcpPath, "utf8");
    expect(movedText).toContain("# acme database");
    expect(movedText).toMatch(
      /^ {2}acme-db: \{ command: acme-db-mcp, env: \[ ?ACME_DB_URL ?\] \}$/m,
    );
    expect(movedText).toMatch(/^ {4}disable: \{ servers: \[ ?acme-db ?\] \}$/m);

    const framework = parse(await fs.readFile(configPath, "utf8"));
    expect(framework.mcpManager).toBeUndefined();
    expect(framework.audiences).toEqual({ ba: { plugins: [] } });
    expect(framework.engines.mate).toBe(`>=${MCP_FILE_VERSION}`);
    expect(parse(await fs.readFile(mcpPath, "utf8"))).toEqual({
      servers: { "acme-db": { command: "acme-db-mcp", env: ["ACME_DB_URL"] } },
      enabled: { servers: ["acme-db"] },
      audiences: { ba: { disable: { servers: ["acme-db"] } } },
    });
    expect((await store.load()).audiences?.ba?.mcpManager).toEqual({
      disable: { servers: ["acme-db"] },
    });
  });

  test("a save that changes nothing leaves mcp.yaml and its comments alone", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-noop-",
      ["audiences:", "  ba: {}"],
      mcpYaml,
    );
    const store = new ConfigStore(configPath);
    const before = await fs.stat(mcpPath);

    await store.save(await store.load());

    expect(await fs.readFile(mcpPath, "utf8")).toBe(mcpYaml);
    expect((await fs.stat(mcpPath)).mtimeMs).toBe(before.mtimeMs);
    expect(parse(await fs.readFile(configPath, "utf8")).mcpManager).toBeUndefined();
  });

  test("an empty mcp.yaml loads no catalog and raises no engines.mate", async () => {
    const { configPath } = await companion("config-store-mcp-empty-", [], "# none yet\n");
    const store = new ConfigStore(configPath);
    const config = await store.load();
    expect(config.mcpManager).toBeUndefined();

    await store.save(config);

    expect(parse(await fs.readFile(configPath, "utf8")).engines).toBeUndefined();
  });

  test("a missing framework.yaml keeps the selections of mcp.yaml and refuses them", async () => {
    const { configPath, mcpPath } = await companion("config-store-mcp-stale-", [], mcpYaml);
    await fs.rm(configPath);
    const store = new ConfigStore(configPath);

    await expect(store.loadForSetup()).rejects.toThrow(/audience "ba" is not declared/);
    await expect(store.load()).rejects.toThrow(CompanionUnavailableError);
    expect(await fs.readFile(mcpPath, "utf8")).toBe(mcpYaml);
  });

  test("a missing framework.yaml loads the catalog of mcp.yaml for setup", async () => {
    const { configPath } = await companion(
      "config-store-mcp-setup-",
      [],
      "servers:\n  acme-db: { command: acme-db-mcp }\n",
    );
    await fs.rm(configPath);

    const config = await new ConfigStore(configPath).loadForSetup();

    expect(config.mcpManager).toEqual({
      servers: { "acme-db": { command: "acme-db-mcp" } },
    });
  });

  test("a save dropping an audience prunes its selection from mcp.yaml before framework.yaml", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-drop-",
      ["audiences:", "  ba: {}"],
      mcpYaml,
    );
    const store = new ConfigStore(configPath);
    const { audiences: _dropped, ...config } = await store.load();
    const { mcpManager } = config;
    const writeFile = fs.writeFile;
    let mcpWhileFrameworkWrites: unknown;
    const spy = spyOn(fs, "writeFile").mockImplementation((async (target, ...rest) => {
      if (String(target).startsWith(`${configPath}.`)) {
        mcpWhileFrameworkWrites = parse(await fs.readFile(mcpPath, "utf8"));
      }
      return writeFile(target, ...rest);
    }) as typeof fs.writeFile);
    try {
      await store.save({ ...config, mcpManager });
    } finally {
      spy.mockRestore();
    }

    expect(mcpWhileFrameworkWrites).toEqual({
      servers: { "acme-db": { command: "acme-db-mcp", env: ["ACME_DB_URL"] } },
      enabled: { servers: ["acme-db"] },
    });
    expect((await store.load()).audiences).toBeUndefined();
  });

  test("an empty mcp.yaml beside a legacy section loads it and a save moves it", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-empty-legacy-",
      ["mcpManager:", "  servers:", "    acme-db: { command: acme-db-mcp }"],
      "",
    );
    const store = new ConfigStore(configPath);
    const config = await store.load();
    expect(config.mcpManager?.servers).toEqual({
      "acme-db": { command: "acme-db-mcp" },
    });

    await store.save(config);

    expect(parse(await fs.readFile(configPath, "utf8")).mcpManager).toBeUndefined();
    expect(parse(await fs.readFile(mcpPath, "utf8"))).toEqual({
      servers: { "acme-db": { command: "acme-db-mcp" } },
    });
  });

  test("a failed framework.yaml write rolls the moved mcp.yaml back", async () => {
    const { configPath, mcpPath } = await companion(
      "config-store-mcp-rollback-",
      ["mcpManager:", "  servers: {}"],
      null,
    );
    const store = new ConfigStore(configPath);
    const config = await store.load();
    const writeFile = fs.writeFile;
    const failing = spyOn(fs, "writeFile").mockImplementation(((target, ...rest) =>
      String(target).startsWith(`${configPath}.`)
        ? Promise.reject(new Error("disk full"))
        : writeFile(target, ...rest)) as typeof fs.writeFile);
    try {
      await expect(store.save(config)).rejects.toThrow("disk full");
    } finally {
      failing.mockRestore();
    }
    expect(
      await fs.access(mcpPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(parse(await fs.readFile(configPath, "utf8")).mcpManager).toEqual({ servers: {} });
  });
});
