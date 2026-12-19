import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { audienceOrigin, pluginPackageRoot, userPluginsFilePath } from "./paths";
import { inspectDeclaredPlugins, verifyDeclaredPlugins } from "./verify";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function companion(
  plugins: Array<{ package: string; version: string; config?: unknown }>,
  audiences?: Record<
    string,
    { plugins: Array<{ package: string; version: string; config?: unknown }> }
  >,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "verify-"));
  roots.push(dir);
  await fs.mkdir(path.join(dir, ".mate", "config"), { recursive: true });
  await fs.writeFile(
    path.join(dir, ".mate", "config", "framework.yaml"),
    JSON.stringify({ plugins, audiences }),
  );
  return dir;
}

async function install(
  dir: string,
  name: string,
  marker?: string,
  audience: string | null = null,
): Promise<void> {
  const root = pluginPackageRoot(dir, name, audienceOrigin(audience));
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }),
  );
  const side = marker
    ? `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`
    : "";
  await fs.writeFile(
    path.join(root, "index.js"),
    `${side}export default () => ({ id: "p", kind: "capability", label: "p", description: "p",
  defaultSelected: false, isEnabled: () => true, apply: async () => {}, teardown: async () => {} });`,
  );
}

describe("verifyDeclaredPlugins", () => {
  test("passes when every declared plugin is installed and loadable", async () => {
    const dir = await companion([{ package: "@acme/reader", version: "1.0.0" }]);
    await install(dir, "@acme/reader");
    expect(await verifyDeclaredPlugins(dir, { env: {} })).toEqual([]);
  });

  test("a missing package says setup must install it", async () => {
    const dir = await companion([{ package: "@acme/reader", version: "1.0.0" }]);
    const failures = await verifyDeclaredPlugins(dir, { env: {} });
    expect(failures[0]?.reason).toMatch(/not installed.*install --yes --frozen-plugins/);
  });

  test("a credential from the environment loads; an unset one names the variable", async () => {
    const dir = await companion([
      { package: "@acme/reader", version: "1.0.0", config: { token: "${ACME_READ_TOKEN}" } },
    ]);
    await install(dir, "@acme/reader");
    expect(await verifyDeclaredPlugins(dir, { env: { ACME_READ_TOKEN: "t" } })).toEqual([]);
    const failures = await verifyDeclaredPlugins(dir, { env: {} });
    expect(failures[0]?.reason).toMatch(/ACME_READ_TOKEN/);
  });

  test("reports the capability IDs of the verified plugins only", async () => {
    const dir = await companion([
      { package: "@acme/reader", version: "1.0.0" },
      { package: "@acme/missing", version: "1.0.0" },
    ]);
    await install(dir, "@acme/reader");
    const result = await inspectDeclaredPlugins(dir, { env: {} });
    expect(result.capabilities).toEqual(["p"]);
    expect(result.failures.map((failure) => failure.package)).toEqual(["@acme/missing"]);
  });
});

describe("verifyDeclaredPlugins audiences", () => {
  const NEEDS_TOKEN = { package: "@acme/ba", version: "1.0.0", config: { token: "${BA_TOKEN}" } };

  test("an inactive audience plugin with a missing credential does not fail", async () => {
    const dir = await companion([{ package: "@acme/reader", version: "1.0.0" }], {
      ba: { plugins: [NEEDS_TOKEN] },
    });
    await install(dir, "@acme/reader");
    await install(dir, "@acme/ba", undefined, "ba");

    expect(await verifyDeclaredPlugins(dir, { env: {} })).toEqual([]);
    expect(await verifyDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "qa" } })).toEqual([]);
  });

  test("the active audience's plugin is verified", async () => {
    const dir = await companion([{ package: "@acme/reader", version: "1.0.0" }], {
      ba: { plugins: [NEEDS_TOKEN] },
    });
    await install(dir, "@acme/reader");
    await install(dir, "@acme/ba", undefined, "ba");

    const failures = await verifyDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "ba" } });
    expect(failures.map((failure) => failure.package)).toEqual(["@acme/ba"]);
    expect(failures[0]?.reason).toMatch(/BA_TOKEN/);
    expect(
      await verifyDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "ba", BA_TOKEN: "t" } }),
    ).toEqual([]);
  });

  test("an audience plugin present only in the shared workspace is not installed", async () => {
    const dir = await companion([], {
      ba: { plugins: [{ package: "@acme/ba", version: "1.0.0" }] },
    });
    await install(dir, "@acme/ba");

    const failures = await verifyDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "ba" } });
    expect(failures.map((failure) => failure.package)).toEqual(["@acme/ba"]);
    expect(failures[0]?.reason).toMatch(/not installed/);
  });

  test("a missing active-audience package is reported and an inactive one is not", async () => {
    const dir = await companion([], {
      ba: { plugins: [{ package: "@acme/ba", version: "1.0.0" }] },
      qa: { plugins: [{ package: "@acme/qa", version: "1.0.0" }] },
    });

    const result = await inspectDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "ba" } });
    expect(result.failures.map((failure) => failure.package)).toEqual(["@acme/ba"]);
  });

  test("a missing audience package names the audience in its install command", async () => {
    const dir = await companion([], {
      po: { plugins: [{ package: "@acme/reader", version: "1.0.0" }] },
    });

    const failures = await verifyDeclaredPlugins(dir, { env: { MATE_AUDIENCE: "po" } });
    expect(failures[0]?.reason).toContain("`MATE_AUDIENCE=po mate install --yes --frozen-plugins`");
  });
});

describe("user plugin inspection", () => {
  test("a missing user plugin is a warning, not a failure", async () => {
    const savedHome = process.env.HOME;
    process.env.HOME = await fs.mkdtemp(path.join(os.tmpdir(), "verify-user-home-"));
    roots.push(process.env.HOME);
    try {
      const dir = await companion([]);
      await new GlobalConfigStore(path.join(process.env.HOME, ".mate", "config.yaml")).register(
        dir,
      );
      await fs.mkdir(path.dirname(userPluginsFilePath()), { recursive: true });
      await fs.writeFile(
        userPluginsFilePath(),
        'plugins:\n  - package: "@acme/notes"\n    version: "1.0.0"\n',
      );

      const inspection = await inspectDeclaredPlugins(dir, { env: {}, includeLocal: true });

      expect(inspection.failures).toEqual([]);
      expect(inspection.warnings.map((warning) => warning.package)).toEqual(["@acme/notes"]);
      expect(inspection.warnings[0]?.reason).toContain("mate plugin install --user");
    } finally {
      process.env.HOME = savedHome;
    }
  });
});
