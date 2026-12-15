import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createTempDir } from "../../../test/fixtures";
import { commitFiles, makeCheckout, makeCompanion } from "../test/mcp-fixtures";
import { fullView, scopedView, type SourceScope } from "./scope";
import { createMcpServer } from "./server";
import { resolveMcpSources, type McpSources } from "./sources";

let root: string;
let sources: McpSources;
const clients: Client[] = [];

beforeEach(async () => {
  root = await createTempDir("acme-mcp-scope-");
  const companion = await makeCompanion(path.join(root, "acme-companion"));
  const other = await makeCompanion(path.join(root, "acme-other-companion"));
  const app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  const billing = makeCheckout(path.join(root, "acme-billing"), "git@github.com:acme/billing.git");
  await commitFiles(app, { "src/app.ts": "export const acmeApp = 1;\n" });
  await commitFiles(billing, { "src/billing.ts": "export const acmeBilling = 1;\n" });
  const resolved = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [
      { id: "acme-companion", path: companion },
      { id: "acme-other-companion", path: other },
    ],
    working: [
      { repository: "acme/app", path: app },
      { repository: "acme/billing", path: billing },
    ],
  });
  if (!resolved.ok) throw new Error(resolved.error);
  sources = resolved;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await fs.rm(root, { recursive: true, force: true });
});

async function connect(scope?: SourceScope): Promise<Client> {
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
  return { isError: result.isError === true, text: first!.text };
}

test("out-of-scope ids return undefined like unknown ones; the full view sees all", () => {
  const view = scopedView(sources, { companions: ["acme-companion"], repositories: ["ACME/App"] });
  expect(view.companion("acme-companion")?.id).toBe("acme-companion");
  expect(view.companion("acme-other-companion")).toBeUndefined();
  expect(view.companion("acme-nope")).toBeUndefined();
  expect(view.repository("acme/app")?.repository).toBe("acme/app");
  expect(view.repository("acme/billing")).toBeUndefined();
  expect(fullView(sources).repository("acme/billing")?.repository).toBe("acme/billing");
});

test("an out-of-scope read_file error equals the error for an unknown repository", async () => {
  const client = await connect({ companions: [], repositories: ["acme/app"] });
  const inScope = await call(client, "read_file", { repository: "acme/app", path: "src/app.ts" });
  expect(inScope.isError).toBe(false);
  expect(inScope.text).toContain("acmeApp");

  const outOfScope = await call(client, "read_file", {
    repository: "acme/billing",
    path: "src/billing.ts",
  });
  const notConfigured = await call(client, "read_file", {
    repository: "acme/nope",
    path: "src/billing.ts",
  });
  expect(outOfScope).toEqual({
    isError: true,
    text: 'read_file: unknown repository "acme/billing"',
  });
  expect(notConfigured.isError).toBe(true);
  expect(notConfigured.text.replace("acme/nope", "acme/billing")).toBe(outOfScope.text);
});

test("an out-of-scope companion is answered as unknown", async () => {
  const client = await connect({ companions: ["acme-companion"], repositories: [] });
  const outOfScope = await call(client, "list_specs", { companion: "acme-other-companion" });
  const unknown = await call(client, "list_specs", { companion: "acme-nope" });
  expect(outOfScope).toEqual({
    isError: true,
    text: 'list_specs: unknown companion "acme-other-companion"',
  });
  expect(unknown.text.replace("acme-nope", "acme-other-companion")).toBe(outOfScope.text);
});

test("list_sources holds only the scope, and never names an out-of-scope owner", async () => {
  const scoped = await connect({
    companions: ["acme-other-companion"],
    repositories: ["acme/app"],
  });
  expect(JSON.parse((await call(scoped, "list_sources", {})).text)).toEqual({
    companions: [{ id: "acme-other-companion" }],
    repositories: [{ repository: "acme/app", resolvedBy: "path" }],
  });

  const companionOnly = await connect({ companions: ["acme-companion"], repositories: [] });
  expect(JSON.parse((await call(companionOnly, "list_sources", {})).text)).toEqual({
    companions: [{ id: "acme-companion" }],
    repositories: [],
  });

  const all = await connect();
  const listed = JSON.parse((await call(all, "list_sources", {})).text);
  expect(listed.companions).toHaveLength(2);
  expect(listed.repositories).toEqual([
    { repository: "acme/app", companion: "acme-companion", resolvedBy: "path" },
    { repository: "acme/billing", companion: "acme-companion", resolvedBy: "path" },
  ]);
});
