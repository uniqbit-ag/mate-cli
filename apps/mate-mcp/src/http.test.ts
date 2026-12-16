/** @test-requires sockets */

import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createTempDir } from "../../../test/fixtures";
import { makeCompanion, writeConfig } from "../test/mcp-fixtures";
import type { McpClient } from "./clients";
import type { McpHttpServerConfig } from "./config";
import {
  MCP_PATH,
  PLAINTEXT_WARNING,
  startMcpHttpServer,
  startupWarnings,
  type McpHttpHandle,
  type McpHttpOptions,
} from "./http";
import { runMcpCommand } from "./index";
import { resolveMcpSources, type McpSources } from "./sources";

const TOKEN_CI = "acme-fake-ci-token-0000000000000001";
const TOKEN_TEAM = "acme-fake-team-token-00000000000002";

const clients: McpClient[] = [
  { name: "ci-bot", token: TOKEN_CI, scope: { companions: ["acme-companion"], repositories: [] } },
  { name: "acme-team", token: TOKEN_TEAM, scope: { companions: [], repositories: [] } },
];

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

let root: string;
let sources: McpSources;
let logs: string[];
const handles: McpHttpHandle[] = [];
const sdkClients: Client[] = [];

beforeEach(async () => {
  root = await createTempDir("acme-mcp-http-");
  const companion = await makeCompanion(path.join(root, "acme-companion"));
  const resolved = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [{ id: "acme-companion", path: companion }],
    working: [],
  });
  if (!resolved.ok) throw new Error(resolved.error);
  sources = resolved;
  logs = [];
});

afterEach(async () => {
  await Promise.allSettled(sdkClients.splice(0).map((client) => client.close()));
  await Promise.allSettled(handles.splice(0).map((handle) => handle.stop()));
  await fs.rm(root, { recursive: true, force: true });
});

function start(
  server: Partial<McpHttpServerConfig> = {},
  extra: Pick<McpHttpOptions, "maxSessionsPerClient"> = {},
): McpHttpHandle {
  const handle = startMcpHttpServer(sources, {
    ...extra,
    server: {
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      allowedHosts: [],
      allowedOrigins: [],
      ...server,
    },
    clients,
    log: (message) => logs.push(message),
  });
  handles.push(handle);
  return handle;
}

async function connect(handle: McpHttpHandle, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "acme-client", version: "1.0.0" });
  await client.connect(transport);
  sdkClients.push(client);
  return { client, transport };
}

function post(url: string, headers: Record<string, string>, body: unknown = INITIALIZE) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("the default bind is loopback and answers MCP at /mcp", async () => {
  const handle = start();
  expect(handle.url).toBe(`http://127.0.0.1:${handle.port}${MCP_PATH}`);
  const { client } = await connect(handle, TOKEN_CI);
  expect(client.getServerVersion()?.name).toBe("mate-mcp");
  expect(logs.join("\n")).not.toContain(PLAINTEXT_WARNING);
});

test("another path gets 404", async () => {
  const handle = start();
  const response = await post(`http://127.0.0.1:${handle.port}/acme`, {
    authorization: `Bearer ${TOKEN_CI}`,
  });
  expect(response.status).toBe(404);
});

test("a request without a token gets 401 with WWW-Authenticate: Bearer", async () => {
  const handle = start();
  const response = await post(handle.url, {});
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe("Bearer");
});

test("a wrong token gets 401 with a body that names no client", async () => {
  const handle = start();
  const missing = await post(handle.url, {});
  const wrong = await post(handle.url, { authorization: `Bearer ${TOKEN_CI}x` });
  expect(wrong.status).toBe(401);
  expect(wrong.headers.get("www-authenticate")).toBe("Bearer");
  const body = await wrong.text();
  for (const name of ["ci-bot", "acme-team", TOKEN_CI, TOKEN_TEAM]) {
    expect(body).not.toContain(name);
  }
  expect(body).toBe(await missing.text());
  expect(logs.join("\n")).not.toContain(TOKEN_CI);
});

test("a foreign Origin gets 403, an allowed one passes", async () => {
  const handle = start({ allowedOrigins: ["https://app.acme.example"] });
  const auth = { authorization: `Bearer ${TOKEN_CI}` };
  expect((await post(handle.url, { ...auth, origin: "https://evil.example" })).status).toBe(403);
  expect((await post(handle.url, { ...auth, origin: "https://app.acme.example" })).status).toBe(
    200,
  );
});

test("a foreign Host gets 403; a Host listed in allowedHosts passes", async () => {
  const handle = start({ allowedHosts: ["mcp.acme.example"] });
  const auth = { authorization: `Bearer ${TOKEN_CI}` };
  expect((await post(handle.url, { ...auth, host: "evil.example" })).status).toBe(403);
  expect((await post(handle.url, { ...auth, host: "mcp.acme.example" })).status).toBe(200);
});

test("a valid token initializes and lists the tools", async () => {
  const handle = start();
  const { client } = await connect(handle, TOKEN_CI);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toContain("list_sources");
  const listed = await client.callTool({ name: "list_sources", arguments: {} });
  const [first] = listed.content as Array<{ text: string }>;
  expect(JSON.parse(first!.text)).toEqual({
    companions: [{ id: "acme-companion" }],
    repositories: [],
  });
});

test("past the per-client cap, the client's least recently used session is closed", async () => {
  const handle = start({}, { maxSessionsPerClient: 2 });
  const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
  const open = async (token: string) => {
    const response = await post(handle.url, { authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    return response.headers.get("mcp-session-id")!;
  };
  const use = async (sessionId: string, token: string) => {
    const response = await post(
      handle.url,
      {
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
        authorization: `Bearer ${token}`,
      },
      listTools,
    );
    await response.body?.cancel();
    return response.status;
  };

  const team = await open(TOKEN_TEAM);
  const first = await open(TOKEN_CI);
  const second = await open(TOKEN_CI);
  // Using the first makes the second the least recently used.
  expect(await use(first, TOKEN_CI)).toBe(200);
  const third = await open(TOKEN_CI);

  expect(await use(second, TOKEN_CI)).toBe(404);
  expect(await use(first, TOKEN_CI)).toBe(200);
  expect(await use(third, TOKEN_CI)).toBe(200);
  // Another client's sessions do not count against the cap.
  expect(await use(team, TOKEN_TEAM)).toBe(200);
});

test("a session ended with DELETE no longer counts against the cap", async () => {
  const handle = start({}, { maxSessionsPerClient: 2 });
  const headers = (sessionId: string) => ({
    "mcp-session-id": sessionId,
    "mcp-protocol-version": "2025-06-18",
    authorization: `Bearer ${TOKEN_CI}`,
  });
  const open = async () => {
    const response = await post(handle.url, { authorization: `Bearer ${TOKEN_CI}` });
    await response.body?.cancel();
    return response.headers.get("mcp-session-id")!;
  };
  const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

  const kept = await open();
  const ended = await open();
  const closed = await fetch(handle.url, { method: "DELETE", headers: headers(ended) });
  expect(closed.status).toBe(200);
  // Had the ended session stayed counted, as the most recently used, the kept one would go.
  await open();
  const response = await post(handle.url, headers(kept), listTools);
  await response.body?.cancel();
  expect(response.status).toBe(200);
});

test("stop closes the open sessions and the listener", async () => {
  const handle = start();
  await connect(handle, TOKEN_CI);
  await handle.stop();
  await expect(fetch(handle.url, { method: "POST" })).rejects.toThrow();
});

test("a session used with another client's token gets 404", async () => {
  const handle = start();
  const { transport } = await connect(handle, TOKEN_CI);
  const sessionId = transport.sessionId!;
  expect(sessionId).toBeTruthy();
  const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
  const headers = { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" };

  const foreign = await post(
    handle.url,
    { ...headers, authorization: `Bearer ${TOKEN_TEAM}` },
    listTools,
  );
  expect(foreign.status).toBe(404);
  const unknown = await post(
    handle.url,
    { ...headers, "mcp-session-id": "acme-unknown", authorization: `Bearer ${TOKEN_TEAM}` },
    listTools,
  );
  expect(await foreign.text()).toBe(await unknown.text());

  const own = await post(
    handle.url,
    { ...headers, authorization: `Bearer ${TOKEN_CI}` },
    listTools,
  );
  expect(own.status).toBe(200);

  await transport.terminateSession();
  const ended = await post(
    handle.url,
    { ...headers, authorization: `Bearer ${TOKEN_CI}` },
    listTools,
  );
  expect(ended.status).toBe(404);
});

test("a non-loopback bind warns about plaintext; a loopback one does not", () => {
  // Tests bind loopback only, so the warning is checked for the address alone.
  expect(startupWarnings("0.0.0.0")).toEqual([PLAINTEXT_WARNING]);
  expect(startupWarnings("192.0.2.10")).toEqual([PLAINTEXT_WARNING]);
  expect(startupWarnings("127.0.0.1")).toEqual([]);
  expect(startupWarnings("::1")).toEqual([]);
  expect(PLAINTEXT_WARNING).toContain("plain HTTP");
  expect(PLAINTEXT_WARNING).toContain("reverse proxy");
});

test("mate-mcp serve with transport http serves the loaded clients and their scopes", async () => {
  const config = await writeConfig(path.join(root, "acme-mcp.yaml"), {
    version: 1,
    server: { transport: "http", port: 0 },
    access: {
      clients: [{ name: "ci-bot", tokenEnv: "ACME_MCP_CI", companions: ["acme-companion"] }],
    },
    companions: [{ id: "acme-companion", path: path.join(root, "acme-companion") }],
  });
  let served: { sources: McpSources; options: McpHttpOptions } | undefined;
  await runMcpCommand(["serve", "--config", config], {
    env: { ACME_MCP_CI: TOKEN_CI },
    serve: () => Promise.reject(new Error("stdio must not be served")),
    serveHttp: async (sources, options) => {
      served = { sources, options };
    },
  });
  expect(process.exitCode ?? 0).toBe(0);
  expect(served?.options.server).toEqual({
    transport: "http",
    host: "127.0.0.1",
    port: 0,
    allowedHosts: [],
    allowedOrigins: [],
  });
  expect(served?.options.clients).toEqual([
    {
      name: "ci-bot",
      token: TOKEN_CI,
      scope: { companions: ["acme-companion"], repositories: [] },
    },
  ]);
  expect(served?.sources.companions.map((companion) => companion.id)).toEqual(["acme-companion"]);
});
