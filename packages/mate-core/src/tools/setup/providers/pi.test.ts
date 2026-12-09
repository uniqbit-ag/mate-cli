import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { FRAMEWORK_NAME } from "../../../framework";
import { getActiveDistribution } from "../../../distribution";
import { createPiPlugin as createPiPluginFromEntry } from "../../../plugins";
import { companionBlockMarkers } from "../../../runtime/managed-block";
import type { SetupContext } from "../plugin";
import { createPiPlugin } from "./pi";

const markers = companionBlockMarkers(FRAMEWORK_NAME);
const TEAM_TEXT = "# Team rules\n\nUse tabs.\n";

const tempRoots: string[] = [];

async function makeCompanion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-provider-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeCtx(companionPath: string, activeProviders: string[], scope?: "hub"): SetupContext {
  return {
    companionPath,
    config: { allowedAgents: activeProviders, capabilities: [] },
    mode: "sync",
    activeProviders,
    ...(scope ? { scope } : {}),
  };
}

describe("pi provider", () => {
  test("is enabled by allowedAgents and off by default", () => {
    const plugin = createPiPlugin();

    expect(plugin.id).toBe("pi");
    expect(plugin.kind).toBe("provider");
    expect(plugin.defaultSelected).toBe(false);
    expect(plugin.isEnabled({ allowedAgents: ["pi"], capabilities: [] })).toBe(true);
    expect(plugin.isEnabled({ allowedAgents: ["claude", "opencode"], capabilities: [] })).toBe(
      false,
    );
    // @ts-expect-error
    expect(plugin.isEnabled({ capabilities: [] })).toBe(false);
  });

  test("hosts instructions in the companion AGENTS.md", () => {
    const ctx = makeCtx("/acme", ["pi"]);
    expect(createPiPlugin().hosting?.instructions?.getFilePath(ctx)).toBe(
      path.join("/acme", "AGENTS.md"),
    );
  });

  test("apply adds mate's block and keeps team text", async () => {
    const companionPath = await makeCompanion();
    const agentsPath = path.join(companionPath, "AGENTS.md");
    await fs.writeFile(agentsPath, TEAM_TEXT, "utf8");

    await createPiPlugin().apply(makeCtx(companionPath, ["pi"]));

    const content = await fs.readFile(agentsPath, "utf8");
    expect(content).toContain("Use tabs.");
    expect(content).toContain(markers.start);
  });

  test("apply writes nothing in a hub", async () => {
    const companionPath = await makeCompanion();

    await createPiPlugin().apply(makeCtx(companionPath, ["pi"], "hub"));

    await expect(fs.access(path.join(companionPath, "AGENTS.md"))).rejects.toThrow();
  });

  test("teardown strips only mate's block when no other reader is active", async () => {
    const companionPath = await makeCompanion();
    const agentsPath = path.join(companionPath, "AGENTS.md");
    await fs.writeFile(agentsPath, TEAM_TEXT, "utf8");
    await createPiPlugin().apply(makeCtx(companionPath, ["pi"]));

    await createPiPlugin().teardown(makeCtx(companionPath, []));

    const content = await fs.readFile(agentsPath, "utf8");
    expect(content).toContain("Use tabs.");
    expect(content).not.toContain(markers.start);
  });

  test("teardown deletes an AGENTS.md that held only mate's block", async () => {
    const companionPath = await makeCompanion();
    await createPiPlugin().apply(makeCtx(companionPath, ["pi"]));

    await createPiPlugin().teardown(makeCtx(companionPath, []));

    await expect(fs.access(path.join(companionPath, "AGENTS.md"))).rejects.toThrow();
  });

  for (const other of ["claude", "opencode"]) {
    test(`teardown keeps the block while ${other} is active`, async () => {
      const companionPath = await makeCompanion();
      const agentsPath = path.join(companionPath, "AGENTS.md");
      await createPiPlugin().apply(makeCtx(companionPath, ["pi"]));
      const before = await fs.readFile(agentsPath, "utf8");

      await createPiPlugin().teardown(makeCtx(companionPath, [other]));

      expect(await fs.readFile(agentsPath, "utf8")).toBe(before);
    });
  }
});

describe("pi registration", () => {
  test("the plugin entry exports the factory", () => {
    expect(createPiPluginFromEntry().id).toBe("pi");
  });

  test("the harness distribution registers pi after claude and opencode", () => {
    const ids = getActiveDistribution()
      .registry.getAll()
      .map((plugin) => plugin.id);

    expect(ids.indexOf("pi")).toBeGreaterThan(ids.indexOf("claude"));
    expect(ids.indexOf("pi")).toBeGreaterThan(ids.indexOf("opencode"));
  });
});
