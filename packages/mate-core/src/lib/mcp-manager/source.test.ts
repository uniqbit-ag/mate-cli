import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";
import { parseDocument } from "yaml";

import {
  commitMcpWrite,
  foldMcpFile,
  legacyMcpDocument,
  legacyMcpManagerLocation,
  MCP_FILE_VERSION,
  renderMcpFile,
  splitMcpFile,
  stripLegacyMcpManager,
} from "./source";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const file = {
  servers: { "acme-docs": { command: "acme-docs-mcp" } },
  enabled: { servers: ["acme-docs"] },
  audiences: { analyst: { disable: { servers: ["acme-docs"] } } },
};

describe("foldMcpFile and splitMcpFile", () => {
  test("round-trip a catalog and its audience selections", () => {
    const framework: object = {
      allowedAgents: [],
      audiences: { analyst: { plugins: [] }, qa: {} },
    };
    const folded = foldMcpFile(framework, file);

    expect(folded).toEqual({
      allowedAgents: [],
      mcpManager: { servers: file.servers, enabled: file.enabled },
      audiences: {
        analyst: { plugins: [], mcpManager: file.audiences.analyst },
        qa: {},
      },
    });
    expect(splitMcpFile(folded)).toEqual({ framework, file });
  });

  test("an empty mcp.yaml folds into no catalog", () => {
    const framework = { allowedAgents: [] };
    expect(foldMcpFile(framework, {})).toEqual(framework);
  });

  test("a view without MCP servers splits into no file", () => {
    const framework = { allowedAgents: [], audiences: { qa: {} } };
    expect(splitMcpFile(framework)).toEqual({ framework, file: null });
  });

  test("a framework.yaml section equal to mcp.yaml folds as mcp.yaml alone", () => {
    const framework: object = {
      allowedAgents: [],
      audiences: { analyst: { plugins: [] }, qa: {} },
    };
    const folded = foldMcpFile(framework, file);
    expect(foldMcpFile(folded, file)).toEqual(folded);
    expect(() => foldMcpFile(folded, { ...file, enabled: { servers: [] } })).toThrow(
      /both mcp\.yaml and framework\.yaml/,
    );
  });
});

describe("renderMcpFile", () => {
  test("keeps comments and flow style of entries it leaves alone", () => {
    const existing = [
      "# acme catalog",
      "servers:",
      "  # docs",
      "  acme-docs: { command: acme-docs-mcp }",
      "enabled: { servers: [acme-docs] }",
      "",
    ].join("\n");

    const text = renderMcpFile(existing, {
      servers: { ...file.servers, "acme-api": { url: "https://mcp.acme.example" } },
      enabled: file.enabled,
    });

    expect(text).toContain("# acme catalog");
    expect(text).toContain("# docs");
    expect(text).toContain("  acme-docs: { command: acme-docs-mcp }");
    expect(text).toContain("acme-api");
  });

  test("writes a new file from nothing", () => {
    expect(parseDocument(renderMcpFile(null, file)).toJS()).toEqual(file);
  });
});

describe("stripLegacyMcpManager", () => {
  test("removes mcpManager at the root and under every audience, keeping the rest", () => {
    const document = parseDocument(
      [
        "# acme",
        "mcpManager: { servers: {} }",
        "audiences:",
        "  base: { mcpManager: {} }",
        "  analyst:",
        "    plugins: []",
        "    mcpManager: { disable: {} }",
        "",
      ].join("\n"),
    );

    stripLegacyMcpManager(document);

    expect(document.toString()).toContain("# acme");
    expect(document.toJS()).toEqual({ audiences: { analyst: { plugins: [] } } });
  });

  test("removes an audiences mapping it leaves empty", () => {
    const document = parseDocument("audiences:\n  base:\n    mcpManager: { servers: {} }\n");
    stripLegacyMcpManager(document);
    expect(document.toJS()).toEqual({});
  });
});

describe("legacyMcpDocument", () => {
  test("carries the comments above mcpManager keys to mcp.yaml, not to the next key", () => {
    const framework = parseDocument(
      [
        "allowedAgents: [claude]",
        "# MCP servers for the acme team",
        "mcpManager:",
        "  servers: { acme-docs: { command: acme-docs-mcp } }",
        "engines:",
        "  mate: '>=1.0.0'",
        "audiences:",
        "  analyst:",
        "    plugins: []",
        "    # analyst selection",
        "    mcpManager: { disable: { servers: [acme-docs] } }",
        "",
      ].join("\n"),
    );

    const moved = legacyMcpDocument(framework).toString();
    stripLegacyMcpManager(framework);
    const stripped = framework.toString();

    expect(moved).toStartWith("# MCP servers for the acme team\n");
    expect(moved).toMatch(/# analyst selection\n {2}analyst:/);
    expect(stripped).not.toContain("acme team");
    expect(stripped).not.toContain("analyst selection");
  });
});

describe("legacyMcpDocument with aliases", () => {
  test("resolves an alias to an anchor that stays in framework.yaml", () => {
    const framework = parseDocument(
      [
        "x-env: &acmeEnv [ACME_TOKEN]",
        "mcpManager:",
        "  servers:",
        "    acme-docs: { command: acme-docs-mcp, env: *acmeEnv }",
        "",
      ].join("\n"),
    );
    const moved = legacyMcpDocument(framework).toString();
    expect(parseDocument(moved).toJS()).toEqual({
      servers: { "acme-docs": { command: "acme-docs-mcp", env: ["ACME_TOKEN"] } },
    });
  });
});

describe("commitMcpWrite", () => {
  async function paths(): Promise<{ mcpPath: string; frameworkPath: string }> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-mcp-commit-"));
    tempRoots.push(root);
    return {
      mcpPath: path.join(root, "mcp.yaml"),
      frameworkPath: path.join(root, "framework.yaml"),
    };
  }

  test("a legacy section lands unchanged in mcp.yaml before framework.yaml loses it", async () => {
    const { mcpPath, frameworkPath } = await paths();
    await fs.writeFile(frameworkPath, "legacy", "utf8");
    let mcpWhileFrameworkWrites = null as string | null;

    await commitMcpWrite({
      mcpPath,
      currentMcp: null,
      nextMcp: "edited",
      legacyMcp: "unchanged",
      writeFramework: async () => {
        mcpWhileFrameworkWrites = await fs.readFile(mcpPath, "utf8");
        await fs.writeFile(frameworkPath, "stripped", "utf8");
      },
      restoreFramework: () => fs.writeFile(frameworkPath, "legacy", "utf8"),
    });

    expect(mcpWhileFrameworkWrites).toBe("unchanged");
    expect(await fs.readFile(mcpPath, "utf8")).toBe("edited");
    expect(await fs.readFile(frameworkPath, "utf8")).toBe("stripped");
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "a failed restore of framework.yaml still restores mcp.yaml and keeps the first error",
    async () => {
      const { mcpPath, frameworkPath } = await paths();
      const dir = path.dirname(mcpPath);
      await fs.writeFile(frameworkPath, "legacy", "utf8");

      const write = commitMcpWrite({
        mcpPath,
        currentMcp: null,
        nextMcp: "edited",
        legacyMcp: "unchanged",
        writeFramework: async () => {
          await fs.writeFile(frameworkPath, "stripped", "utf8");
          await fs.chmod(dir, 0o555);
        },
        restoreFramework: async () => {
          await fs.chmod(dir, 0o755);
          throw new Error("restore failed");
        },
      });

      await expect(write).rejects.toMatchObject({ code: "EACCES" });
      expect(
        await fs.access(mcpPath).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    },
  );

  test("selections of a dropped audience leave mcp.yaml before framework.yaml is written", async () => {
    const { mcpPath, frameworkPath } = await paths();
    const current = "servers: {}\naudiences:\n  acme: { enable: {} }\n";
    await fs.writeFile(mcpPath, current, "utf8");
    let mcpWhileFrameworkWrites = null as string | null;

    await commitMcpWrite({
      mcpPath,
      currentMcp: current,
      nextMcp: "servers: {}\n",
      legacyMcp: null,
      nextAudiences: [],
      writeFramework: async () => {
        mcpWhileFrameworkWrites = await fs.readFile(mcpPath, "utf8");
        await fs.writeFile(frameworkPath, "without acme", "utf8");
      },
      restoreFramework: () => fs.rm(frameworkPath, { force: true }),
    });

    expect(mcpWhileFrameworkWrites).toBe("servers: {}\n");
    expect(await fs.readFile(mcpPath, "utf8")).toBe("servers: {}\n");
  });

  test("a legacy move that drops an audience strips framework.yaml before pruning mcp.yaml", async () => {
    const { mcpPath, frameworkPath } = await paths();
    const legacy = "servers: {}\naudiences:\n  acme: { enable: {} }\n";
    await fs.writeFile(frameworkPath, "legacy", "utf8");
    const steps: string[] = [];
    const read = (target: string) => fs.readFile(target, "utf8").catch(() => "-");

    await commitMcpWrite({
      mcpPath,
      currentMcp: null,
      nextMcp: "servers: {}\n",
      legacyMcp: legacy,
      nextAudiences: [],
      writeUnmovedFramework: async () => {
        steps.push(`unmoved with ${await read(mcpPath)}`);
        await fs.writeFile(frameworkPath, "unmoved", "utf8");
      },
      writeFramework: async () => {
        steps.push(`framework with ${await read(mcpPath)}`);
        await fs.writeFile(frameworkPath, "next", "utf8");
      },
      restoreFramework: () => fs.writeFile(frameworkPath, "legacy", "utf8"),
    });

    expect(steps).toEqual([`unmoved with ${legacy}`, "framework with servers: {}\n"]);
    expect(await fs.readFile(frameworkPath, "utf8")).toBe("next");
  });

  test("a legacy section moves first even beside a comment-only mcp.yaml", async () => {
    const { mcpPath, frameworkPath } = await paths();
    await fs.writeFile(mcpPath, "# acme\n", "utf8");
    let mcpWhileFrameworkWrites = null as string | null;

    await commitMcpWrite({
      mcpPath,
      currentMcp: "# acme\n",
      nextMcp: "edited",
      legacyMcp: "unchanged",
      writeFramework: async () => {
        mcpWhileFrameworkWrites = await fs.readFile(mcpPath, "utf8");
        await fs.writeFile(frameworkPath, "stripped", "utf8");
      },
      restoreFramework: () => fs.writeFile(frameworkPath, "legacy", "utf8"),
    });

    expect(mcpWhileFrameworkWrites).toBe("unchanged");
  });

  test("a failed framework.yaml write restores both files", async () => {
    const { mcpPath, frameworkPath } = await paths();
    await fs.writeFile(frameworkPath, "legacy", "utf8");

    const write = commitMcpWrite({
      mcpPath,
      currentMcp: null,
      nextMcp: "edited",
      legacyMcp: "unchanged",
      writeFramework: () => Promise.reject(new Error("disk full")),
      restoreFramework: () => fs.writeFile(frameworkPath, "legacy", "utf8"),
    });

    await expect(write).rejects.toThrow("disk full");
    expect(await fs.readFile(frameworkPath, "utf8")).toBe("legacy");
    expect(
      await fs.access(mcpPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});

describe("legacyMcpManagerLocation", () => {
  async function companion(framework: string, mcp: string | null): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-mcp-source-"));
    tempRoots.push(root);
    const frameworkPath = path.join(root, "framework.yaml");
    await fs.writeFile(frameworkPath, framework, "utf8");
    if (mcp !== null) await fs.writeFile(path.join(root, "mcp.yaml"), mcp, "utf8");
    return frameworkPath;
  }

  test("is legacy for mcpManager in framework.yaml without mcp.yaml", async () => {
    expect(await legacyMcpManagerLocation(await companion("mcpManager: {}\n", null))).toBe(
      "legacy",
    );
    expect(
      await legacyMcpManagerLocation(
        await companion("audiences:\n  analyst: { mcpManager: {} }\n", null),
      ),
    ).toBe("legacy");
  });

  test("is both when mcp.yaml declares a key beside the section", async () => {
    expect(
      await legacyMcpManagerLocation(await companion("mcpManager: {}\n", "servers: {}\n")),
    ).toBe("both");
  });

  test("is legacy beside an empty or comment-only mcp.yaml", async () => {
    expect(await legacyMcpManagerLocation(await companion("mcpManager: {}\n", "# acme\n"))).toBe(
      "legacy",
    );
    expect(await legacyMcpManagerLocation(await companion("mcpManager: {}\n", ""))).toBe("legacy");
  });

  test("is unpinned for an mcp.yaml whose engines.mate admits an older Mate", async () => {
    expect(
      await legacyMcpManagerLocation(await companion("allowedAgents: []\n", "servers: {}\n")),
    ).toBe("unpinned");
    expect(
      await legacyMcpManagerLocation(
        await companion(`engines: { mate: ">=${MCP_FILE_VERSION}" }\n`, "servers: {}\n"),
      ),
    ).toBeNull();
    expect(
      await legacyMcpManagerLocation(await companion("allowedAgents: []\n", "# empty\n")),
    ).toBeNull();
  });

  test("is null when mcp.yaml is malformed", async () => {
    const frameworkPath = await companion("mcpManager: {}\n", "servers: {\n");
    expect(await legacyMcpManagerLocation(frameworkPath)).toBeNull();
  });

  test("is null when nothing is declared or mcp.yaml is unreadable", async () => {
    expect(await legacyMcpManagerLocation(await companion("allowedAgents: []\n", null))).toBeNull();
    const frameworkPath = await companion("mcpManager: {}\n", null);
    await fs.mkdir(path.join(path.dirname(frameworkPath), "mcp.yaml"));
    expect(await legacyMcpManagerLocation(frameworkPath)).toBeNull();
  });
});
