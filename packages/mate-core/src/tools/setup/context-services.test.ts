import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import type { FrameworkConfig } from "../../lib/orchestrator/types";
import { applySetupCompatibilities } from "../setup";
import { removeManagedBlocksForPlugin, upsertManagedBlock } from "./context-services";
import type { CapabilityPlugin, McpServerDescriptor, Plugin } from "./plugin";
import { createClaudePlugin } from "./providers/claude";
import { createOpenCodePlugin } from "./providers/opencode";

const claudePlugin = createClaudePlugin();
const opencodePlugin = createOpenCodePlugin();
const conciseReportingPolicy =
  "When reporting information to me, be extremely concise and sacrifice grammar for the sake of concision.";
const commentBoundary =
  "Apply this same preference to comments and JSDoc, not implementation code; retain necessary contract details.";
const rootGuidance = [
  conciseReportingPolicy,
  commentBoundary,
  "Code comments: none by default.",
  "Refactor a surprise or workaround in our own code, or encode the constraint in a type, runtime check, test, or lint rule, instead of commenting it.",
  "Never write narration, banners, commented-out code, workaround justifications, or spec, proposal, design, or change references;",
  "Keep only: legal or license headers;",
  "non-obvious behavior forced by an external dependency, platform, vendor, or protocol;",
  "formatter directives, and lint suppressions whose rule is faulty, pedantic, or style-only;",
  "doc comments (JSDoc in JS/TS) that define a public API contract and state only what the name and signature hide;",
  "compliance or data-handling statements the project requires;",
  "issue or RFC links for a constraint code cannot express.",
  "Preserve generated files and language-appropriate syntax.",
  "Do not rewrite unchanged comments or unrelated code for this preference.",
  "Never add a `Co-Authored-By: <model>` trailer",
  "Never commit, push, or open a pull request in the working repo",
  "Never connect to a database (local or remote)",
];

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function mcpCapability(descriptor: McpServerDescriptor): CapabilityPlugin {
  return {
    id: "acme-mcp",
    kind: "capability",
    label: "Acme MCP",
    description: "",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-mcp"),
    async apply(ctx) {
      await ctx.mcp?.register(descriptor);
    },
    async teardown() {},
  };
}

function configWith(capabilities: string[], agents: string[] = ["claude", "opencode"]) {
  return {
    allowedAgents: agents,
    capabilities: capabilities.map((name) => ({ name })),
  };
}

async function readJson(filePath: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

function instructionsCapability(content: string, providers?: string[]): CapabilityPlugin {
  return {
    id: "acme-rules",
    kind: "capability",
    label: "Acme Rules",
    description: "",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-rules"),
    async apply(ctx) {
      await ctx.instructions?.append(content, providers ? { providers } : undefined);
    },
    async teardown() {},
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("ctx.templates.render", () => {
  function templatesCapability(
    templatePath: string,
    destination: string,
    data?: Record<string, string>,
  ): CapabilityPlugin {
    return {
      id: "acme-scaffold",
      kind: "capability",
      label: "Acme Scaffold",
      description: "",
      defaultSelected: false,
      isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-scaffold"),
      async apply(ctx) {
        await ctx.templates?.render(templatePath, destination, data);
      },
      async teardown() {},
    };
  }

  test("renders a core template into the companion", async () => {
    const root = await makeTempDir("mate-tpl-core-");
    const capability = templatesCapability("root/TEMPLATE_AGENTS.md", "scaffold/AGENTS.md");

    await applySetupCompatibilities(root, configWith(["acme-scaffold"], ["claude"]), "setup", [
      claudePlugin,
      capability,
    ]);

    const rendered = await fs.readFile(path.join(root, "scaffold", "AGENTS.md"), "utf8");
    expect(rendered.trim().length).toBeGreaterThan(0);
  });

  test("provider setup renders parallel root guidance without dropping policy", async () => {
    const root = await makeTempDir("mate-tpl-root-guidance-");

    await applySetupCompatibilities(root, configWith([], ["claude", "opencode"]), "sync", [
      claudePlugin,
      opencodePlugin,
    ]);

    const [agents, claude] = await Promise.all([
      fs.readFile(path.join(root, "AGENTS.md"), "utf8"),
      fs.readFile(path.join(root, "CLAUDE.md"), "utf8"),
    ]);
    expect(claude).toContain("@AGENTS.md");
    for (const rule of rootGuidance) expect(claude).not.toContain(rule);

    for (const rule of rootGuidance) expect(agents).toContain(rule);
    for (const guidance of [agents, claude]) {
      expect(guidance).not.toContain("JSDoc format only");
      expect(guidance).not.toContain("sparse and concise");
      expect(guidance).not.toContain("never `//`");
      expect(guidance).not.toContain("check comments");
      expect(guidance).not.toContain("Before reporting JS/TS implementation complete");
      expect(guidance).not.toContain("smallest correct implementation");
      expect(guidance).not.toContain("Claude Code receives");
    }
  });

  test("repeated provider setup does not duplicate the imported guidance", async () => {
    const root = await makeTempDir("mate-tpl-root-guidance-twice-");
    const config = configWith([], ["claude", "opencode"]);

    await applySetupCompatibilities(root, config, "sync", [claudePlugin, opencodePlugin]);
    const first = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    const firstAgents = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    await applySetupCompatibilities(root, config, "sync", [claudePlugin, opencodePlugin]);
    const second = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");

    expect(second).toBe(first);
    expect(second.match(/@AGENTS\.md/g)).toHaveLength(1);
    const agents = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agents).toBe(firstAgents);
    for (const rule of rootGuidance) expect(countOccurrences(agents, rule)).toBe(1);
    expect(agents).not.toContain("check comments");
  });

  test("distribution packaging preserves the shared comment guidance", async () => {
    const { createMate } = await import("../../create-mate");
    const { resetActiveDistribution } = await import("../../distribution");
    const root = await makeTempDir("acme-guidance-");
    createMate({
      config: { runtime: "bun", version: "1.0.0", update: { packageName: "@acme/cli" } },
      plugins: [claudePlugin, opencodePlugin],
    });
    try {
      await applySetupCompatibilities(root, configWith([]), "sync", [claudePlugin, opencodePlugin]);
      const agents = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
      const claude = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
      expect(claude).toContain("@AGENTS.md");
      for (const rule of rootGuidance) {
        expect(countOccurrences(agents, rule)).toBe(1);
        expect(claude).not.toContain(rule);
      }
      for (const guidance of [agents, claude]) {
        expect(guidance).not.toContain("check comments");
        expect(guidance).not.toContain("JSDoc format only");
      }
    } finally {
      resetActiveDistribution();
    }
  });

  test("schemas and skills do not duplicate root policy or require comment verification", async () => {
    const root = path.join(import.meta.dir, "../../templates");
    const files = await fs.readdir(root, { recursive: true });
    for (const file of files.filter((file) =>
      /(?:schema\.yaml|SKILL\.md|openspec-conventions\.yaml)$/.test(file),
    )) {
      const content = await fs.readFile(path.join(root, file), "utf8");
      expect(content).not.toContain("check comments");
      expect(content).not.toContain("JSDoc format only");
      for (const rule of rootGuidance) expect(content).not.toContain(rule);
    }
  });

  test("distribution asset root overrides the core template and data is substituted", async () => {
    const { createMate } = await import("../../create-mate");
    const { resetActiveDistribution } = await import("../../distribution");

    const root = await makeTempDir("mate-tpl-override-");
    const overrideRoot = await makeTempDir("mate-tpl-assets-");
    await fs.mkdir(path.join(overrideRoot, "templates", "root"), { recursive: true });
    await fs.writeFile(
      path.join(overrideRoot, "templates", "root", "TEMPLATE_AGENTS.md"),
      "Hello {{name}} from the distribution override.\n",
      "utf8",
    );

    const capability = templatesCapability("root/TEMPLATE_AGENTS.md", "scaffold/AGENTS.md", {
      name: "Acme",
    });

    createMate({
      config: {
        runtime: "bun",
        version: "1.0.0",
        assetRoots: [overrideRoot],
      },
      plugins: [claudePlugin, capability],
    });
    try {
      await applySetupCompatibilities(root, configWith(["acme-scaffold"], ["claude"]), "setup", [
        claudePlugin,
        capability,
      ]);
    } finally {
      resetActiveDistribution();
    }

    const rendered = await fs.readFile(path.join(root, "scaffold", "AGENTS.md"), "utf8");
    expect(rendered).toBe("Hello Acme from the distribution override.\n");
  });
});

describe("ctx.instructions.append", () => {
  const content = "Always use the acme-kb MCP server before answering.";

  test("instruction block lands in each active provider surface", async () => {
    const root = await makeTempDir("mate-instr-append-");
    const capability = instructionsCapability(content);

    await applySetupCompatibilities(
      root,
      { ...configWith(["acme-rules"]), capabilities: [{ name: "acme-rules" }] },
      "setup",
      [claudePlugin, opencodePlugin, capability],
    );

    const claudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain(content);
    const agentsMd = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain(content);
  });

  test("provider targeting writes only to the requested active provider", async () => {
    const root = await makeTempDir("mate-instr-targeted-");
    const capability = instructionsCapability(content, ["opencode"]);

    await applySetupCompatibilities(root, configWith(["acme-rules"]), "sync", [
      claudePlugin,
      opencodePlugin,
      capability,
    ]);
    await applySetupCompatibilities(root, configWith(["acme-rules"]), "sync", [
      claudePlugin,
      opencodePlugin,
      capability,
    ]);

    const claudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(claudeMd).not.toContain(content);
    const agentsMd = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(countOccurrences(agentsMd, content)).toBe(1);
  });

  test("inactive provider targets do not create or track instruction blocks", async () => {
    const root = await makeTempDir("mate-instr-inactive-target-");
    const capability = instructionsCapability(content, ["opencode"]);

    await applySetupCompatibilities(root, configWith(["acme-rules"], ["claude"]), "sync", [
      claudePlugin,
      opencodePlugin,
      capability,
    ]);

    const agentsMd = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).not.toContain(content);
    const claudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(claudeMd).not.toContain(content);
    await expect(
      fs.access(path.join(root, ".mate", "state", "context-services.json")),
    ).rejects.toThrow();
  });

  test("re-running apply is idempotent — block appears exactly once", async () => {
    const root = await makeTempDir("mate-instr-idempotent-");
    const capability = instructionsCapability(content);
    const plugins = [claudePlugin, opencodePlugin, capability];
    const config = configWith(["acme-rules"]);

    await applySetupCompatibilities(root, config, "setup", plugins);
    await applySetupCompatibilities(root, config, "sync", plugins);

    const claudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(countOccurrences(claudeMd, content)).toBe(1);
    const agentsMd = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(countOccurrences(agentsMd, content)).toBe(1);
  });

  test("teardown removes exactly the contributed content", async () => {
    const root = await makeTempDir("mate-instr-teardown-");
    const capability = instructionsCapability(content);
    const plugins = [claudePlugin, opencodePlugin, capability];

    await applySetupCompatibilities(root, configWith(["acme-rules"]), "setup", plugins);
    await applySetupCompatibilities(root, configWith([]), "setup", plugins);

    const claudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(claudeMd).not.toContain(content);
    expect(claudeMd.trim().length).toBeGreaterThan(0);
    const agentsMd = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agentsMd).not.toContain(content);
  });
});

describe("unhosted context services", () => {
  test("warns and continues when no active provider hosts the service", async () => {
    const root = await makeTempDir("mate-unhosted-");
    const bareProvider: Plugin = {
      id: "bare",
      kind: "provider",
      label: "Bare",
      description: "",
      defaultSelected: false,
      isEnabled: (config) => (config.allowedAgents ?? []).includes("bare"),
      async apply() {},
      async teardown() {},
    };
    const capability = mcpCapability({ name: "acme-kb", command: "acme-kb-mcp" });

    const outcome = await applySetupCompatibilities(
      root,
      {
        ...configWith(["acme-mcp"]),
        allowedAgents: ["bare"],
      },
      "setup",
      [bareProvider, capability],
    );

    expect(outcome.warnings.some((w) => w.includes("no active provider hosts"))).toBe(true);
    expect(
      outcome.executedActions.some((a) => a.pluginId === "acme-mcp" && a.action === "apply"),
    ).toBe(true);
  });
});

describe("ctx.mcp.register", () => {
  test("registers the server in every active provider's native config", async () => {
    const root = await makeTempDir("mate-mcp-register-");
    const capability = mcpCapability({
      name: "acme-kb",
      command: "acme-kb-mcp",
      args: ["--serve"],
      env: { ACME_TOKEN: "x" },
    });

    await applySetupCompatibilities(root, configWith(["acme-mcp"]), "setup", [
      claudePlugin,
      opencodePlugin,
      capability,
    ]);

    const claudeMcp = await readJson(path.join(root, ".mcp.json"));
    expect(claudeMcp.mcpServers["acme-kb"]).toEqual({
      command: "acme-kb-mcp",
      args: ["--serve"],
      env: { ACME_TOKEN: "x" },
    });

    const opencodeConfig = await readJson(path.join(root, ".opencode", "opencode.json"));
    expect(opencodeConfig.mcp.servers["acme-kb"]).toEqual({
      type: "local",
      command: ["acme-kb-mcp", "--serve"],
      environment: { ACME_TOKEN: "x" },
      disabled: false,
    });
  });

  test("teardown removes exactly the registered entries, unrelated entries remain", async () => {
    const root = await makeTempDir("mate-mcp-teardown-");
    const capability = mcpCapability({ name: "acme-kb", command: "acme-kb-mcp" });
    const plugins = [claudePlugin, opencodePlugin, capability];

    await applySetupCompatibilities(root, configWith(["acme-mcp"]), "setup", plugins);

    const claudeMcpPath = path.join(root, ".mcp.json");
    const claudeMcp = await readJson(claudeMcpPath);
    claudeMcp.mcpServers["user-server"] = { command: "user-mcp" };
    await fs.writeFile(claudeMcpPath, JSON.stringify(claudeMcp, null, 2) + "\n", "utf8");

    await applySetupCompatibilities(root, configWith([]), "setup", plugins);

    const afterClaude = await readJson(claudeMcpPath);
    expect(afterClaude.mcpServers["acme-kb"]).toBeUndefined();
    expect(afterClaude.mcpServers["user-server"]).toEqual({ command: "user-mcp" });

    const afterOpencode = await readJson(path.join(root, ".opencode", "opencode.json"));
    expect(afterOpencode.mcp?.["acme-kb"]).toBeUndefined();
  });
});

describe("the context-services manifest", () => {
  test("a setup pass clears the context7 record and keeps the others", async () => {
    const root = await makeTempDir("mate-manifest-context7-");
    const manifestPath = path.join(root, ".mate", "state", "context-services.json");
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        plugins: {
          context7: { mcpServers: ["context7"] },
          "acme-other": { mcpServers: ["acme-other"], instructionBlocks: ["acme-block"] },
        },
      }),
      "utf8",
    );

    await applySetupCompatibilities(root, configWith(["acme-mcp"]), "setup", [
      claudePlugin,
      opencodePlugin,
      mcpCapability({ name: "acme-kb", command: "acme-kb-mcp" }),
    ]);

    const manifest = await readJson(manifestPath);
    expect(manifest.plugins.context7).toBeUndefined();
    expect(manifest.plugins["acme-other"]).toEqual({
      mcpServers: ["acme-other"],
      instructionBlocks: ["acme-block"],
    });
    expect(manifest.plugins["acme-mcp"]).toEqual({ mcpServers: ["acme-kb"] });
  });

  test("an audience naming context7 does not withdraw a user's context7 server by its record", async () => {
    const root = await makeTempDir("mate-manifest-context7-audience-");
    const manifestPath = path.join(root, ".mate", "state", "context-services.json");
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ plugins: { context7: { mcpServers: ["context7"] } } }),
      "utf8",
    );
    const own = { command: "bunx", args: ["@upstash/context7-mcp"] };
    await fs.writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { context7: own } }),
      "utf8",
    );

    await applySetupCompatibilities(
      root,
      { ...configWith([]), audiences: { ba: { capabilities: [{ name: "context7" }] } } },
      "sync",
      [claudePlugin, opencodePlugin],
    );

    expect((await readJson(path.join(root, ".mcp.json"))).mcpServers.context7).toEqual(own);
    await expect(fs.access(manifestPath)).rejects.toThrow();
  });
});

describe("managed block writes", () => {
  async function fileWithReader(content: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acme-managed-block-"));
    tempRoots.push(dir);
    const file = path.join(dir, "CLAUDE.md");
    await fs.writeFile(file, content, "utf8");
    return { dir, file, reader: await fs.open(file, "r") };
  }

  // Windows refuses to replace a file that another handle holds open.
  test.skipIf(process.platform === "win32")(
    "an upsert leaves a reader that already holds the file a whole copy of it",
    async () => {
      const { file, reader } = await fileWithReader("@AGENTS.md\n");

      await upsertManagedBlock(file, "mate", "acme:abc123", "## Acme\n\nA rule.");

      expect(await reader.readFile("utf8")).toBe("@AGENTS.md\n");
      expect(await fs.readFile(file, "utf8")).toContain("A rule.");
      await reader.close();
    },
  );

  // Windows refuses to replace a file that another handle holds open.
  test.skipIf(process.platform === "win32")(
    "a sweep leaves a reader that already holds the file a whole copy of it",
    async () => {
      const original =
        "@AGENTS.md\n\n<!-- mate:managed:acme:abc123 start -->\nA rule.\n<!-- mate:managed:acme:abc123 end -->\n\n## Notes\n";
      const { file, reader } = await fileWithReader(original);

      await removeManagedBlocksForPlugin(file, "mate", "acme");

      expect(await reader.readFile("utf8")).toBe(original);
      expect(await fs.readFile(file, "utf8")).not.toContain("A rule.");
      await reader.close();
    },
  );

  test.if(process.platform === "win32")(
    "on Windows an upsert lands while a reader holds the file open",
    async () => {
      const { file, reader } = await fileWithReader("@AGENTS.md\n");

      await upsertManagedBlock(file, "mate", "acme:abc123", "## Acme\n\nA rule.");

      expect(await fs.readFile(file, "utf8")).toContain("A rule.");
      await reader.close();
    },
  );

  test("a symlinked file keeps its link", async () => {
    const { dir, file, reader } = await fileWithReader("@AGENTS.md\n");
    await reader.close();
    const link = path.join(dir, "LINKED.md");
    await fs.symlink(file, link);

    await upsertManagedBlock(link, "mate", "acme:abc123", "A rule.");

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(file, "utf8")).toContain("A rule.");
  });

  test("a sweep that empties a symlinked file keeps the link and empties its target", async () => {
    const { dir, file, reader } = await fileWithReader(
      "<!-- mate:managed:acme:abc123 start -->\nA rule.\n<!-- mate:managed:acme:abc123 end -->\n",
    );
    await reader.close();
    const link = path.join(dir, "LINKED.md");
    await fs.symlink(file, link);

    await removeManagedBlocksForPlugin(link, "mate", "acme");

    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("");
  });

  test("a sweep that empties a plain file deletes it", async () => {
    const { file, reader } = await fileWithReader(
      "<!-- mate:managed:acme:abc123 start -->\nA rule.\n<!-- mate:managed:acme:abc123 end -->\n",
    );
    await reader.close();

    await removeManagedBlocksForPlugin(file, "mate", "acme");

    expect(await fs.stat(file).catch(() => null)).toBeNull();
  });

  test("a sweep of the last block leaves no trailing blank line", async () => {
    const { file, reader } = await fileWithReader("# Acme\n");
    await reader.close();
    await upsertManagedBlock(file, "mate", "acme:abc123", "A rule.");

    await removeManagedBlocksForPlugin(file, "mate", "acme");

    expect(await fs.readFile(file, "utf8")).toBe("# Acme\n");
  });
});

describe("withdrawing what audience plugins wrote", () => {
  function registering(id: string, servers: string[], guidance?: string): CapabilityPlugin {
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled: () => true,
      async apply(ctx) {
        for (const name of servers) await ctx.mcp?.register({ name, command: `${name}-mcp` });
        if (guidance) await ctx.instructions?.append(guidance);
      },
      async teardown() {},
    };
  }

  function declaring(
    id: string,
    servers: string[],
    options: { guidance?: string; agent?: string } = {},
  ): CapabilityPlugin {
    const contributions = {
      mcpServers: servers.map((name) => ({ name, command: `${name}-mcp` })),
      ...(options.guidance ? { guidanceSections: [{ content: options.guidance }] } : {}),
      ...(options.agent
        ? { agentDefinitions: [{ name: options.agent, content: `# ${options.agent}\n` }] }
        : {}),
    };
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled: () => true,
      async apply() {},
      async teardown() {},
      getRuntimeContributions: async () => ({ claude: contributions, opencode: contributions }),
    };
  }

  async function leakedCompanion(servers: string[]): Promise<string> {
    const root = await makeTempDir("mate-audience-sweep-");
    await applySetupCompatibilities(root, configWith([]), "sync", [
      claudePlugin,
      opencodePlugin,
      registering("acme-reader", servers, "Acme reader guidance."),
    ]);
    return root;
  }

  function audienceConfig(audienceCapability: string): FrameworkConfig {
    return {
      ...configWith([]),
      audiences: { ba: { capabilities: [{ name: audienceCapability }] } },
    };
  }

  async function companionText(root: string): Promise<string> {
    const files = [".mcp.json", ".opencode/opencode.json", "AGENTS.md", "CLAUDE.md"];
    const contents = await Promise.all(
      files.map((file) => fs.readFile(path.join(root, file), "utf8").catch(() => "")),
    );
    return contents.join("\n");
  }

  const recordPath = (root: string) => path.join(root, ".mate", "state", "context-services.json");

  test("removes the recorded servers and guidance, deletes the record and warns once", async () => {
    const root = await leakedCompanion(["acme-reader-docs"]);
    expect(countOccurrences(await companionText(root), '"acme-reader-docs"')).toBe(2);
    expect(countOccurrences(await companionText(root), "Acme reader guidance.")).toBe(2);

    const outcome = await applySetupCompatibilities(root, audienceConfig("acme-reader"), "sync", [
      claudePlugin,
      opencodePlugin,
    ]);

    const text = await companionText(root);
    expect(text).not.toContain("acme-reader");
    expect(text).not.toContain("Acme reader guidance.");
    expect(await fs.readFile(recordPath(root), "utf8").catch(() => "")).not.toContain(
      "acme-reader",
    );
    const sweep = outcome.warnings.filter((warning) => warning.includes("acme-reader"));
    expect(sweep).toHaveLength(1);
    expect(sweep[0]).toContain("acme-reader-docs");
    expect(sweep[0]).toMatch(/acme-reader:[0-9a-f]{12}/);
    expect(sweep[0]).toContain("Commit");
  });

  test("removes a recorded server from the file of a runtime no longer active", async () => {
    const root = await leakedCompanion(["acme-reader-docs"]);

    await applySetupCompatibilities(
      root,
      { ...audienceConfig("acme-reader"), allowedAgents: ["claude"] },
      "sync",
      [claudePlugin, opencodePlugin],
    );

    expect(await companionText(root)).not.toContain("acme-reader-docs");
  });

  test("keeps the record of a plugin no audience declares", async () => {
    const root = await leakedCompanion(["acme-reader-docs"]);

    const outcome = await applySetupCompatibilities(root, audienceConfig("acme-other"), "sync", [
      claudePlugin,
      opencodePlugin,
    ]);

    expect(countOccurrences(await companionText(root), '"acme-reader-docs"')).toBe(2);
    expect(await fs.readFile(recordPath(root), "utf8")).toContain("acme-reader");
    expect(outcome.warnings.join("\n")).not.toContain("acme-reader");
  });

  test("keeps a recorded name a base plugin registers in the same pass", async () => {
    const root = await leakedCompanion(["acme-docs"]);

    await applySetupCompatibilities(root, audienceConfig("acme-reader"), "sync", [
      claudePlugin,
      opencodePlugin,
      registering("acme-base", ["acme-docs"]),
    ]);

    const claude = await readJson(path.join(root, ".mcp.json"));
    expect(Object.keys(claude.mcpServers)).toEqual(["acme-docs"]);
    const record = await readJson(recordPath(root));
    expect(Object.keys(record.plugins)).toEqual(["acme-base"]);
  });

  test("names no recorded server that a base plugin declares and the sync writes back", async () => {
    const root = await leakedCompanion(["acme-docs"]);

    const outcome = await applySetupCompatibilities(root, audienceConfig("acme-reader"), "sync", [
      claudePlugin,
      opencodePlugin,
      declaring("acme-base", ["acme-docs"]),
    ]);

    expect(Object.keys((await readJson(path.join(root, ".mcp.json"))).mcpServers)).toEqual([
      "acme-docs",
    ]);
    const sweep = outcome.warnings.filter((warning) => warning.includes("acme-reader"));
    expect(sweep).toHaveLength(1);
    expect(sweep[0]).not.toContain("acme-docs");
  });

  test("names a recorded server the sync writes back for one runtime only", async () => {
    const root = await leakedCompanion(["acme-docs"]);
    const claudeOnly = declaring("acme-base", ["acme-docs"]);
    const declared = await claudeOnly.getRuntimeContributions!({} as never);
    claudeOnly.getRuntimeContributions = async () => ({ claude: declared.claude });

    const outcome = await applySetupCompatibilities(root, audienceConfig("acme-reader"), "sync", [
      claudePlugin,
      opencodePlugin,
      claudeOnly,
    ]);

    expect(await fs.readFile(path.join(root, ".opencode", "opencode.json"), "utf8")).not.toContain(
      "acme-docs",
    );
    const sweep = outcome.warnings.filter((warning) => warning.includes("acme-reader"));
    expect(sweep[0]).toContain("acme-docs");
  });

  test("removes declared guidance without a record or an active audience, and keeps agents", async () => {
    const root = await makeTempDir("mate-audience-sweep-");
    await applySetupCompatibilities(root, configWith([]), "sync", [
      claudePlugin,
      opencodePlugin,
      declaring("acme-reader", [], {
        guidance: "Acme reader guidance.",
        agent: "acme-reader-agent",
      }),
    ]);
    expect(countOccurrences(await companionText(root), "Acme reader guidance.")).toBe(2);

    const outcome = await applySetupCompatibilities(root, audienceConfig("acme-reader"), "sync", [
      claudePlugin,
      opencodePlugin,
    ]);

    expect(await companionText(root)).not.toContain("Acme reader guidance.");
    const sweep = outcome.warnings.filter((warning) => warning.includes("acme-reader"));
    expect(sweep).toHaveLength(1);
    expect(sweep[0]).toMatch(/acme-reader:[0-9a-f]{12}/);
    await expect(
      fs.access(path.join(root, ".claude", "agents", "acme-reader-agent.md")),
    ).resolves.toBeNull();
  });

  test("removes the servers the active audience's plugin declares, then stays silent", async () => {
    const root = await makeTempDir("mate-audience-sweep-");
    await applySetupCompatibilities(root, configWith([]), "sync", [
      claudePlugin,
      opencodePlugin,
      declaring("acme-reader", ["acme-reader-docs"]),
    ]);
    expect(countOccurrences(await companionText(root), '"acme-reader-docs"')).toBe(2);
    const sync = () =>
      applySetupCompatibilities(
        root,
        audienceConfig("acme-reader"),
        "sync",
        [claudePlugin, opencodePlugin],
        undefined,
        undefined,
        { audiencePlugins: [declaring("acme-reader", ["acme-reader-docs"])] },
      );

    const first = await sync();
    expect(await companionText(root)).not.toContain("acme-reader-docs");
    expect(first.warnings.filter((warning) => warning.includes("acme-reader-docs"))).toHaveLength(
      1,
    );

    const second = await sync();
    expect(second.warnings.join("\n")).not.toContain("acme-reader");
  });

  test("keeps a declared name a base plugin declares or registers", async () => {
    const root = await makeTempDir("mate-audience-sweep-");
    const audiencePlugin = declaring("acme-reader", ["acme-docs", "acme-live"]);
    await applySetupCompatibilities(root, configWith([]), "sync", [
      claudePlugin,
      opencodePlugin,
      audiencePlugin,
    ]);

    await applySetupCompatibilities(
      root,
      audienceConfig("acme-reader"),
      "sync",
      [
        claudePlugin,
        opencodePlugin,
        declaring("acme-base", ["acme-docs"]),
        registering("acme-base-live", ["acme-live"]),
      ],
      undefined,
      undefined,
      { audiencePlugins: [audiencePlugin] },
    );

    const claude = await readJson(path.join(root, ".mcp.json"));
    expect(Object.keys(claude.mcpServers).sort()).toEqual(["acme-docs", "acme-live"]);
  });
});
