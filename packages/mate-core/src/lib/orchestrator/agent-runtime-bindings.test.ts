import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { managedRuntimes } from "../../runtime/agent-runtimes";
import { updateCompanionAgyMcpServer } from "../../tools/setup/providers/agy-format";
import {
  agentRuntimeBindings,
  assertCompleteBindings,
  runtimeSurfaces,
} from "./agent-runtime-bindings";

describe("the managed runtime bindings", () => {
  test("bind every managed runtime's adapter under its own id", () => {
    const bindings = agentRuntimeBindings();
    for (const runtime of managedRuntimes()) {
      expect(bindings[runtime].adapter().toolName).toBe(runtime);
    }
  });

  test("list the Runtime Surfaces in render order", () => {
    expect(runtimeSurfaces().map(([runtime]) => runtime)).toEqual(["claude", "opencode", "agy"]);
  });

  test("reject a managed runtime without bindings", () => {
    expect(() => assertCompleteBindings({}, ["acme"])).toThrow(
      'managed Agent Runtime "acme" has no bindings',
    );
  });

  test("reject a binding without its launch adapter, naming both", () => {
    const { adapter: _adapter, ...withoutAdapter } = agentRuntimeBindings().pi;
    expect(() => assertCompleteBindings({ acme: withoutAdapter }, ["acme"])).toThrow(
      'managed Agent Runtime "acme" misses its adapter binding',
    );
  });
});

describe("the agy Runtime Surface withdrawer", () => {
  test("removes a withdrawn server from the companion's agy MCP config, and only once", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-agy-withdraw-"));
    try {
      const withdraw = agentRuntimeBindings().agy.surface?.withdraw;
      expect(withdraw?.guidanceFile).toBe("AGENTS.md");
      await updateCompanionAgyMcpServer(root, "acme-search", { command: "acme-search" });
      await updateCompanionAgyMcpServer(root, "acme-keep", { command: "acme-keep" });

      expect(await withdraw!.removeMcpServer(root, "acme-search")).toBe(true);
      expect(await withdraw!.removeMcpServer(root, "acme-search")).toBe(false);
      // The other server stays until it is withdrawn itself.
      expect(await withdraw!.removeMcpServer(root, "acme-keep")).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
