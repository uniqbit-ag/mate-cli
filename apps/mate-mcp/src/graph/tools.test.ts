import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createTempDir } from "../../../../test/fixtures";
import { git } from "../../../../packages/mate-core/test/git-checkouts";
import {
  graphFixture,
  linkRepos,
  makeCheckout,
  makeCompanion,
  writeGraphStore,
} from "../../test/mcp-fixtures";
import type { McpWorkingConfig } from "../config";
import type { SourceScope } from "../scope";
import { createMcpServer } from "../server";
import { resolveMcpSources } from "../sources";

let root: string;
let companion: string;
let app: string;
const clients: Client[] = [];

const SCIP = "scip-typescript npm acme-app 1.0.0 packages/acme/src/";
const ACME_LOGIN = `scip:${SCIP}\`login.ts\`/acmeLogin().`;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-graph-tools-");
  companion = await makeCompanion(path.join(root, "acme-companion"));
  app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-app", path: app }]);
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await fs.rm(root, { recursive: true, force: true });
});

async function connect(
  working: McpWorkingConfig[] = [{ repository: "acme/app" }],
  scope?: SourceScope,
): Promise<Client> {
  const sources = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [{ id: "acme-companion", path: companion }],
    working,
  });
  if (!sources.ok) throw new Error(sources.error);
  const server = createMcpServer(sources, () => {}, scope);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "acme-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as Array<{ type: string; text: string }>;
  if (result.isError) return { error: first!.text };
  return JSON.parse(first!.text) as Record<string, any>;
}

const bothGraphs = async () =>
  writeGraphStore(companion, "acme-app", {
    scip: await graphFixture("scip"),
    ast: await graphFixture("ast"),
  });
const astOnly = async (commit?: string) =>
  writeGraphStore(companion, "acme-app", {
    ast: { ...(await graphFixture("ast")), ...(commit ? { built_at_commit: commit } : {}) },
  });

const labels = (symbols: Array<{ label: string }>) => symbols.map((symbol) => symbol.label);

test("find_symbol prefers the SCIP graph and names it", async () => {
  await bothGraphs();
  const body = await call(await connect(), "find_symbol", {
    repository: "acme/app",
    name: "acmelogin",
  });
  expect(body).toMatchObject({ repository: "acme/app", graph: "scip", cut: false });
  // The exact name first, then names that contain it.
  expect(labels(body.symbols)).toEqual(["acmeLogin", "acmeLoginOther"]);
  expect(body.symbols[0]).toEqual({
    handle: ACME_LOGIN,
    label: "acmeLogin",
    kind: "function",
    file: "packages/acme/src/login.ts",
    line: 3,
    endLine: 10,
  });
});

test("find_symbol falls back to the AST graph and names it", async () => {
  await astOnly();
  const body = await call(await connect(), "find_symbol", {
    repository: "acme/app",
    name: "acmeLogin",
  });
  expect(body.graph).toBe("ast");
  expect(body.symbols[0]).toEqual({
    handle: "ast:packages_acme_src_login_acmelogin",
    label: "acmeLogin()",
    file: "packages/acme/src/login.ts",
    line: 3,
  });
});

test("find_symbol filters by kind", async () => {
  await bothGraphs();
  const body = await call(await connect(), "find_symbol", {
    repository: "acme/app",
    name: "acme",
    kind: "type",
  });
  expect(labels(body.symbols)).toEqual(["AcmeSession", "IAcmeSession"]);
});

test("callers returns the calling symbols with file and line, and no code", async () => {
  await bothGraphs();
  const client = await connect();
  const found = await call(client, "find_symbol", { repository: "acme/app", name: "acmeLogin" });
  const body = await call(client, "callers", {
    repository: "acme/app",
    handle: found.symbols[0].handle,
  });
  expect(body).toMatchObject({ graph: "scip", freshness: "unknown", cut: false });
  expect(body.symbol.label).toBe("acmeLogin");
  expect(
    body.edges.map((edge: any) => [edge.caller.label, edge.caller.file, edge.caller.line]),
  ).toEqual([
    ["acmeStart", "packages/acme/src/session.ts", 22],
    ["acmeLoginOther", "packages/other/src/other.ts", 2],
  ]);
  for (const edge of body.edges) {
    expect(edge.depth).toBe(1);
    for (const end of [edge.caller, edge.callee]) {
      for (const key of Object.keys(end)) {
        expect(["handle", "label", "kind", "file", "line", "endLine"]).toContain(key);
      }
    }
  }
});

test("callees follow calls to the depth asked", async () => {
  await bothGraphs();
  const body = await call(await connect(), "callees", {
    repository: "acme/app",
    handle: `scip:${SCIP}\`session.ts\`/acmeStart().`,
    depth: 3,
  });
  // The call from acmeLogin into acme-lib has no symbol in the graph.
  expect(body.edges.map((edge: any) => [edge.callee.label, edge.depth])).toEqual([
    ["acmeLogin", 1],
  ]);
});

test("an unknown handle is a tool error naming find_symbol", async () => {
  await bothGraphs();
  const body = await call(await connect(), "callers", {
    repository: "acme/app",
    handle: "scip:acme-nothing",
  });
  expect(body.error).toContain("find_symbol returns handles");
});

test("implementations come from the SCIP graph", async () => {
  await bothGraphs();
  const body = await call(await connect(), "implementations", {
    repository: "acme/app",
    handle: `scip:${SCIP}\`types.ts\`/IAcmeSession#`,
  });
  expect(body.graph).toBe("scip");
  expect(labels(body.implementations)).toEqual(["AcmeSession"]);
});

test("implementations without SCIP answers that they need the SCIP graph", async () => {
  await astOnly();
  const client = await connect();
  const result = await client.callTool({
    name: "implementations",
    arguments: { repository: "acme/app", handle: "ast:packages_acme_src_session_acmesession" },
  });
  expect(result.isError).toBeFalsy();
  const body = await call(client, "implementations", {
    repository: "acme/app",
    handle: "ast:packages_acme_src_session_acmesession",
  });
  expect(body.graph).toBeNull();
  expect(body.message).toContain("need the SCIP graph");
  expect(body.message).toContain("search_code");
});

test("450 callers are cut to 200", async () => {
  const target = "scip-typescript npm acme-app 1.0.0 src/`acme.ts`/acmeTarget().";
  const callers = Array.from(
    { length: 450 },
    (_, index) => `scip-typescript npm acme-app 1.0.0 src/\`acme.ts\`/acmeCaller${index}().`,
  );
  await writeGraphStore(companion, "acme-app", {
    scip: {
      nodes: [target, ...callers].map((id, index) => ({
        id,
        label: id.split("/").at(-1)!.replace("().", ""),
        source_file: "src/acme.ts",
        line: index + 1,
        symbol_kind: "function",
      })),
      edges: callers.map((source) => ({ source, target, relation: "calls" })),
    },
  });
  const body = await call(await connect(), "callers", {
    repository: "acme/app",
    handle: `scip:${target}`,
  });
  expect(body.edges).toHaveLength(200);
  expect(body.cut).toBe(true);
});

test("an AST graph built at another commit is stale, in graph_status and find_symbol", async () => {
  await astOnly();
  const client = await connect();
  const status = await call(client, "graph_status", { repository: "acme/app" });
  expect(status.store).toBe(".graphify/acme-app");
  expect(status.head).toBe(git(app, "rev-parse", "HEAD").trim());
  expect(status.graphs).toEqual([
    {
      graph: "ast",
      file: ".graphify/acme-app/graphify-out/graph.json",
      size: expect.any(Number),
      state: "loaded",
      nodes: 7,
      edges: 4,
      commit: "abc123",
      freshness: "stale",
    },
  ]);
  const found = await call(client, "find_symbol", { repository: "acme/app", name: "acmeStart" });
  expect(found.freshness).toBe("stale");
});

test("an AST graph built at the served HEAD is fresh", async () => {
  await astOnly(git(app, "rev-parse", "HEAD").trim());
  const found = await call(await connect(), "find_symbol", {
    repository: "acme/app",
    name: "acmeStart",
  });
  expect(found.freshness).toBe("fresh");
});

test("the SCIP graph records no commit, so its answers are unknown", async () => {
  await bothGraphs();
  const status = await call(await connect(), "graph_status", { repository: "acme/app" });
  expect(status.graphs[0]).toMatchObject({ graph: "scip", commit: null, freshness: "unknown" });
});

test("a repository without a store answers no graph and names search_code", async () => {
  const client = await connect();
  const result = await client.callTool({
    name: "find_symbol",
    arguments: { repository: "acme/app", name: "acmeLogin" },
  });
  expect(result.isError).toBeFalsy();
  const found = await call(client, "find_symbol", { repository: "acme/app", name: "acmeLogin" });
  expect(found).toEqual({
    repository: "acme/app",
    graph: null,
    message: "No code graph exists for acme/app. Use search_code and read_file to find code.",
  });
  const callers = await call(client, "callers", { repository: "acme/app", handle: "acme" });
  expect(callers).toMatchObject({ graph: null, message: expect.stringContaining("search_code") });
  const status = await call(client, "graph_status", { repository: "acme/app" });
  expect(status).toMatchObject({ store: null, graphs: [] });
  expect(status.message).toContain("search_code");
});

test("an unparsable graph is reported by graph_status and treated as absent", async () => {
  await writeGraphStore(companion, "acme-app", { scip: "{ acme", ast: await graphFixture("ast") });
  const client = await connect();
  const status = await call(client, "graph_status", { repository: "acme/app" });
  expect(status.graphs[0]).toMatchObject({
    graph: "scip",
    state: "unparsable",
    problem: "not valid JSON",
  });
  const found = await call(client, "find_symbol", { repository: "acme/app", name: "acmeLogin" });
  expect(found.graph).toBe("ast");
});

test("a node in .env.production is returned by no graph tool", async () => {
  await bothGraphs();
  const client = await connect();
  for (const name of ["ACME_LOGIN_MODE", "acme"]) {
    const found = await call(client, "find_symbol", { repository: "acme/app", name });
    expect(found.symbols.map((symbol: any) => symbol.file)).not.toContain(".env.production");
  }
  const callers = await call(client, "callers", { repository: "acme/app", handle: ACME_LOGIN });
  expect(JSON.stringify(callers)).not.toContain(".env.production");
  const handle = await call(client, "callers", {
    repository: "acme/app",
    handle: "scip:scip-typescript npm acme-app 1.0.0 `.env.production`/ACME_LOGIN_MODE.",
  });
  expect(handle.error).toContain("unknown symbol handle");
  const modules = await call(client, "module_overview", { repository: "acme/app" });
  expect(JSON.stringify(modules)).not.toContain(".env.production");
  const dependencies = await call(client, "file_dependencies", {
    repository: "acme/app",
    path: ".env.production",
  });
  expect(dependencies.error).toContain("refused");
});

test("a symbol outside the areas is not returned", async () => {
  await bothGraphs();
  const client = await connect([{ repository: "acme/app", areas: ["packages/acme"] }]);
  const found = await call(client, "find_symbol", { repository: "acme/app", name: "acmeLogin" });
  expect(labels(found.symbols)).toEqual(["acmeLogin"]);
  const callers = await call(client, "callers", { repository: "acme/app", handle: ACME_LOGIN });
  expect(callers.edges.map((edge: any) => edge.caller.label)).toEqual(["acmeStart"]);
  const dependencies = await call(client, "file_dependencies", {
    repository: "acme/app",
    path: "packages/acme/src/login.ts",
  });
  expect(dependencies.importedBy).toEqual(["packages/acme/src/session.ts"]);
});

test("file_dependencies lists imports in both directions", async () => {
  await bothGraphs();
  const client = await connect();
  const session = await call(client, "file_dependencies", {
    repository: "acme/app",
    path: "packages/acme/src/session.ts",
  });
  expect(session).toMatchObject({
    graph: "scip",
    path: "packages/acme/src/session.ts",
    inGraph: true,
    imports: ["packages/acme/src/login.ts", "packages/acme/src/types.ts"],
    importedBy: [],
    cut: false,
  });
  const login = await call(client, "file_dependencies", {
    repository: "acme/app",
    path: "packages/acme/src/login.ts",
  });
  expect(login.importedBy).toEqual(["packages/acme/src/session.ts", "packages/other/src/other.ts"]);
});

test("module_overview lists the AST communities, largest first", async () => {
  await bothGraphs();
  const body = await call(await connect(), "module_overview", { repository: "acme/app" });
  expect(body).toMatchObject({ graph: "ast", freshness: "stale", cut: false });
  expect(body.communities).toEqual([
    {
      id: "0",
      name: "Acme Login",
      symbols: 3,
      files: ["packages/acme/src/index.ts", "packages/acme/src/login.ts"],
      filesCut: false,
    },
    {
      id: "1",
      name: "Acme Session",
      symbols: 2,
      files: ["packages/acme/src/session.ts"],
      filesCut: false,
    },
    {
      id: "2",
      name: "Acme Other",
      symbols: 1,
      files: ["packages/other/src/other.ts"],
      filesCut: false,
    },
  ]);
});

test("an explicit graph folder names the store", async () => {
  await writeGraphStore(companion, "acme-app-graph", { scip: await graphFixture("scip") });
  const client = await connect([{ repository: "acme/app", path: app, graph: "acme-app-graph" }]);
  const status = await call(client, "graph_status", { repository: "acme/app" });
  expect(status.store).toBe(".graphify/acme-app-graph");
  expect(status.graphs.map((graph: any) => graph.graph)).toEqual(["scip"]);
});

test("a repository outside the client's scope has no graph to read", async () => {
  await bothGraphs();
  const client = await connect(undefined, { companions: ["acme-companion"], repositories: [] });
  const body = await call(client, "find_symbol", { repository: "acme/app", name: "acmeLogin" });
  expect(body.error).toBe('find_symbol: unknown repository "acme/app"');
});

test("a handle of a graph the store lacks is unknown, not a missing graph", async () => {
  await astOnly();
  const body = await call(await connect(), "callers", {
    repository: "acme/app",
    handle: ACME_LOGIN,
  });
  expect(body.error).toContain("unknown symbol handle");
});

test("a call cycle is walked once per symbol, to the depth asked", async () => {
  const [a, b] = ["acmeA", "acmeB"].map(
    (name) => `scip-typescript npm acme-app 1.0.0 src/\`acme.ts\`/${name}().`,
  );
  await writeGraphStore(companion, "acme-app", {
    scip: {
      nodes: [a, b].map((id, index) => ({
        id,
        label: id!.split("/").at(-1)!.replace("().", ""),
        source_file: "src/acme.ts",
        line: index + 1,
        symbol_kind: "function",
      })),
      edges: [
        { source: a, target: b, relation: "calls" },
        { source: b, target: a, relation: "calls" },
      ],
    },
  });
  const body = await call(await connect(), "callees", {
    repository: "acme/app",
    handle: `scip:${a}`,
    depth: 3,
  });
  expect(body.edges.map((edge: any) => [edge.caller.label, edge.callee.label, edge.depth])).toEqual(
    [
      ["acmeA", "acmeB", 1],
      ["acmeB", "acmeA", 2],
    ],
  );
  expect(body.cut).toBe(false);
});

test("file_dependencies on the AST graph takes the importer from the link's source_file", async () => {
  await astOnly();
  const session = await call(await connect(), "file_dependencies", {
    repository: "acme/app",
    path: "packages/acme/src/session.ts",
  });
  expect(session).toMatchObject({ graph: "ast", imports: ["packages/acme/src/login.ts"] });
});

test("a graph file that resolves outside the companion is left out and named", async () => {
  const store = await writeGraphStore(companion, "acme-app", { scip: await graphFixture("scip") });
  await fs.writeFile(
    path.join(root, "acme-outside.json"),
    JSON.stringify(await graphFixture("ast")),
  );
  await fs.mkdir(path.join(store, "graphify-out"));
  await fs.symlink(
    path.join(root, "acme-outside.json"),
    path.join(store, "graphify-out/graph.json"),
  );
  const status = await call(await connect(), "graph_status", { repository: "acme/app" });
  expect(status.problems).toEqual([
    ".graphify/acme-app/graphify-out/graph.json: left out, it resolves outside the companion",
  ]);
  expect(status.graphs.map((graph: any) => graph.graph)).toEqual(["scip"]);
});

test("a withheld owning companion out of scope is not named in the refusal", async () => {
  await bothGraphs();
  const sources = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [{ id: "acme-companion", path: companion }],
    working: [{ repository: "acme/app" }],
  });
  if (!sources.ok) throw new Error(sources.error);
  const root = sources.companions[0]!.root;
  sources.companions[0]!.forge = {
    label: "companions[0] (acme-companion)",
    refreshMinutes: 15,
    current: () => ({ root, commit: "a".repeat(40), withheld: "acme refused" }),
    refresh: async () => undefined,
  };
  const server = createMcpServer(sources, () => {}, { companions: [], repositories: ["acme/app"] });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "acme-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  clients.push(client);

  const status = await call(client, "graph_status", { repository: "acme/app" });

  expect(status.error).toContain('repository "acme/app": withheld');
  expect(status.error).not.toContain("acme-companion");
});
