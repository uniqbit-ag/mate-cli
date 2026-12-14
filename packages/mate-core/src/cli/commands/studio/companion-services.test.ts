import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getActiveDistribution, setActiveDistribution } from "../../../distribution";
import { pluginPackageRoot } from "../../../tools/setup/dynamic-plugins/paths";
import type { Plugin } from "../../../tools/setup/plugin";
import { collectStudioServices, type StudioServicesDeps } from "./companion-services";
import { companionDigest } from "./selection";

const PACKAGE = "@acme/notes";

let root: string;
let imported: string[];
let warnings: string[];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mate-companion-services-")));
  imported = [];
  warnings = [];
});

afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function writeCompanion(
  name: string,
  plugin: { version: string; throws?: boolean; serviceThrows?: boolean } | null,
): Promise<string> {
  const companionPath = path.join(root, name);
  const configDir = path.join(companionPath, ".mate", "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "framework.yaml"),
    plugin
      ? `allowedAgents: []\nplugins:\n  - package: "${PACKAGE}"\n    version: "^1.0.0"\n`
      : "allowedAgents: []\n",
  );
  if (plugin) {
    const packageRoot = pluginPackageRoot(companionPath, PACKAGE);
    await fs.mkdir(packageRoot, { recursive: true });
    await fs.writeFile(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: PACKAGE, version: plugin.version, type: "module", main: "index.js" }),
    );
    await fs.writeFile(
      path.join(packageRoot, "index.js"),
      `export default function createPlugin() {
  ${plugin.throws ? 'throw new Error("acme factory broke");' : ""}
  return {
    id: "acme-notes-plugin", kind: "capability", label: "x", description: "x", defaultSelected: false,
    isEnabled: () => false, apply: async () => {}, teardown: async () => {},
    ${
      plugin.serviceThrows
        ? 'get service() { throw new Error("acme service broke"); },'
        : `service: { apiVersion: 1, id: "acme-notes", label: "Acme notes ${plugin.version}" },`
    }
  };
}
`,
    );
  }
  return companionPath;
}

function collect(registered: string[], deps: StudioServicesDeps = {}) {
  return collectStudioServices({
    own: null,
    plugins: [],
    env: {},
    companions: async () => registered,
    importModule: (specifier) => {
      imported.push(specifier);
      return import(specifier) as Promise<Record<string, unknown>>;
    },
    warn: (message) => warnings.push(message),
    ...deps,
  });
}

const summary = (services: Awaited<ReturnType<typeof collect>>) =>
  services.map(({ service, heldBy }) => ({ id: service.id, label: service.label, heldBy }));

describe("Studio mounts the services of every registered companion", () => {
  test("started outside any companion", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });

    expect(summary(await collect([acme]))).toEqual([
      { id: "acme-notes", label: "Acme notes 1.2.0", heldBy: [companionDigest(acme)] },
    ]);
    expect(warnings).toEqual([]);
  });

  test("started for another companion", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });
    const other = await writeCompanion("acme-other-companion", null);

    const services = await collect([acme, other], { own: { companionPath: other, plugins: [] } });

    expect(summary(services).map((entry) => entry.id)).toEqual(["acme-notes"]);
  });

  test("an unregistered folder contributes nothing", async () => {
    const acme = await writeCompanion("acme-companion", null);
    const stray = await writeCompanion("acme-stray", { version: "1.2.0" });

    expect(await collect([acme])).toEqual([]);
    expect(imported.filter((specifier) => specifier.includes(path.basename(stray)))).toEqual([]);
  });
});

describe("A distribution can keep Studio to its own companion", () => {
  test("a distribution keeps Studio to its own companion", async () => {
    const acme = await writeCompanion("acme-companion", null);
    const other = await writeCompanion("acme-other-companion", { version: "1.2.0" });
    const active = getActiveDistribution();
    setActiveDistribution({
      ...active,
      config: { ...active.config, studio: { companionServices: "own" } },
    });
    try {
      expect(await collect([acme, other], { own: { companionPath: acme, plugins: [] } })).toEqual(
        [],
      );
    } finally {
      setActiveDistribution(active);
    }
    expect(imported).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("Another companion's plugin is loaded only for its service", () => {
  test("the process registry stays with the own companion", async () => {
    const acme = await writeCompanion("acme-companion", null);
    const other = await writeCompanion("acme-other-companion", { version: "1.2.0" });
    const before = getActiveDistribution()
      .registry.getAll()
      .map((plugin) => plugin.id);

    const services = await collect([acme, other], { own: { companionPath: acme, plugins: [] } });

    expect(summary(services).map((entry) => entry.id)).toEqual(["acme-notes"]);
    expect(
      getActiveDistribution()
        .registry.getAll()
        .map((plugin) => plugin.id),
    ).toEqual(before);
  });
});

describe("One service per package", () => {
  test("two companions hold different versions: the highest mounts once", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });
    const other = await writeCompanion("acme-other-companion", { version: "1.3.0" });

    expect(summary(await collect([acme, other]))).toEqual([
      {
        id: "acme-notes",
        label: "Acme notes 1.3.0",
        heldBy: [companionDigest(acme), companionDigest(other)],
      },
    ]);
    expect(warnings).toEqual([`plugin "${PACKAGE}": mounted 1.3.0; ${acme} holds 1.2.0.`]);
  });

  test("the own companion wins", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });
    const other = await writeCompanion("acme-other-companion", { version: "1.3.0" });
    const ownPlugin = {
      id: "acme-notes-plugin",
      service: { apiVersion: 1, id: "acme-notes", label: "Acme notes 1.2.0" },
    } as unknown as Plugin;

    const services = await collect([acme, other], {
      own: {
        companionPath: acme,
        plugins: [{ package: PACKAGE, version: "1.2.0", pluginId: "acme-notes-plugin" }],
      },
      plugins: [ownPlugin],
    });

    expect(summary(services)).toEqual([
      {
        id: "acme-notes",
        label: "Acme notes 1.2.0",
        heldBy: [companionDigest(acme), companionDigest(other)],
      },
    ]);
    expect(warnings).toEqual([`plugin "${PACKAGE}": mounted 1.2.0; ${other} holds 1.3.0.`]);
    expect(imported).toEqual([]);
  });

  test("a failed highest copy falls back to the next one", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });
    const other = await writeCompanion("acme-other-companion", { version: "1.3.0", throws: true });

    const services = await collect([acme, other]);

    expect(summary(services).map((entry) => entry.label)).toEqual(["Acme notes 1.2.0"]);
    expect(warnings.at(-1)).toBe(`plugin "${PACKAGE}": mounted 1.2.0; ${other} holds 1.3.0.`);
  });

  test("the own companion holds a package whose own copy failed to load", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0", throws: true });
    const other = await writeCompanion("acme-other-companion", { version: "1.3.0" });

    const services = await collect([acme, other], { own: { companionPath: acme, plugins: [] } });

    expect(summary(services)).toEqual([
      {
        id: "acme-notes",
        label: "Acme notes 1.3.0",
        heldBy: [companionDigest(acme), companionDigest(other)],
      },
    ]);
  });
});

describe("A companion that fails to load is skipped", () => {
  test("a missing companion", async () => {
    const acme = await writeCompanion("acme-companion", { version: "1.2.0" });
    const gone = path.join(root, "acme-gone");

    const services = await collect([gone, acme]);

    expect(summary(services).map((entry) => entry.id)).toEqual(["acme-notes"]);
    expect(warnings).toEqual([
      `companion ${gone} is missing; its plugin services are not mounted.`,
    ]);
  });

  test("a plugin that throws", async () => {
    const broken = await writeCompanion("acme-broken", { version: "2.0.0", throws: true });
    const acme = await writeCompanion("acme-companion", null);
    const ownPlugin = {
      id: "acme-own",
      service: { apiVersion: 1, id: "acme-own", label: "Acme own" },
    } as unknown as Plugin;

    const services = await collect([broken, acme], {
      own: { companionPath: acme, plugins: [] },
      plugins: [ownPlugin],
    });

    expect(summary(services).map((entry) => entry.id)).toEqual(["acme-own"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(broken);
    expect(warnings[0]).toContain(PACKAGE);
  });

  test("a plugin whose service cannot be read", async () => {
    const broken = await writeCompanion("acme-broken", { version: "2.0.0", serviceThrows: true });

    expect(await collect([broken])).toEqual([]);
    expect(warnings).toEqual([
      `companion ${broken}: plugin "${PACKAGE}" failed to load: acme service broke`,
    ]);
  });
});
