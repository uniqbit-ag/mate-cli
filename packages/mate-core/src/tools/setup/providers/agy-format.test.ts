import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { applySetupCompatibilities } from "../../setup";
import type {
  CapabilityContributionInput,
  CapabilityPlugin,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "../plugin";
import {
  reconcileAgyContributions,
  renderAgyMcpServers,
  renderAgyWorkingDocuments,
  toAgyMcpEntry,
} from "./agy-format";
import { createAgyPlugin } from "./agy";
import { createClaudePlugin } from "./claude";
import { createOpenCodePlugin } from "./opencode";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeCompanion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acme-agy-surface-"));
  tempRoots.push(dir);
  return dir;
}

function input(
  enabled: boolean,
  mcpServers: CapabilityContributionInput["contributions"]["mcpServers"],
) {
  return { pluginId: "acme", enabled, capabilityEnabled: enabled, contributions: { mcpServers } };
}

function ctx(companionPath: string): SetupContext {
  return {
    companionPath,
    config: { allowedAgents: ["agy"], capabilities: [] },
    mode: "sync",
    activeProviders: ["agy"],
  };
}

const mcpPath = (companion: string) => path.join(companion, ".agents", "mcp_config.json");

describe("agy MCP rendering", () => {
  test("renders local and remote servers in agy's shape", () => {
    expect(toAgyMcpEntry({ name: "acme-search", command: "acme-search", args: ["serve"] })).toEqual(
      {
        entry: { command: "acme-search", args: ["serve"] },
      },
    );
    expect(toAgyMcpEntry({ name: "acme", command: "acme", env: { ACME_MODE: "fast" } })).toEqual({
      entry: { command: "acme", args: [], env: { ACME_MODE: "fast" } },
    });
    expect(
      toAgyMcpEntry({ name: "acme-remote", url: "https://acme.example/mcp", transport: "sse" }),
    ).toEqual({ entry: { serverUrl: "https://acme.example/mcp" } });
  });

  test("withholds a server with neither a command nor a URL", () => {
    const { entries, warnings } = renderAgyMcpServers([input(true, [{ name: "acme-empty" }])]);

    expect(entries).toEqual({});
    expect(warnings[0]).toContain("acme-empty");
  });

  test("withholds a server with variable references and warns", () => {
    const { entries, warnings } = renderAgyMcpServers([
      input(true, [
        { name: "acme-docs", command: "acme-docs", envRefs: ["ACME_TOKEN"] },
        { name: "acme-search", command: "acme-search", args: ["serve"] },
      ]),
      input(false, [{ name: "acme-off", command: "acme-off" }]),
    ]);

    expect(Object.keys(entries)).toEqual(["acme-search"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("acme-docs");
    expect(warnings[0]).toContain("ACME_TOKEN");
  });

  test("the working render carries the mate hook and the servers", async () => {
    const companionPath = await makeCompanion();
    const rendered = await renderAgyWorkingDocuments(ctx(companionPath), [
      input(true, [{ name: "acme-search", command: "acme-search", args: ["serve"] }]),
    ]);

    expect(rendered.documents.map((document) => document.path)).toEqual([
      ".agents/hooks.json",
      ".agents/mcp_config.json",
    ]);
    expect(rendered.documents[0]?.regions[0]).toMatchObject({ at: ["mate"], kind: "value" });
  });
});

describe("agy companion reconcile", () => {
  test("sets enabled servers, removes disabled ones and keeps user servers", async () => {
    const companionPath = await makeCompanion();
    await fs.mkdir(path.dirname(mcpPath(companionPath)), { recursive: true });
    await fs.writeFile(
      mcpPath(companionPath),
      JSON.stringify({
        mcpServers: { "acme-local": { command: "acme" }, "acme-off": { command: "x" } },
      }),
    );

    await reconcileAgyContributions(ctx(companionPath), [
      input(true, [{ name: "acme-search", command: "acme-search", args: ["serve"] }]),
      input(false, [{ name: "acme-off", command: "acme-off" }]),
    ]);

    expect(JSON.parse(await fs.readFile(mcpPath(companionPath), "utf8")).mcpServers).toEqual({
      "acme-local": { command: "acme" },
      "acme-search": { command: "acme-search", args: ["serve"] },
    });
  });

  test.each([
    { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp@4.2.0"] }, removed: true },
    { context7: { command: "context7-mcp", args: [] }, removed: true },
    { context7: { command: "bunx", args: ["@upstash/context7-mcp"] }, removed: false },
  ])(
    "a setup pass removes only the context7 server Mate wrote: %j",
    async ({ context7, removed }) => {
      const companionPath = await makeCompanion();
      const acmeLocal = { command: "acme", args: [] };
      await fs.mkdir(path.dirname(mcpPath(companionPath)), { recursive: true });
      await fs.writeFile(
        mcpPath(companionPath),
        JSON.stringify({ mcpServers: { context7, "acme-local": acmeLocal } }),
      );

      await applySetupCompatibilities(
        companionPath,
        { allowedAgents: ["agy"], capabilities: [] },
        "sync",
        [createAgyPlugin()],
      );

      const servers = JSON.parse(await fs.readFile(mcpPath(companionPath), "utf8")).mcpServers;
      expect(servers["acme-local"]).toEqual(acmeLocal);
      expect(servers.context7).toEqual(removed ? undefined : context7);
    },
  );

  test("refuses to rewrite a file that is not JSON", async () => {
    const companionPath = await makeCompanion();
    await fs.mkdir(path.dirname(mcpPath(companionPath)), { recursive: true });
    await fs.writeFile(mcpPath(companionPath), "{ not json");

    await expect(
      reconcileAgyContributions(ctx(companionPath), [
        input(true, [{ name: "acme-search", command: "acme-search" }]),
      ]),
    ).rejects.toThrow(/not valid JSON/);
    expect(await fs.readFile(mcpPath(companionPath), "utf8")).toBe("{ not json");
  });
});

describe("a Capability's MCP servers reach agy", () => {
  function capability(contributions: RuntimeContributionsByRuntime): CapabilityPlugin {
    return {
      id: "acme",
      kind: "capability",
      label: "Acme",
      description: "declares an MCP server",
      defaultSelected: false,
      isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme"),
      async apply() {},
      async teardown() {},
      getRuntimeContributions: () => contributions,
    };
  }

  async function pass(companionPath: string, plugin: CapabilityPlugin, allowedAgents = ["agy"]) {
    await applySetupCompatibilities(
      companionPath,
      { allowedAgents, capabilities: [{ name: "acme" }] },
      "sync",
      [createClaudePlugin(), createOpenCodePlugin(), createAgyPlugin(), plugin],
    );
  }

  const server = { name: "acme-mcp", command: "acme-mcp" };

  test("the runtime-neutral all servers reach agy", async () => {
    const companionPath = await makeCompanion();

    await pass(companionPath, capability({ all: { mcpServers: [server] } }));

    expect(JSON.parse(await fs.readFile(mcpPath(companionPath), "utf8")).mcpServers).toEqual({
      "acme-mcp": { command: "acme-mcp", args: [] },
    });
  });

  test("OpenCode servers alone do not reach agy", async () => {
    const companionPath = await makeCompanion();

    await pass(companionPath, capability({ opencode: { mcpServers: [server] } }));

    await expect(fs.access(mcpPath(companionPath))).rejects.toThrow();
  });

  test("an empty agy mcpServers opts out of all", async () => {
    const companionPath = await makeCompanion();

    await pass(
      companionPath,
      capability({ all: { mcpServers: [server] }, agy: { mcpServers: [] } }),
    );

    await expect(fs.access(mcpPath(companionPath))).rejects.toThrow();
  });

  test("deselecting agy removes the servers it rendered", async () => {
    const companionPath = await makeCompanion();
    const plugin = capability({ all: { mcpServers: [server] } });
    await pass(companionPath, plugin);

    await pass(companionPath, plugin, ["opencode"]);

    await expect(fs.access(mcpPath(companionPath))).rejects.toThrow();
  });
});
