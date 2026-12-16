/** @test-requires sockets */

import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";

const CLI = path.join(import.meta.dirname, "cli.ts");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

interface Scenario {
  root: string;
  companion: string;
}

async function createScenario(): Promise<Scenario> {
  const root = await createTempDir("mate-mcp-e2e-");
  roots.push(root);
  const companion = path.join(root, "acme-companion");
  await fs.mkdir(companion, { recursive: true });
  return { root, companion };
}

async function runMateMcp(
  args: string[],
  options: { input?: string; env?: Record<string, string> } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bun", CLI, ...args], {
    stdin: options.input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...options.env },
  });
  if (options.input !== undefined && child.stdin) {
    child.stdin.write(options.input);
    await child.stdin.end();
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "acme-client", version: "1.0.0" },
  },
};

describe("mate-mcp e2e: serve", () => {
  test("--help after a subcommand prints the usage and exits 0", async () => {
    for (const subcommand of ["serve", "doctor"]) {
      const result = await runMateMcp([subcommand, "--help"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("mate-mcp serve");
      expect(result.stderr).toBe("");
    }
  });

  test("the first bytes on stdout are the JSON-RPC answer to initialize", async () => {
    const scenario = await createScenario();
    await fs.mkdir(path.join(scenario.companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(scenario.companion, ".mate", "config", "framework.yaml"),
      "capabilities: [openspec]\n",
    );
    const config = path.join(scenario.root, "acme-mcp.yaml");
    await fs.writeFile(
      config,
      `version: 1\ncompanions:\n  - id: acme-companion\n    path: ${JSON.stringify(scenario.companion)}\n`,
    );

    const result = await runMateMcp(["serve", "--config", config], {
      input: `${JSON.stringify(INITIALIZE)}\n`,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.startsWith('{"')).toBe(true);
    const answer = JSON.parse(result.stdout.split("\n")[0]!);
    expect(answer).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "mate-mcp" } },
    });
    expect(answer.result.instructions).toContain("resolve_context");
  });

  test("a missing config exits non-zero, names the path on stderr and serves nothing", async () => {
    const scenario = await createScenario();
    const config = path.join(scenario.root, "acme-mcp.yaml");

    const result = await runMateMcp(["serve", "--config", config], {
      input: `${JSON.stringify(INITIALIZE)}\n`,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(config);
    expect(result.stdout).toBe("");
  });

  test("an http client with a short token stops the start, naming the variable and the client", async () => {
    const scenario = await createScenario();
    await fs.mkdir(path.join(scenario.companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(scenario.companion, ".mate", "config", "framework.yaml"),
      "capabilities: [openspec]\n",
    );
    const config = path.join(scenario.root, "acme-mcp.yaml");
    await fs.writeFile(
      config,
      [
        "version: 1",
        "server:",
        "  transport: http",
        "access:",
        "  clients:",
        "    - name: ci-bot",
        "      tokenEnv: ACME_MCP_CI",
        "      companions: [acme-companion]",
        "companions:",
        "  - id: acme-companion",
        `    path: ${JSON.stringify(scenario.companion)}`,
        "",
      ].join("\n"),
    );

    const result = await runMateMcp(["serve", "--config", config], {
      env: { ACME_MCP_CI: "acme-short12" },
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("ACME_MCP_CI");
    expect(result.stderr).toContain("ci-bot");
    expect(result.stderr).not.toContain("acme-short12");
    expect(result.stdout).toBe("");
  });
});
