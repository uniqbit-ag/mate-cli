import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createTempDir } from "../../../../test/fixtures";
import {
  graphFixture,
  linkRepos,
  makeCheckout,
  makeCompanion,
  writeGraphStore,
} from "../../test/mcp-fixtures";
import { createMcpServer } from "../server";
import { resolveMcpSources } from "../sources";
import { buildIndex } from "./indexes";
import { loadAst } from "./load-ast";
import { loadScip } from "./load-scip";
import { GraphRegistry, MAX_GRAPH_BYTES } from "./registry";
import type { GraphFile } from "./store";

let root: string;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-graph-load-");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const SCIP = "scip-typescript npm acme-app 1.0.0 packages/acme/src/";

test("the SCIP graph maps nodes to symbols and keeps calls, imports and implements", async () => {
  const data = loadScip(await graphFixture("scip"));

  expect(data.kind).toBe("scip");
  expect(data.commit).toBeUndefined();
  expect(data.symbols.find((symbol) => symbol.label === "acmeLogin")).toEqual({
    handle: `scip:${SCIP}\`login.ts\`/acmeLogin().`,
    label: "acmeLogin",
    kind: "function",
    file: "packages/acme/src/login.ts",
    line: 3,
    endLine: 10,
  });
  // A node without a source file is no symbol.
  expect(data.symbols.map((symbol) => symbol.label)).not.toContain("acmeNoFile");
  expect(new Set(data.edges.map((edge) => edge.relation))).toEqual(
    new Set(["calls", "imports", "implements"]),
  );

  const index = buildIndex(data);
  // The call into acme-lib has no symbol in the graph and is not indexed.
  expect(index.outgoing("calls", `scip:${SCIP}\`login.ts\`/acmeLogin().`)).toEqual([]);
  expect(index.incoming("implements", `scip:${SCIP}\`types.ts\`/IAcmeSession#`)).toEqual([
    `scip:${SCIP}\`session.ts\`/AcmeSession#`,
  ]);
});

test("the AST graph maps L<n> locations, communities and the build commit", async () => {
  const data = loadAst(await graphFixture("ast"));

  expect(data.kind).toBe("ast");
  expect(data.commit).toBe("abc123");
  expect(data.symbols.find((symbol) => symbol.label === "acmeLogin()")).toEqual({
    handle: "ast:packages_acme_src_login_acmelogin",
    label: "acmeLogin()",
    file: "packages/acme/src/login.ts",
    line: 3,
    community: { id: "0", name: "Acme Login" },
  });
  // Concept and external nodes are no symbols.
  const labels = data.symbols.map((symbol) => symbol.label);
  expect(labels).not.toContain("Acme Login Flow");
  expect(labels).not.toContain("acme-lib");

  const index = buildIndex(data);
  expect(index.incoming("calls", "ast:packages_acme_src_login_acmelogin").toSorted()).toEqual([
    "ast:packages_acme_src_session_acmestart",
    "ast:packages_other_src_other_acmeloginother",
  ]);
  // The graph is undirected: the endpoint in the link's source_file is the
  // caller or importer, whichever of source and target it is.
  expect(index.outgoing("calls", "ast:packages_acme_src_session_acmestart")).toEqual([
    "ast:packages_acme_src_login_acmelogin",
  ]);
  expect(index.outgoing("imports", "ast:packages_acme_src_session")).toEqual([
    "ast:packages_acme_src_login",
  ]);
  expect(index.outgoing("imports", "ast:packages_acme_src_index")).toEqual([
    "ast:packages_acme_src_login_acmelogin",
  ]);
});

test("an unknown relation is ignored, in both formats", async () => {
  const scip = loadScip(await graphFixture("scip"));
  const ast = loadAst(await graphFixture("ast"));
  for (const data of [scip, ast]) {
    const relations = data.edges.map((edge) => edge.relation as string);
    expect(relations).not.toContain("acme_future_relation");
    expect(relations.every((relation) => typeof relation === "string")).toBe(true);
  }
  // `uses` and `contains` are no relation group either.
  expect(scip.edges).toHaveLength(8);
  expect(buildIndex(ast).outgoing("calls", "ast:packages_acme_src_session_acmestart")).toEqual([
    "ast:packages_acme_src_login_acmelogin",
  ]);
});

async function graphFile(kind: "scip" | "ast", content: string): Promise<GraphFile> {
  const file = path.join(root, `${kind}-graph.json`);
  await fs.writeFile(file, content);
  const stat = await fs.stat(file);
  return {
    key: `acme-companion\0${kind}`,
    kind,
    path: file,
    display: `.graphify/acme-app/${kind}`,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

test("an unparsable file is reported, not thrown", async () => {
  const registry = new GraphRegistry();
  expect(await registry.load(await graphFile("scip", "{ acme"))).toEqual({
    state: "unparsable",
    problem: "not valid JSON",
  });
  expect(await registry.load(await graphFile("ast", '{"acme": []}'))).toEqual({
    state: "unparsable",
    problem: "not a node-link graph: no nodes list",
  });
});

test("an unparsable graph is parsed again on the next load", async () => {
  const registry = new GraphRegistry();
  const file = await graphFile("ast", "{ acme");
  expect((await registry.load(file)).state).toBe("unparsable");
  await fs.writeFile(file.path, JSON.stringify(await graphFixture("ast")));
  expect((await registry.load(file)).state).toBe("loaded");
});

test("a file over the size cap is refused without being read", async () => {
  expect(MAX_GRAPH_BYTES).toBe(512 * 1024 * 1024);
  let reads = 0;
  const registry = new GraphRegistry({
    maxBytes: 64,
    readFile: async (file) => {
      reads++;
      return fs.readFile(file, "utf8");
    },
  });
  const file = await graphFile("scip", JSON.stringify(await graphFixture("scip")));
  expect(file.size).toBeGreaterThan(64);
  expect(await registry.load(file)).toEqual({ state: "too-large" });
  expect(reads).toBe(0);
});

test("a graph file that changed is parsed again and replaces the loaded one", async () => {
  let reads = 0;
  const registry = new GraphRegistry({
    readFile: async (file) => {
      reads++;
      return fs.readFile(file, "utf8");
    },
  });
  const first = await graphFile("ast", JSON.stringify(await graphFixture("ast")));
  const loaded = await registry.load(first);
  expect(await registry.load({ ...first })).toBe(loaded);
  expect(reads).toBe(1);

  const reloaded = await registry.load({ ...first, mtimeMs: first.mtimeMs + 1000 });
  expect(reads).toBe(2);
  expect(reloaded.state).toBe("loaded");
  expect(reloaded).not.toBe(loaded);
});

test("concurrent loads of one graph share one read", async () => {
  let reads = 0;
  const registry = new GraphRegistry({
    readFile: async (file) => {
      reads++;
      return fs.readFile(file, "utf8");
    },
  });
  const file = await graphFile("ast", JSON.stringify(await graphFixture("ast")));
  const [first, second] = await Promise.all([registry.load(file), registry.load(file)]);
  expect(first.state).toBe("loaded");
  expect(second).toBe(first);
  expect(reads).toBe(1);
});

test("no graph file is read before the first graph tool call, and each only once", async () => {
  const companion = await makeCompanion(path.join(root, "acme-companion"));
  const app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-app", path: app }]);
  await writeGraphStore(companion, "acme-app", {
    scip: await graphFixture("scip"),
    ast: await graphFixture("ast"),
  });
  const sources = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [{ id: "acme-companion", path: companion }],
    working: [{ repository: "acme/app" }],
  });
  if (!sources.ok) throw new Error(sources.error);

  const read: string[] = [];
  const registry = new GraphRegistry({
    readFile: async (file) => {
      read.push(path.basename(path.dirname(file)));
      return fs.readFile(file, "utf8");
    },
  });
  const server = createMcpServer(sources, () => {}, undefined, registry);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "acme-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await client.listTools();
    await client.callTool({ name: "list_sources", arguments: {} });
    expect(read).toEqual([]);

    await client.callTool({
      name: "find_symbol",
      arguments: { repository: "acme/app", name: "acmeLogin" },
    });
    expect(read).toEqual(["scip-out"]);

    await client.callTool({
      name: "find_symbol",
      arguments: { repository: "acme/app", name: "acmeStart" },
    });
    await client.callTool({ name: "graph_status", arguments: { repository: "acme/app" } });
    expect(read).toEqual(["scip-out", "graphify-out"]);
  } finally {
    await client.close();
  }
});
