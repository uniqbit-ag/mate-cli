import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";
import { stringify } from "yaml";

import {
  audiencePluginPackages,
  declaredAudiences,
  effectivePluginDeclarations,
  effectivePluginEntries,
  effectiveStudioAgent,
  normalizeBaseAudience,
  pluginInstallCommand,
  pluginInstallTargets,
  readAudienceSelection,
  readEffectiveDeclarations,
  readEffectiveEntries,
  readFrameworkRawOrNull,
  resolveAudience,
} from "./audiences";

const base = { package: "@acme/base", version: "1.0.0" };
const analyst = { package: "@acme/analyst", version: "1.0.0" };
const reviewer = { package: "@acme/reviewer", version: "2.0.0" };

const raw = {
  plugins: [base],
  studio: { terminal: { agent: "developer" } },
  audiences: {
    ba: {
      plugins: [{ ...analyst, config: { mode: "ba" } }],
      studio: { terminal: { agent: "business-analyst" } },
    },
    qa: { plugins: [{ ...analyst, policy: "default", config: { mode: "qa" } }, reviewer] },
  },
};

describe("readAudienceSelection", () => {
  test.each([
    { name: "unset", env: {}, expected: null },
    { name: "empty", env: { MATE_AUDIENCE: "" }, expected: null },
    { name: "whitespace", env: { MATE_AUDIENCE: "  " }, expected: null },
    { name: "a name", env: { MATE_AUDIENCE: "ba" }, expected: "ba" },
    { name: "a padded name", env: { MATE_AUDIENCE: " ba " }, expected: "ba" },
  ])("$name", ({ env, expected }) => {
    expect(readAudienceSelection(env)).toBe(expected);
  });
});

describe("declaredAudiences", () => {
  test("lists audience names in declared order", () => {
    expect(declaredAudiences(raw)).toEqual(["ba", "qa"]);
  });

  test.each([{ name: "undefined" }, { name: "no key" }, { name: "non-mapping" }])(
    "is empty for $name",
    ({ name }) => {
      const input = name === "undefined" ? undefined : name === "no key" ? {} : { audiences: [] };
      expect(declaredAudiences(input)).toEqual([]);
    },
  );
});

describe("resolveAudience", () => {
  test("no selection is ok with no active audience", () => {
    expect(resolveAudience(raw, null)).toEqual({ ok: true, active: null });
  });

  test("a declared audience is active", () => {
    expect(resolveAudience(raw, "ba")).toEqual({ ok: true, active: "ba" });
  });

  test("an undeclared audience reports requested and declared", () => {
    expect(resolveAudience(raw, "dev")).toEqual({
      ok: false,
      requested: "dev",
      declared: ["ba", "qa"],
    });
  });

  test("an audience cannot be selected when none are declared", () => {
    expect(resolveAudience({ plugins: [base] }, "ba")).toEqual({
      ok: false,
      requested: "ba",
      declared: [],
    });
  });

  test("inherited object keys are not audiences", () => {
    expect(resolveAudience(raw, "constructor").ok).toBe(false);
  });
});

describe("effectivePluginDeclarations", () => {
  test("without an audience equals the base list", () => {
    expect(effectivePluginDeclarations(raw, null)).toEqual([base]);
  });

  test("appends the active audience after base in declared order", () => {
    expect(effectivePluginDeclarations(raw, "qa")).toEqual([
      base,
      { ...analyst, policy: "default", config: { mode: "qa" } },
      reviewer,
    ]);
  });

  test("retains the active audience's own policy and config", () => {
    const [, ba] = effectivePluginDeclarations(raw, "ba");
    expect(ba).toEqual({ ...analyst, config: { mode: "ba" } });
  });

  test("an unknown audience applies base only", () => {
    expect(effectivePluginDeclarations(raw, "dev")).toEqual([base]);
  });

  test("tolerates a missing or malformed config", () => {
    expect(effectivePluginDeclarations(undefined, "ba")).toEqual([]);
    expect(effectivePluginDeclarations({ plugins: "nope", audiences: { ba: 3 } }, "ba")).toEqual(
      [],
    );
  });
});

describe("pluginInstallTargets", () => {
  const packages = (targets: ReturnType<typeof pluginInstallTargets>) =>
    targets.map((target) => [target.audience, target.declarations.map((d) => d.package)]);

  test("without an audience the shared workspace is the only target", () => {
    expect(packages(pluginInstallTargets(raw, null))).toEqual([[null, ["@acme/base"]]]);
  });

  test("an active audience adds its own workspace and no other audience's", () => {
    expect(packages(pluginInstallTargets(raw, "ba"))).toEqual([
      [null, ["@acme/base"]],
      ["ba", ["@acme/analyst"]],
    ]);
    expect(packages(pluginInstallTargets(raw, "qa"))).toEqual([
      [null, ["@acme/base"]],
      ["qa", ["@acme/analyst", "@acme/reviewer"]],
    ]);
  });

  test("the reserved base audience selects the shared workspace only", () => {
    expect(packages(pluginInstallTargets(raw, "base"))).toEqual([[null, ["@acme/base"]]]);
  });

  test("an undeclared audience selects the shared workspace only", () => {
    expect(packages(pluginInstallTargets(raw, "dev"))).toEqual([[null, ["@acme/base"]]]);
  });

  test("the shared target exists even with no base plugin, so a stale workspace is pruned", () => {
    expect(
      packages(pluginInstallTargets({ audiences: { ba: { plugins: [analyst] } } }, null)),
    ).toEqual([[null, []]]);
  });
});

describe("effectivePluginEntries", () => {
  test("keeps each entry's origin", () => {
    expect(effectivePluginEntries(raw, "ba")).toEqual([
      { entry: base, origin: { kind: "base" } },
      { entry: { ...analyst, config: { mode: "ba" } }, origin: { kind: "audience", name: "ba" } },
    ]);
  });

  test("an unknown or reserved audience yields base entries only", () => {
    expect(effectivePluginEntries(raw, "dev")).toEqual([{ entry: base, origin: { kind: "base" } }]);
    expect(effectivePluginEntries(raw, "base")).toEqual([
      { entry: base, origin: { kind: "base" } },
    ]);
  });
});

describe("audiencePluginPackages", () => {
  test("names every package declared under an audience and no base package", () => {
    expect([...audiencePluginPackages(raw)].toSorted()).toEqual([
      "@acme/analyst",
      "@acme/reviewer",
    ]);
  });
});

describe("pluginInstallCommand", () => {
  test("names the selection that installs the workspace", () => {
    expect(pluginInstallCommand({ kind: "base" })).toBe("mate install");
    expect(pluginInstallCommand({ kind: "audience", name: "ba" })).toBe(
      "MATE_AUDIENCE=ba mate install",
    );
  });
});

describe("effectiveStudioAgent", () => {
  test("without an audience uses base", () => {
    expect(effectiveStudioAgent(raw, null)).toBe("developer");
  });

  test("the active audience overrides base", () => {
    expect(effectiveStudioAgent(raw, "ba")).toBe("business-analyst");
  });

  test("an audience without an agent inherits base", () => {
    expect(effectiveStudioAgent(raw, "qa")).toBe("developer");
  });

  test("an unknown audience uses base", () => {
    expect(effectiveStudioAgent(raw, "dev")).toBe("developer");
  });

  test("is undefined when neither names one", () => {
    expect(effectiveStudioAgent({ audiences: { ba: {} } }, "ba")).toBeUndefined();
    expect(effectiveStudioAgent(undefined, null)).toBeUndefined();
  });

  test("returns a non-string value as found for the caller to reject", () => {
    expect(effectiveStudioAgent({ studio: { terminal: { agent: 7 } } }, null)).toBe(7);
  });
});

describe("raw readers", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function companionWith(yaml: string | null): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "audiences-raw-"));
    tempRoots.push(root);
    if (yaml !== null) {
      const dir = path.join(root, ".mate", "config");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "framework.yaml"), yaml, "utf8");
    }
    return root;
  }

  const yaml = [
    "plugins:",
    '  - package: "@acme/base"',
    '    version: "1.0.0"',
    "audiences:",
    "  ba:",
    "    plugins:",
    '      - package: "@acme/analyst"',
    '        version: "1.0.0"',
    "",
  ].join("\n");

  test("readFrameworkRawOrNull parses the file without creating anything", async () => {
    const root = await companionWith(yaml);
    expect(declaredAudiences(await readFrameworkRawOrNull(root))).toEqual(["ba"]);
  });

  test("readFrameworkRawOrNull returns null for a missing or unparsable file", async () => {
    expect(await readFrameworkRawOrNull(await companionWith(null))).toBeNull();
    expect(await readFrameworkRawOrNull(await companionWith(": : :\n  - ["))).toBeNull();
  });

  test("readEffectiveDeclarations reads base plus the active audience", async () => {
    const root = await companionWith(yaml);
    expect(await readEffectiveDeclarations(root, null)).toHaveLength(1);
    expect(await readEffectiveDeclarations(root, "ba")).toHaveLength(2);
  });

  test("readEffectiveEntries reads each entry with its origin", async () => {
    const root = await companionWith(yaml);
    expect((await readEffectiveEntries(root, "ba")).map((item) => item.origin)).toEqual([
      { kind: "base" },
      { kind: "audience", name: "ba" },
    ]);
  });

  test("readers return an empty list when the file is missing", async () => {
    const root = await companionWith(null);
    expect(await readEffectiveDeclarations(root, "ba")).toEqual([]);
    expect(await readEffectiveEntries(root, "ba")).toEqual([]);
  });

  test("readers never write the config file", async () => {
    const root = await companionWith(yaml);
    await readEffectiveEntries(root, "ba");
    await readEffectiveDeclarations(root, "ba");
    expect(await fs.readFile(path.join(root, ".mate", "config", "framework.yaml"), "utf8")).toBe(
      yaml,
    );
  });
});

describe("the reserved base audience", () => {
  const tempRoots: string[] = [];
  afterEach(async () => {
    await Promise.all(
      tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });
  const based = {
    allowedAgents: ["claude"],
    audiences: {
      base: {
        capabilities: [{ name: "openspec" }],
        plugins: [base],
        studio: { terminal: { agent: "developer" } },
        mcpManager: { enabled: { servers: ["acme-docs"] } },
      },
      ba: { plugins: [analyst] },
    },
  };

  test("lifts the base set to the root and leaves the other audiences", () => {
    expect<unknown>(normalizeBaseAudience(based)).toEqual({
      allowedAgents: ["claude"],
      capabilities: [{ name: "openspec" }],
      plugins: [base],
      studio: { terminal: { agent: "developer" } },
      mcpManager: { enabled: { servers: ["acme-docs"] } },
      audiences: { ba: { plugins: [analyst] } },
    });
  });

  test("leaves a root-shaped file as it is", () => {
    expect(normalizeBaseAudience(raw)).toEqual(raw);
  });

  test("refuses a key declared both at the root and under audiences.base", () => {
    expect(() => normalizeBaseAudience({ ...based, plugins: [reviewer] })).toThrow(
      /"plugins".*root.*audiences\.base/,
    );
  });

  test("refuses a key audiences.base may not hold", () => {
    expect(() =>
      normalizeBaseAudience({ audiences: { base: { allowedAgents: ["claude"] } } }),
    ).toThrow(/audiences\.base/);
  });

  test("is never declared and never selected", () => {
    expect(declaredAudiences(based)).toEqual(["ba"]);
    expect(resolveAudience(based, "base")).toEqual({ ok: true, active: null });
  });

  test("always applies: the effective plugins are base's, then the active audience's", () => {
    expect(effectivePluginDeclarations(normalizeBaseAudience(based), "ba")).toEqual([
      base,
      analyst,
    ]);
    expect(effectivePluginDeclarations(based, "ba")).toEqual([base, analyst]);
  });

  test("a raw read of either shape yields the base set at the root", async () => {
    const companionPath = await fs.mkdtemp(path.join(os.tmpdir(), "audiences-base-"));
    tempRoots.push(companionPath);
    const configPath = path.join(companionPath, ".mate", "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, stringify(based), "utf8");

    expect(await readEffectiveDeclarations(companionPath, null)).toEqual([base]);
    expect(await readEffectiveDeclarations(companionPath, "ba")).toEqual([base, analyst]);
  });
});
