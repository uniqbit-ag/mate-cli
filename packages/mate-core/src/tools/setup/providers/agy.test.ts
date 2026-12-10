import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { FRAMEWORK_NAME } from "../../../framework";
import { getActiveDistribution } from "../../../distribution";
import { createAgyPlugin as createAgyPluginFromEntry } from "../../../plugins";
import { companionBlockMarkers } from "../../../runtime/managed-block";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import type { SetupContext } from "../plugin";
import { createAgyPlugin } from "./agy";

const markers = companionBlockMarkers(FRAMEWORK_NAME);
const TEAM_TEXT = "# Team rules\n\nUse tabs.\n";

const tempRoots: string[] = [];

async function makeCompanion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-provider-"));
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

describe("agy provider", () => {
  test("is enabled by allowedAgents and off by default", () => {
    const plugin = createAgyPlugin();

    expect(plugin.id).toBe("agy");
    expect(plugin.label).toBe("Antigravity CLI");
    expect(plugin.kind).toBe("provider");
    expect(plugin.defaultSelected).toBe(false);
    expect(plugin.isEnabled({ allowedAgents: ["agy"], capabilities: [] })).toBe(true);
    expect(
      plugin.isEnabled({ allowedAgents: ["claude", "opencode", "pi"], capabilities: [] }),
    ).toBe(false);
    expect(
      plugin.isEnabled({ capabilities: [] } as Partial<FrameworkConfig> as FrameworkConfig),
    ).toBe(false);
  });

  test("hosts instructions in the companion AGENTS.md", () => {
    const ctx = makeCtx("/acme", ["agy"]);
    expect(createAgyPlugin().hosting?.instructions?.getFilePath(ctx)).toBe(
      path.join("/acme", "AGENTS.md"),
    );
  });

  test("apply adds mate's block and keeps team text", async () => {
    const companionPath = await makeCompanion();
    const agentsPath = path.join(companionPath, "AGENTS.md");
    await fs.writeFile(agentsPath, TEAM_TEXT, "utf8");

    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));

    const content = await fs.readFile(agentsPath, "utf8");
    expect(content).toContain("Use tabs.");
    expect(content).toContain(markers.start);
  });

  test("apply writes nothing in a hub", async () => {
    const companionPath = await makeCompanion();

    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"], "hub"));

    await expect(fs.access(path.join(companionPath, "AGENTS.md"))).rejects.toThrow();
  });

  test("teardown strips only mate's block when no other reader is active", async () => {
    const companionPath = await makeCompanion();
    const agentsPath = path.join(companionPath, "AGENTS.md");
    await fs.writeFile(agentsPath, TEAM_TEXT, "utf8");
    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));

    await createAgyPlugin().teardown(makeCtx(companionPath, []));

    const content = await fs.readFile(agentsPath, "utf8");
    expect(content).toContain("Use tabs.");
    expect(content).not.toContain(markers.start);
  });

  test("teardown deletes an AGENTS.md that held only mate's block", async () => {
    const companionPath = await makeCompanion();
    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));

    await createAgyPlugin().teardown(makeCtx(companionPath, []));

    await expect(fs.access(path.join(companionPath, "AGENTS.md"))).rejects.toThrow();
  });

  for (const other of ["claude", "opencode", "pi"]) {
    test(`teardown keeps the block while ${other} is active`, async () => {
      const companionPath = await makeCompanion();
      const agentsPath = path.join(companionPath, "AGENTS.md");
      await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));
      const before = await fs.readFile(agentsPath, "utf8");

      await createAgyPlugin().teardown(makeCtx(companionPath, [other]));

      expect(await fs.readFile(agentsPath, "utf8")).toBe(before);
    });
  }
});

describe("agy registration", () => {
  test("the plugin entry exports the factory", () => {
    expect(createAgyPluginFromEntry().id).toBe("agy");
  });

  test("the harness distribution registers agy after pi", () => {
    const ids = getActiveDistribution()
      .registry.getAll()
      .map((plugin) => plugin.id);

    expect(ids.indexOf("agy")).toBeGreaterThan(ids.indexOf("pi"));
  });
});

describe("agy guard hook in the companion", () => {
  const hooksPath = (companion: string) => path.join(companion, ".agents", "hooks.json");

  test("apply adds the mate hook beside a user hook; teardown removes only it", async () => {
    const companionPath = await makeCompanion();
    await fs.mkdir(path.join(companionPath, ".agents"), { recursive: true });
    await fs.writeFile(
      hooksPath(companionPath),
      JSON.stringify({ "acme-lint": { enabled: true } }),
    );

    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));
    const applied = JSON.parse(await fs.readFile(hooksPath(companionPath), "utf8"));
    expect(applied["acme-lint"]).toEqual({ enabled: true });
    expect(applied.mate.PreToolUse[0].hooks[0].command).toContain(
      path.join("agy-hooks", "guard.mjs"),
    );
    expect(applied.mate.PreToolUse[0].matcher).toContain("run_command");

    await createAgyPlugin().teardown(makeCtx(companionPath, []));
    expect(JSON.parse(await fs.readFile(hooksPath(companionPath), "utf8"))).toEqual({
      "acme-lint": { enabled: true },
    });
  });

  test("teardown deletes a hooks file that held only the mate hook", async () => {
    const companionPath = await makeCompanion();
    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"]));

    await createAgyPlugin().teardown(makeCtx(companionPath, []));

    await expect(fs.access(hooksPath(companionPath))).rejects.toThrow();
  });

  test("a hub gets no hook, and both agy files are git-ignored in the companion", async () => {
    const companionPath = await makeCompanion();

    await createAgyPlugin().apply(makeCtx(companionPath, ["agy"], "hub"));

    await expect(fs.access(hooksPath(companionPath))).rejects.toThrow();
    expect(createAgyPlugin().gitignoreEntries?.(makeCtx(companionPath, ["agy"]))).toEqual([
      ".agents/hooks.json",
      ".agents/mcp_config.json",
    ]);
  });

  test("hosts mcp-manager servers it can express and drops the rest", async () => {
    const companionPath = await makeCompanion();
    const ctx = makeCtx(companionPath, ["agy"]);
    const mcp = createAgyPlugin().hosting?.mcp;

    await mcp?.register(ctx, { name: "acme-docs", url: "https://acme.example/mcp" });
    await mcp?.register(ctx, {
      name: "acme-secret",
      url: "https://acme.example/mcp",
      headerRefs: { Authorization: { prefix: "Bearer ", variable: "ACME_TOKEN" } },
    });
    const config = JSON.parse(
      await fs.readFile(path.join(companionPath, ".agents", "mcp_config.json"), "utf8"),
    );
    expect(config.mcpServers).toEqual({ "acme-docs": { serverUrl: "https://acme.example/mcp" } });

    await mcp?.unregister(ctx, "acme-docs");
    await expect(
      fs.access(path.join(companionPath, ".agents", "mcp_config.json")),
    ).rejects.toThrow();
  });
});
