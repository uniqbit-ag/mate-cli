import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createTempDir } from "../../../test/fixtures";
import {
  commitFiles,
  linkRepos,
  makeCheckout,
  makeCompanion,
  privateKeyFixture,
  writeFiles,
} from "../test/mcp-fixtures";
import { createRedactor, REDACTED } from "./redact";
import { createMcpServer, redactingTransport } from "./server";
import { resolveMcpSources, type McpSources } from "./sources";

let root: string;
let client: Client;
let sources: McpSources;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-server-");
  const companion = await makeCompanion(path.join(root, "acme-companion"));
  await writeFiles(companion, {
    "CONTEXT-MAP.md": "# Context Map\n",
    "openspec/specs/acme-login/spec.md": "# Acme Login\n\nThe Acme Login spec.\n",
    "openspec/changes/acme-signup/proposal.md": "# Acme Signup\n",
    "openspec/changes/archive/2026-01-01-acme-old/proposal.md": "# Acme Login old\n",
  });
  const app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await commitFiles(app, {
    "src/many.ts": Array.from({ length: 350 }, (_, index) => `acmeNeedle(${index});`).join("\n"),
  });
  await linkRepos(companion, [{ id: "acme-app", path: app }]);
  const resolved = await resolveMcpSources({
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: [{ id: "acme-companion", path: companion }],
    working: [{ repository: "acme/app" }],
  });
  if (!resolved.ok) throw new Error(resolved.error);
  sources = resolved;

  const server = createMcpServer(sources, () => {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "acme-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  await fs.rm(root, { recursive: true, force: true });
});

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const [first] = result.content as Array<{ type: string; text: string }>;
  return first!.text;
}

test("initialize returns instructions that name resolve_context before search_code", () => {
  const instructions = client.getInstructions() ?? "";
  expect(instructions.indexOf("list_sources")).toBeGreaterThanOrEqual(0);
  expect(instructions.indexOf("resolve_context")).toBeGreaterThan(
    instructions.indexOf("list_sources"),
  );
  expect(instructions.indexOf("search_code")).toBeGreaterThan(
    instructions.indexOf("resolve_context"),
  );
});

test("initialize returns instructions that name find_symbol before read_file", () => {
  const instructions = client.getInstructions() ?? "";
  expect(instructions.indexOf("graph_status")).toBeGreaterThan(
    instructions.indexOf("resolve_context"),
  );
  expect(instructions.indexOf("find_symbol")).toBeGreaterThanOrEqual(0);
  expect(instructions.indexOf("read_file")).toBeGreaterThan(instructions.indexOf("find_symbol"));
  expect(instructions.indexOf("search_code")).toBeGreaterThan(instructions.indexOf("find_symbol"));
});

test("every listed tool is read-only", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name).toSorted()).toEqual([
    "callees",
    "callers",
    "file_dependencies",
    "find_symbol",
    "graph_status",
    "implementations",
    "list_changes",
    "list_files",
    "list_sources",
    "list_specs",
    "module_overview",
    "read_change",
    "read_context_map",
    "read_file",
    "read_spec",
    "resolve_context",
    "search_code",
    "search_companion",
  ]);
  for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
});

test("read_spec returns the spec file", async () => {
  const result = await client.callTool({
    name: "read_spec",
    arguments: { companion: "acme-companion", capability: "acme-login" },
  });
  expect(result.isError).toBeFalsy();
  expect(textOf(result)).toBe("# Acme Login\n\nThe Acme Login spec.\n");
});

test("list_changes leaves the archive out", async () => {
  const result = await client.callTool({
    name: "list_changes",
    arguments: { companion: "acme-companion" },
  });
  expect(JSON.parse(textOf(result))).toEqual({ changes: ["acme-signup"] });
});

test("read_change refuses the archive under any spelling the file system folds onto it", async () => {
  for (const change of ["archive", "Archive", "ARCHIVE"]) {
    const result = await client.callTool({
      name: "read_change",
      arguments: { companion: "acme-companion", change },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`unknown change "${change}"`);
  }
});

test("read_change and read_spec refuse a symlinked folder leading into the archive or elsewhere", async () => {
  const companion = sources.companions[0]!.root;
  await writeFiles(companion, { "acme-internal/notes.md": "# Acme internal\n" });
  await fs.symlink("archive/2026-01-01-acme-old", path.join(companion, "openspec/changes/old"));
  await fs.symlink("../../acme-internal", path.join(companion, "openspec/changes/notes"));
  await fs.symlink("../../acme-internal", path.join(companion, "openspec/specs/notes"));
  await fs.writeFile(path.join(companion, "acme-internal/spec.md"), "# Acme internal spec\n");

  for (const [name, args] of [
    ["read_change", { change: "old" }],
    ["read_change", { change: "notes" }],
    ["read_spec", { capability: "notes" }],
  ] as const) {
    const result = await client.callTool({
      name,
      arguments: { companion: "acme-companion", ...args },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("Acme");
  }
});

test("read_spec and read_change refuse a symlinked file leading into the archive", async () => {
  const companion = sources.companions[0]!.root;
  await fs.mkdir(path.join(companion, "openspec/specs/acme-old"));
  await fs.symlink(
    "../../changes/archive/2026-01-01-acme-old/proposal.md",
    path.join(companion, "openspec/specs/acme-old/spec.md"),
  );
  await fs.symlink(
    "../archive/2026-01-01-acme-old/proposal.md",
    path.join(companion, "openspec/changes/acme-signup/design.md"),
  );

  const spec = await client.callTool({
    name: "read_spec",
    arguments: { companion: "acme-companion", capability: "acme-old" },
  });
  expect(spec.isError).toBe(true);
  expect(textOf(spec)).not.toContain("Acme Login old");

  const change = await client.callTool({
    name: "read_change",
    arguments: { companion: "acme-companion", change: "acme-signup" },
  });
  expect(textOf(change)).toContain("# Acme Signup");
  expect(textOf(change)).not.toContain("Acme Login old");
});

test("read_context_map and search_companion refuse a symlinked context map", async () => {
  const companion = sources.companions[0]!.root;
  await fs.mkdir(path.join(companion, "repos/acme_web"), { recursive: true });
  await fs.symlink(
    "../../openspec/changes/archive/2026-01-01-acme-old/proposal.md",
    path.join(companion, "repos/acme_web/CONTEXT-MAP.md"),
  );

  const read = await client.callTool({
    name: "read_context_map",
    arguments: { companion: "acme-companion", repository: "acme/web" },
  });
  expect(read.isError).toBe(true);
  expect(textOf(read)).not.toContain("Acme Login old");
  const searched = await client.callTool({
    name: "search_companion",
    arguments: { companion: "acme-companion", query: "Acme Login old" },
  });
  expect(JSON.parse(textOf(searched))).toEqual({ matches: [], cut: false });
});

test("list_changes and search_companion leave out the archive in any case", async () => {
  const changes = path.join(sources.companions[0]!.root, "openspec/changes");
  await fs.rename(path.join(changes, "archive"), path.join(changes, "Archive"));

  const listed = await client.callTool({
    name: "list_changes",
    arguments: { companion: "acme-companion" },
  });
  expect(JSON.parse(textOf(listed))).toEqual({ changes: ["acme-signup"] });
  const searched = await client.callTool({
    name: "search_companion",
    arguments: { companion: "acme-companion", query: "Acme Login old" },
  });
  expect(JSON.parse(textOf(searched))).toEqual({ matches: [], cut: false });
});

test("search_companion finds literal Markdown matches outside the archive", async () => {
  const result = await client.callTool({
    name: "search_companion",
    arguments: { companion: "acme-companion", query: "Acme Login" },
  });
  expect(JSON.parse(textOf(result))).toEqual({
    matches: [
      { path: "openspec/specs/acme-login/spec.md", line: 1, text: "# Acme Login" },
      { path: "openspec/specs/acme-login/spec.md", line: 3, text: "The Acme Login spec." },
    ],
    cut: false,
  });
});

test("an unknown companion is a tool error that names it", async () => {
  const result = await client.callTool({
    name: "read_context_map",
    arguments: { companion: "nope" },
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain('"nope"');
});

test("read_file refuses a range over 500 lines, naming the limit", async () => {
  const result = await client.callTool({
    name: "read_file",
    arguments: { repository: "acme/app", path: "src/many.ts", line: 1, endLine: 900 },
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("500 lines");
});

test("search_code returns 200 matches and marks the result as cut", async () => {
  const result = await client.callTool({
    name: "search_code",
    arguments: { repository: "acme/app", query: "acmeNeedle" },
  });
  const body = JSON.parse(textOf(result));
  expect(body.matches).toHaveLength(200);
  expect(body.cut).toBe(true);
  expect(body.matches[0]).toEqual({ path: "src/many.ts", line: 1, text: "acmeNeedle(0);" });
});

test("a token in a tool result or a tool error is redacted on the wire", async () => {
  // Stand-ins for token values: text the tools are known to return.
  const redact = createRedactor(["Acme Login spec", "acme-fake-token"]);
  const server = createMcpServer(sources, () => {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const redactedClient = new Client({ name: "acme-client", version: "1.0.0" });
  await Promise.all([
    server.connect(redactingTransport(serverTransport, redact)),
    redactedClient.connect(clientTransport),
  ]);
  try {
    const spec = await redactedClient.callTool({
      name: "read_spec",
      arguments: { companion: "acme-companion", capability: "acme-login" },
    });
    expect(textOf(spec)).toBe(`# Acme Login\n\nThe ${REDACTED}.\n`);

    const refused = await redactedClient.callTool({
      name: "read_context_map",
      arguments: { companion: "acme-fake-token" },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(`"${REDACTED}"`);
    expect(textOf(refused)).not.toContain("acme-fake-token");
  } finally {
    await redactedClient.close();
  }
});

test("read_change stops at 2 MiB and names the files it left out", async () => {
  const companion = sources.companions[0]!.root;
  const big = `${"acme ".repeat(180_000)}\n`;
  await writeFiles(companion, {
    "openspec/changes/acme-big/a.md": big,
    "openspec/changes/acme-big/b.md": big,
    "openspec/changes/acme-big/c.md": big,
  });
  const text = textOf(
    await client.callTool({
      name: "read_change",
      arguments: { companion: "acme-companion", change: "acme-big" },
    }),
  );
  expect(text).toContain("## openspec/changes/acme-big/b.md");
  expect(text).toContain("## Left out");
  expect(text).toContain("- openspec/changes/acme-big/c.md");
  expect(text).not.toContain("## openspec/changes/acme-big/c.md");
  expect(Buffer.byteLength(text)).toBeLessThan(2 * 1024 * 1024 + 1024);
});

test("read_change returns the other files of a change when one is refused", async () => {
  const companion = sources.companions[0]!.root;
  await writeFiles(companion, {
    "openspec/changes/acme-signup/design.md": `# Design\n\n${privateKeyFixture()}\n`,
    "openspec/changes/acme-signup/tasks.md": "# Tasks\n",
  });
  const result = await client.callTool({
    name: "read_change",
    arguments: { companion: "acme-companion", change: "acme-signup" },
  });
  const text = textOf(result);
  expect(result.isError).toBeFalsy();
  expect(text).toContain("# Acme Signup");
  expect(text).toContain("# Tasks");
  expect(text).toContain("## Refused");
  expect(text).toContain("openspec/changes/acme-signup/design.md");
  expect(text).not.toContain("MII");
});
