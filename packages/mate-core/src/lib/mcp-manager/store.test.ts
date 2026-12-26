import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";
import { parse, parseDocument } from "yaml";

import { MCP_FILE_VERSION } from "../orchestrator/config-store";
import { legacyMcpDocument } from "./source";
import { McpManagerConflictError, readMcpManager, writeMcpManager } from "./store";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const initial = [
  "# acme companion",
  "allowedAgents: [claude]",
  "capabilities:",
  "  - name: openspec # always on",
  "plugins:",
  '  - { package: "@acme/base", version: "1.0.0" }',
  "engines:",
  "  mate: '>=0.21.0'",
  "mcpManager:",
  "  servers:",
  "    # acme docs server",
  "    acme-docs: { command: acme-docs-mcp, env: [ACME_TOKEN] }",
  '    acme-db: { command: acme-db-mcp, args: ["--database", "acme-primary", "--schema", "acme-reporting", "--read-only"] }',
  "  enabled: { servers: [acme-docs, acme-db] }",
  "audiences:",
  "  analyst:",
  '    plugins: [{ package: "@acme/analyst", version: "1.0.0" }]',
  "    mcpManager:",
  "      disable: { servers: [acme-db] }",
  "",
].join("\n");

const frameworkWithAudience = [
  "# acme companion",
  "allowedAgents: [claude]",
  "capabilities:",
  "  - name: openspec # always on",
  "engines:",
  "  mate: '>=0.21.0'",
  "audiences:",
  "  analyst:",
  '    plugins: [{ package: "@acme/analyst", version: "1.0.0" }]',
  "",
].join("\n");

const mcpFile = [
  "servers:",
  "  # acme docs server",
  "  acme-docs: { command: acme-docs-mcp, env: [ACME_TOKEN] }",
  '  acme-db: { command: acme-db-mcp, args: ["--database", "acme-primary", "--schema", "acme-reporting", "--read-only"] }',
  "enabled: { servers: [acme-docs, acme-db] }",
  "audiences:",
  "  analyst:",
  "    disable: { servers: [acme-db] }",
  "",
].join("\n");

async function companion(
  text = initial,
  mcp: string | null = null,
): Promise<{ root: string; file: string; mcpPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-mcp-store-"));
  tempRoots.push(root);
  const file = path.join(root, ".mate", "config", "framework.yaml");
  const mcpPath = path.join(root, ".mate", "config", "mcp.yaml");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
  if (mcp !== null) await fs.writeFile(mcpPath, mcp, "utf8");
  return { root, file, mcpPath };
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

const expectedSnapshot = {
  catalogEnabled: { servers: ["acme-docs", "acme-db"] },
  audiences: { analyst: { disable: { servers: ["acme-db"] } } },
  effective: { base: ["acme-db", "acme-docs"], audiences: { analyst: ["acme-docs"] } },
};

describe("readMcpManager", () => {
  test("an empty mcp.yaml gives another token than none", async () => {
    const { root, mcpPath } = await companion(frameworkWithAudience);
    const absent = await readMcpManager(root);
    await fs.writeFile(mcpPath, "", "utf8");
    expect((await readMcpManager(root)).token).not.toBe(absent.token);
  });

  test("reads the catalog and audience selections from mcp.yaml", async () => {
    const { root } = await companion(frameworkWithAudience, mcpFile);
    const snapshot = await readMcpManager(root);
    expect(snapshot.catalog?.enabled).toEqual(expectedSnapshot.catalogEnabled);
    expect(snapshot.audiences).toEqual(expectedSnapshot.audiences);
    expect(snapshot.effective).toEqual(expectedSnapshot.effective);
  });

  test("reads a framework.yaml that still declares mcpManager", async () => {
    const { root } = await companion();
    const snapshot = await readMcpManager(root);
    expect(snapshot.catalog?.enabled).toEqual(expectedSnapshot.catalogEnabled);
    expect(snapshot.audiences).toEqual(expectedSnapshot.audiences);
    expect(snapshot.effective).toEqual(expectedSnapshot.effective);
  });

  test("refuses a companion declaring different servers in both files", async () => {
    const { root } = await companion(initial, mcpFile.replace("acme-docs-mcp", "acme-other-mcp"));
    await expect(readMcpManager(root)).rejects.toThrow(/both mcp\.yaml and framework\.yaml/);
  });

  test("reads the legacy section staged unchanged in mcp.yaml beside framework.yaml", async () => {
    const staged = legacyMcpDocument(parseDocument(initial)).toString({ lineWidth: 0 });
    const { root } = await companion(initial, staged);
    expect((await readMcpManager(root)).effective).toEqual(expectedSnapshot.effective);
  });

  test("reads a move interrupted after mcp.yaml was written, and the next write finishes it", async () => {
    const { root, file } = await companion(initial, mcpFile);
    const snapshot = await readMcpManager(root);
    expect(snapshot.effective).toEqual(expectedSnapshot.effective);

    await writeMcpManager(root, {}, snapshot.token);
    expect(parse(await fs.readFile(file, "utf8")).mcpManager).toBeUndefined();
    expect((await readMcpManager(root)).effective).toEqual(expectedSnapshot.effective);
  });
});

describe("writeMcpManager", () => {
  test("clearing a selection mcp.yaml does not hold leaves mcp.yaml unchanged", async () => {
    const servers = "servers:\n  acme-docs: { command: acme-docs-mcp }\n";
    const { root, mcpPath } = await companion(frameworkWithAudience, servers);
    const { token } = await readMcpManager(root);

    await writeMcpManager(root, { audiences: { analyst: null } }, token);

    expect(await fs.readFile(mcpPath, "utf8")).toBe(servers);
  });

  test("adds a server to mcp.yaml, keeping comments and every framework.yaml key", async () => {
    const { root, file, mcpPath } = await companion(frameworkWithAudience, mcpFile);
    const { token, catalog } = await readMcpManager(root);
    const before = parse(frameworkWithAudience);

    await writeMcpManager(
      root,
      {
        catalog: {
          ...catalog,
          servers: { ...catalog?.servers, "acme-api": { url: "https://mcp.acme.example" } },
        },
      },
      token,
    );

    const text = await fs.readFile(mcpPath, "utf8");
    expect(text).toContain("# acme docs server");
    expect(text).toMatch(/^ {2}acme-docs: \{ command: acme-docs-mcp, env: \[ ?ACME_TOKEN ?\] \}$/m);
    expect(text).toMatch(/^ {2}acme-db: \{ command: acme-db-mcp, args: \[.*\] \}$/m);
    const after = parse(text);
    expect(after.servers["acme-api"]).toEqual({ url: "https://mcp.acme.example" });
    expect(after.audiences).toEqual({ analyst: { disable: { servers: ["acme-db"] } } });

    const framework = await fs.readFile(file, "utf8");
    expect(framework).toContain("# acme companion");
    expect(framework).toContain("# always on");
    const saved = parse(framework);
    for (const key of ["allowedAgents", "capabilities", "audiences"]) {
      expect(saved[key]).toEqual(before[key]);
    }
    expect(saved.mcpManager).toBeUndefined();
  });

  test("the first write moves a legacy section into mcp.yaml", async () => {
    const { root, file, mcpPath } = await companion();
    const before = parse(initial);

    const snapshot = await writeMcpManager(root, {}, (await readMcpManager(root)).token);

    const movedText = await fs.readFile(mcpPath, "utf8");
    expect(movedText).toContain("# acme docs server");
    expect(movedText).toMatch(
      /^ {2}acme-docs: \{ command: acme-docs-mcp, env: \[ ?ACME_TOKEN ?\] \}$/m,
    );
    expect(movedText).toMatch(/^enabled: \{ servers: \[ ?acme-docs, acme-db ?\] \}$/m);
    const moved = parse(movedText);
    expect(moved.servers).toEqual(before.mcpManager.servers);
    expect(moved.enabled).toEqual(before.mcpManager.enabled);
    expect(moved.audiences).toEqual({ analyst: before.audiences.analyst.mcpManager });

    const framework = await fs.readFile(file, "utf8");
    expect(framework).toContain("# acme companion");
    const saved = parse(framework);
    expect(saved.mcpManager).toBeUndefined();
    expect(saved.audiences.analyst).toEqual({ plugins: before.audiences.analyst.plugins });
    for (const key of ["allowedAgents", "capabilities", "plugins"]) {
      expect(saved[key]).toEqual(before[key]);
    }
    expect(snapshot.effective).toEqual(expectedSnapshot.effective);
    expect((await readMcpManager(root)).effective).toEqual(expectedSnapshot.effective);
  });

  test("a write beside a comment-only mcp.yaml moves the whole legacy section under its comment", async () => {
    const { root, file, mcpPath } = await companion(initial, "# acme servers\n");

    await writeMcpManager(
      root,
      { audiences: { analyst: null } },
      (await readMcpManager(root)).token,
    );

    const text = await fs.readFile(mcpPath, "utf8");
    expect(text).toContain("# acme servers");
    expect(text).toContain("# acme docs server");
    const { servers, enabled } = parse(initial).mcpManager;
    expect(parse(text)).toEqual({ servers, enabled });
    expect(parse(await fs.readFile(file, "utf8")).mcpManager).toBeUndefined();
  });

  test.each([
    {
      shape: "an aliased audience",
      yaml: [
        "mcpManager: { servers: { acme-docs: { command: acme-docs-mcp } } }",
        "audiences:",
        "  analyst: &shared { plugins: [], mcpManager: { enable: { servers: [acme-docs] } } }",
        "  reviewer: *shared",
      ],
    },
    {
      shape: "an aliased catalog",
      yaml: [
        "x-catalog: &catalog { servers: { acme-docs: { command: acme-docs-mcp } } }",
        "mcpManager: *catalog",
      ],
    },
    {
      shape: "an aliased audiences mapping",
      yaml: [
        "x-audiences: &audiences { analyst: { mcpManager: { enable: { servers: [acme-docs] } } } }",
        "mcpManager: { servers: { acme-docs: { command: acme-docs-mcp } } }",
        "audiences: *audiences",
      ],
    },
    {
      shape: "an anchor inside the section used elsewhere",
      yaml: [
        "mcpManager: { servers: { acme-docs: { command: acme-docs-mcp, env: &env [ACME_TOKEN] } } }",
        "x-env: *env",
      ],
    },
  ])("the first write keeps every server and selection of $shape", async ({ yaml }) => {
    const text = [...yaml, ""].join("\n");
    const { root, file } = await companion(text);
    const before = await readMcpManager(root);

    await writeMcpManager(root, {}, before.token);

    const { token: _before, ...expected } = before;
    const { token: _after, ...moved } = await readMcpManager(root);
    expect(moved).toEqual(expected);
    const { engines, mcpManager: _section, ...saved } = parse(await fs.readFile(file, "utf8"));
    expect(engines.mate).toBe(`>=${MCP_FILE_VERSION}`);
    const { mcpManager: _legacy, audiences: _audiences, ...rest } = parse(text);
    expect(saved).toMatchObject(rest);
  });

  test("a write that changes nothing in framework.yaml leaves its formatting alone", async () => {
    const framework = [
      `engines: {mate: '>=${MCP_FILE_VERSION}'}`,
      "allowedAgents: [claude]",
      "audiences:",
      "    analyst: {}",
      "",
    ].join("\n");
    const { root, file } = await companion(framework, mcpFile);

    const saved = await writeMcpManager(
      root,
      { audiences: { analyst: null } },
      (await readMcpManager(root)).token,
    );

    expect(await fs.readFile(file, "utf8")).toBe(framework);
    expect((await readMcpManager(root)).token).toBe(saved.token);
  });

  test("raises engines.mate to the version introducing mcp.yaml", async () => {
    const { root, file } = await companion(initial.slice(0, initial.indexOf("audiences:")));
    await writeMcpManager(root, {}, (await readMcpManager(root)).token);
    expect(parse(await fs.readFile(file, "utf8")).engines.mate).toBe(`>=${MCP_FILE_VERSION}`);
  });

  test("the first server of a companion without MCP is written in block style", async () => {
    const { root, mcpPath } = await companion(frameworkWithAudience);
    await writeMcpManager(
      root,
      {
        catalog: {
          servers: { "acme-docs": { command: "acme-docs-mcp", env: ["ACME_TOKEN"] } },
          enabled: { servers: ["acme-docs"] },
        },
      },
      (await readMcpManager(root)).token,
    );
    const text = await fs.readFile(mcpPath, "utf8");
    expect(text).toMatch(/^servers:\n {2}acme-docs:\n/);
    expect(parse(text).enabled).toEqual({ servers: ["acme-docs"] });
  });

  test("a comment-only mcp.yaml takes a write and keeps its comment", async () => {
    const { root, mcpPath } = await companion(frameworkWithAudience, "# acme servers\n");
    await writeMcpManager(
      root,
      { catalog: { servers: { "acme-docs": { command: "acme-docs-mcp" } } } },
      (await readMcpManager(root)).token,
    );
    const text = await fs.readFile(mcpPath, "utf8");
    expect(text).toContain("# acme servers");
    expect(parse(text).servers).toEqual({ "acme-docs": { command: "acme-docs-mcp" } });
  });

  test("removing the catalog and every selection removes mcp.yaml", async () => {
    const { root, mcpPath } = await companion(frameworkWithAudience, mcpFile);
    const snapshot = await writeMcpManager(
      root,
      { catalog: null, audiences: { analyst: null } },
      (await readMcpManager(root)).token,
    );
    expect(await exists(mcpPath)).toBe(false);
    expect(snapshot.catalog).toBeNull();
  });

  test("removing every server keeps a comment of mcp.yaml", async () => {
    const { root, mcpPath } = await companion(frameworkWithAudience, "# acme servers\n");
    const added = await writeMcpManager(
      root,
      { catalog: { servers: { "acme-docs": { command: "acme-docs-mcp" } } } },
      (await readMcpManager(root)).token,
    );
    await writeMcpManager(root, { catalog: null }, added.token);
    const text = await fs.readFile(mcpPath, "utf8");
    expect(text).toContain("# acme servers");
    expect((await readMcpManager(root)).catalog).toBeNull();
  });

  test("a stale token conflicts and leaves both files unchanged", async () => {
    const { root, file, mcpPath } = await companion(frameworkWithAudience, mcpFile);
    const { token } = await readMcpManager(root);
    const edited = `${mcpFile}# edited elsewhere\n`;
    await fs.writeFile(mcpPath, edited, "utf8");

    await expect(writeMcpManager(root, { catalog: null }, token)).rejects.toBeInstanceOf(
      McpManagerConflictError,
    );
    expect(await fs.readFile(mcpPath, "utf8")).toBe(edited);
    expect(await fs.readFile(file, "utf8")).toBe(frameworkWithAudience);
  });

  test("a concurrent audience change in framework.yaml conflicts", async () => {
    const { root, file, mcpPath } = await companion(frameworkWithAudience, mcpFile);
    const { token } = await readMcpManager(root);
    const edited = frameworkWithAudience.slice(0, frameworkWithAudience.indexOf("audiences:"));
    await fs.writeFile(file, edited, "utf8");

    await expect(writeMcpManager(root, {}, token)).rejects.toBeInstanceOf(McpManagerConflictError);
    expect(await fs.readFile(file, "utf8")).toBe(edited);
    expect(await fs.readFile(mcpPath, "utf8")).toBe(mcpFile);
  });

  test("an env value is refused with the loader's error and leaves both files unchanged", async () => {
    const { root, file, mcpPath } = await companion();
    const { token } = await readMcpManager(root);
    const write = writeMcpManager(
      root,
      { catalog: { servers: { "acme-x": { command: "x", env: { ACME: "s3cr3t" } as never } } } },
      token,
    );

    await expect(write).rejects.toThrow("mcp.yaml: servers.acme-x: env lists variable names only");
    expect(await fs.readFile(file, "utf8")).toBe(initial);
    expect(await exists(mcpPath)).toBe(false);
  });

  test("a selection for base is refused", async () => {
    const { root } = await companion(frameworkWithAudience, mcpFile);
    const write = writeMcpManager(
      root,
      { audiences: { base: {} } },
      (await readMcpManager(root)).token,
    );
    await expect(write).rejects.toThrow(/"base" is the base set/);
  });
});
