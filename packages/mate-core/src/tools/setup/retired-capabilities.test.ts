import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runCapCommand } from "../../cli/commands/cap";
import { collectDoctorReport } from "../../cli/commands/doctor";
import { ConfigStore } from "../../lib/orchestrator/config-store";
import { applySetupCompatibilities, executeSetup, renderWorkingRuntimeDocuments } from "../setup";
import {
  detectGlobalTokensaveIntegrations,
  formatGlobalTokensaveWarning,
  isLegacyContext7ClaudeMcpEntry,
  isLegacyContext7OpenCodeMcpEntry,
} from "./retired-capabilities";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("upgrade cleanup for retired TokenSave and Graphify capabilities", () => {
  test("strips legacy TokenSave and Graphify companion artifacts on sync while keeping user entries", async () => {
    const companionPath = await makeTempDir("mate-retired-companion-");
    await fs.mkdir(path.join(companionPath, ".claude", "skills", "graphify"), { recursive: true });
    await fs.writeFile(
      path.join(companionPath, ".claude", "skills", "graphify", "SKILL.md"),
      "# Graphify\n",
      "utf8",
    );
    await fs.mkdir(path.join(companionPath, ".opencode", "skills", "graphify"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(companionPath, ".opencode", "skills", "graphify", "SKILL.md"),
      "# Graphify\n",
      "utf8",
    );
    await fs.mkdir(path.join(companionPath, ".opencode", "plugins"), { recursive: true });
    await fs.writeFile(
      path.join(companionPath, ".opencode", "plugins", "graphify.js"),
      "export default {};\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, ".mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            tokensave: { command: "tokensave", args: ["serve"] },
            "user-mcp": { command: "user-mcp", args: [] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, ".claude", "settings.local.json"),
      JSON.stringify(
        {
          permissions: {
            allow: [
              "mcp__tokensave__*",
              "Skill(graphify)",
              "Bash(graphify:*)",
              "Bash(mate cap graphify:*)",
              "Bash(/opt/old/wrappers/bin/graphify:*)",
              "Bash(custom-tool:*)",
            ],
          },
          hooks: {
            PreToolUse: [
              {
                matcher: "Agent|Grep|Bash",
                hooks: [
                  {
                    type: "command",
                    command: "/usr/local/bin/tokensave",
                    args: ["hook-pre-tool-use"],
                  },
                ],
              },
              {
                matcher: "Read",
                hooks: [{ type: "command", command: "graphify hook-guard read" }],
              },
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "/usr/local/bin/user-hook" }],
              },
            ],
            Stop: [
              {
                hooks: [
                  { type: "command", command: "/usr/local/bin/tokensave", args: ["hook-stop"] },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, ".opencode", "opencode.json"),
      JSON.stringify(
        {
          plugins: [".opencode/plugins/graphify.js", "user-plugin"],
          mcp: {
            servers: {
              tokensave: { type: "local", command: ["tokensave", "serve"] },
              "user-mcp": { type: "local", command: ["user-mcp"] },
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, "CLAUDE.md"),
      "# Team Rules\n\n## graphify\n- use graphify-out\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, "AGENTS.md"),
      "# Shared Rules\n\n## graphify\n- use graphify-out\n",
      "utf8",
    );

    await applySetupCompatibilities(
      companionPath,
      {
        type: "companion",
        allowedAgents: ["claude", "opencode"],
        packageManagers: ["bun", "uv"],
        capabilities: [{ name: "tokensave" }, { name: "graphify" }],
      },
      "sync",
    );

    const mcp = JSON.parse(await fs.readFile(path.join(companionPath, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcp.mcpServers.tokensave).toBeUndefined();
    expect(mcp.mcpServers["user-mcp"]).toEqual({ command: "user-mcp", args: [] });

    const claudeSettings = JSON.parse(
      await fs.readFile(path.join(companionPath, ".claude", "settings.local.json"), "utf8"),
    ) as {
      permissions: { allow: string[] };
      hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
    };
    expect(claudeSettings.permissions.allow).toContain("Bash(custom-tool:*)");
    expect(claudeSettings.permissions.allow).not.toContain("mcp__tokensave__*");
    expect(claudeSettings.permissions.allow).not.toContain("Skill(graphify)");
    expect(claudeSettings.permissions.allow).not.toContain("Bash(graphify:*)");
    expect(claudeSettings.permissions.allow).not.toContain("Bash(mate cap graphify:*)");
    expect(claudeSettings.permissions.allow).not.toContain(
      "Bash(/opt/old/wrappers/bin/graphify:*)",
    );
    expect(claudeSettings.hooks?.Stop).toBeUndefined();
    expect(claudeSettings.hooks?.PreToolUse).toHaveLength(1);
    expect(claudeSettings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toBe(
      "/usr/local/bin/user-hook",
    );

    const opencode = JSON.parse(
      await fs.readFile(path.join(companionPath, ".opencode", "opencode.json"), "utf8"),
    ) as {
      plugins?: string[];
      mcp?: { servers?: Record<string, unknown> };
    };
    expect(opencode.plugins).toEqual(["user-plugin"]);
    expect(opencode.mcp?.servers?.tokensave).toBeUndefined();
    expect(opencode.mcp?.servers?.["user-mcp"]).toEqual({
      type: "local",
      command: ["user-mcp"],
    });

    await expect(
      fs.access(path.join(companionPath, ".claude", "skills", "graphify")),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(companionPath, ".opencode", "skills", "graphify")),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(companionPath, ".opencode", "plugins", "graphify.js")),
    ).rejects.toThrow();

    const claudeMd = await fs.readFile(path.join(companionPath, "CLAUDE.md"), "utf8");
    const agentsMd = await fs.readFile(path.join(companionPath, "AGENTS.md"), "utf8");
    expect(claudeMd).not.toContain("## graphify");
    expect(claudeMd).toContain("# Team Rules");
    expect(agentsMd).not.toContain("## graphify");
    expect(agentsMd).toContain("# Shared Rules");
  });

  test("retains .graphify gitignore rules only when .graphify user data exists in the companion", async () => {
    const withData = await makeTempDir("mate-graphify-data-");
    const withoutData = await makeTempDir("mate-no-graphify-data-");
    await fs.mkdir(path.join(withData, ".graphify", "acme"), { recursive: true });

    const config = {
      type: "companion" as const,
      allowedAgents: ["claude"],
      packageManagers: ["bun"],
      capabilities: [],
    };
    await applySetupCompatibilities(withData, config, "sync");
    await applySetupCompatibilities(withoutData, config, "sync");

    const ignoreWith = await fs.readFile(path.join(withData, ".gitignore"), "utf8");
    const ignoreWithout = await fs.readFile(path.join(withoutData, ".gitignore"), "utf8");
    expect(ignoreWith).toContain(".graphify/*/graphify-out/cache/");
    expect(ignoreWith).toContain(".obsidian/");
    expect(ignoreWithout).not.toContain(".graphify/");
    expect(ignoreWithout).toContain(".obsidian/");
  });

  test("executeSetup keeps the retired entries of an existing framework.yaml, so older mates do not tear them down", async () => {
    const companionPath = await makeTempDir("mate-setup-keep-retired-");
    const configPath = path.join(companionPath, ".mate", "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        "type: companion",
        "allowedAgents:",
        "  - claude",
        "packageManagers:",
        "  - bun",
        "  - uv",
        "capabilities:",
        "  - name: openspec",
        "  - name: tokensave",
        "  - name: graphify",
        "",
      ].join("\n"),
      "utf8",
    );

    const wizardSelectionWithoutRetired = {
      packageManagers: ["bun"],
      capabilities: [{ name: "openspec" }],
    };
    await executeSetup(wizardSelectionWithoutRetired, { cwd: companionPath });

    const saved = await new ConfigStore(configPath).load();
    expect(saved.packageManagers).toEqual(["bun", "uv"]);
    expect(saved.capabilities?.map((cap) => cap.name)).toEqual([
      "openspec",
      "tokensave",
      "graphify",
    ]);
  });

  test("executeSetup does not save retired entries a new companion selects", async () => {
    const companionPath = await makeTempDir("mate-setup-select-retired-");

    await executeSetup(
      {
        packageManagers: ["bun", "uv"],
        capabilities: [{ name: "tokensave" }, { name: "graphify" }],
      },
      { cwd: companionPath },
    );

    const saved = await new ConfigStore(
      path.join(companionPath, ".mate", "config", "framework.yaml"),
    ).load();
    expect(saved.packageManagers).toEqual(["bun"]);
    const names = saved.capabilities?.map((cap) => cap.name) ?? [];
    expect(names).not.toContain("tokensave");
    expect(names).not.toContain("graphify");
  });

  test("does not carry legacy Mate tokensave MCP entries into working documents", async () => {
    const companionPath = await makeTempDir("mate-carry-companion-");
    const repoPath = await makeTempDir("mate-carry-repo-");
    await fs.mkdir(path.join(companionPath, ".opencode"), { recursive: true });
    await fs.writeFile(
      path.join(companionPath, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          tokensave: { command: "tokensave", args: ["serve"] },
          custom: { command: "custom-mcp", args: [] },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, ".opencode", "opencode.json"),
      JSON.stringify({
        mcp: {
          servers: {
            tokensave: { type: "local", command: ["tokensave", "serve"] },
            custom: { type: "local", command: ["custom-mcp"] },
          },
        },
      }),
      "utf8",
    );

    const rendered = await renderWorkingRuntimeDocuments(
      companionPath,
      {
        type: "companion",
        allowedAgents: ["claude", "opencode"],
        packageManagers: ["bun"],
        capabilities: [{ name: "tokensave" }],
      },
      repoPath,
    );
    const serialized = JSON.stringify(rendered.documents);
    expect(serialized).not.toContain("tokensave");
    expect(serialized).toContain("custom-mcp");
  });

  test("does not carry the context7 servers Mate wrote into working documents", async () => {
    const companionPath = await makeTempDir("mate-carry-docs-companion-");
    const repoPath = await makeTempDir("mate-carry-docs-repo-");
    await fs.mkdir(path.join(companionPath, ".opencode"), { recursive: true });
    await fs.writeFile(
      path.join(companionPath, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          context7: { command: "npx", args: ["-y", "@upstash/context7-mcp@4.2.0"] },
          custom: { command: "custom-mcp", args: [] },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(companionPath, ".opencode", "opencode.json"),
      JSON.stringify({
        mcp: {
          servers: {
            context7: { type: "local", command: ["context7-mcp"] },
            custom: { type: "local", command: ["custom-mcp"] },
          },
        },
      }),
      "utf8",
    );

    const rendered = await renderWorkingRuntimeDocuments(
      companionPath,
      {
        type: "companion",
        allowedAgents: ["claude", "opencode"],
        packageManagers: ["bun"],
        capabilities: [{ name: "context7" }],
      },
      repoPath,
    );
    const serialized = JSON.stringify(rendered.documents);
    expect(serialized).not.toContain("context7");
    expect(serialized).toContain("custom-mcp");
  });

  test("detects global TokenSave integration without modifying global files and reports it in doctor", async () => {
    const homeDir = await makeTempDir("mate-global-tokensave-");
    const claudeRules = path.join(homeDir, ".claude", "rules", "tokensave.md");
    const claudeJson = path.join(homeDir, ".claude.json");
    const opencodeAgents = path.join(homeDir, ".config", "opencode", "AGENTS.md");
    await fs.mkdir(path.dirname(claudeRules), { recursive: true });
    await fs.mkdir(path.dirname(opencodeAgents), { recursive: true });
    await fs.writeFile(claudeRules, "# tokensave rules\n", "utf8");
    await fs.writeFile(
      claudeJson,
      JSON.stringify({ mcpServers: { tokensave: { command: "tokensave", args: ["serve"] } } }),
      "utf8",
    );
    await fs.writeFile(
      opencodeAgents,
      "<!-- tokensave rules begin (agent: opencode) -->\n",
      "utf8",
    );

    const env = { HOME: homeDir, XDG_CONFIG_HOME: path.join(homeDir, ".config") };
    const detected = await detectGlobalTokensaveIntegrations({ env, homeDir });
    expect(detected.map((entry) => entry.agent)).toEqual(["claude", "opencode"]);
    expect(detected[0]?.files).toContain(claudeJson);
    const warning = formatGlobalTokensaveWarning(detected);
    expect(warning).toContain("claude and opencode");
    expect(warning).toContain("tokensave uninstall");

    const report = await collectDoctorReport({ cwd: homeDir, env });
    expect(report.retiredToolWarnings).toHaveLength(1);
    expect(report.retiredToolWarnings?.[0]?.tool).toBe("tokensave");
    expect(report.retiredToolWarnings?.[0]?.agents).toEqual(["claude", "opencode"]);

    expect(await fs.readFile(claudeRules, "utf8")).toBe("# tokensave rules\n");
    expect(await fs.readFile(opencodeAgents, "utf8")).toContain("tokensave rules begin");
  });

  test("retired mate cap commands exit non-zero with a clear removal message", async () => {
    for (const name of ["graphify", "tokensave", "index", "sync"]) {
      let stderr = "";
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stderr.write;
      process.exitCode = 0;
      try {
        await runCapCommand(name, []);
      } finally {
        process.stderr.write = originalWrite;
      }
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain(`mate cap ${name}`);
      expect(stderr).toContain("removed");
    }
  });
});

describe("Context7 servers Mate wrote", () => {
  const claudeMateShapes = [
    { command: "npx", args: ["-y", "@upstash/context7-mcp@4.2.0"] },
    { command: "npx.cmd", args: ["-y", "@upstash/context7-mcp@4.2.0"] },
    { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
    { command: "npx.cmd", args: ["-y", "@upstash/context7-mcp"] },
    { command: "context7-mcp", args: [] },
    { command: "context7-mcp" },
  ];
  const claudeUserShapes = [
    { command: "bunx", args: ["@upstash/context7-mcp"] },
    { command: "npx", args: ["-y", "@upstash/context7-mcp@4.2.0", "--api-key", "x"] },
    { command: "context7-mcp", args: ["--stdio"] },
  ];

  test.each(claudeMateShapes)("Claude entry %j is Mate's", (entry) => {
    expect(isLegacyContext7ClaudeMcpEntry(entry)).toBe(true);
  });

  test.each(claudeUserShapes)("Claude entry %j is the user's", (entry) => {
    expect(isLegacyContext7ClaudeMcpEntry(entry)).toBe(false);
  });

  test.each(claudeMateShapes)("OpenCode array form of %j is Mate's", ({ command, args }) => {
    const entry = { type: "local", command: [command, ...(args ?? [])], disabled: false };
    expect(isLegacyContext7OpenCodeMcpEntry(entry)).toBe(true);
  });

  test.each(claudeUserShapes)("OpenCode array form of %j is the user's", ({ command, args }) => {
    const entry = { type: "local", command: [command, ...args], disabled: false };
    expect(isLegacyContext7OpenCodeMcpEntry(entry)).toBe(false);
  });
});
