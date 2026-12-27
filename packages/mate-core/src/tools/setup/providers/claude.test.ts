import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { writeExecutable } from "../../../../../../test/executable";
import {
  claudeAbsolutePathRule,
  claudeRulePath,
  createClaudePlugin,
  getCompanionClaudeMcpConfigPath,
  getCompanionClaudeSettingsPath,
  renderSecretDenyEntries,
  syncCompanionClaudeSettings,
} from "./claude";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { FRAMEWORK_NAME } from "../../../framework";
import { companionFrameworkConfigPath } from "../../../runtime/policy";
import { getReactDoctorBinPath, getWrapperBinPath } from "../../../lib/package-paths";
import { createContextModePlugin } from "../capabilities/context-mode";
import { createOpenspecPlugin } from "../capabilities/openspec";
import { createReactDoctorPlugin } from "../capabilities/react-doctor";
import { createRtkPlugin } from "../capabilities/rtk";
import type { CapabilityContributionInput, CapabilityPlugin, SetupContext } from "../plugin";

const tempRoots: string[] = [];

async function declaredContributions(
  plugin: CapabilityPlugin,
  companionPath: string,
  enabled: boolean,
): Promise<CapabilityContributionInput[]> {
  const ctx: SetupContext = {
    companionPath,
    config: {
      allowedAgents: ["claude"],
      capabilities: enabled ? [{ name: plugin.id }] : [],
    },
    mode: "setup",
    activeProviders: ["claude"],
  };
  return [
    {
      pluginId: plugin.id,
      enabled,
      contributions: (await plugin.getRuntimeContributions!(ctx)).claude!,
    },
  ];
}

async function declaredContributionsAsync(
  plugin: CapabilityPlugin,
  companionPath: string,
  enabled: boolean,
): Promise<CapabilityContributionInput[]> {
  const ctx: SetupContext = {
    companionPath,
    config: {
      allowedAgents: ["claude"],
      capabilities: enabled ? [{ name: plugin.id }] : [],
    },
    mode: "setup",
    activeProviders: ["claude"],
  };
  return [
    {
      pluginId: plugin.id,
      enabled,
      contributions: (await plugin.getRuntimeContributions!(ctx)).claude!,
    },
  ];
}

function reactDoctorContributions(
  companionPath: string,
  enabled: boolean,
): Promise<CapabilityContributionInput[]> {
  return declaredContributions(createReactDoctorPlugin(), companionPath, enabled);
}

function openspecContributions(
  companionPath: string,
  enabled: boolean,
): Promise<CapabilityContributionInput[]> {
  return declaredContributions(createOpenspecPlugin(), companionPath, enabled);
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function makeExecutable(dir: string, name: string): Promise<string> {
  return writeExecutable(dir, name, "process.exit(0);\n");
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

interface HookCommand {
  type: string;
  command: string;
  args?: string[];
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
}
interface ClaudeSettings {
  hooks?: Record<string, HookGroup[]>;
  permissions?: { allow?: string[]; deny?: string[] } & Record<string, unknown>;
  mcpServers?: Record<string, { command?: string; args?: string[] }>;
  autoMemoryEnabled?: boolean;
  enableArtifact?: boolean;
  attribution?: unknown;
}

async function readCompanionSettings(companionPath: string): Promise<ClaudeSettings> {
  return JSON.parse(
    await fs.readFile(getCompanionClaudeSettingsPath(companionPath), "utf8"),
  ) as ClaudeSettings;
}

async function seedSettings(basePath: string, settings: ClaudeSettings): Promise<void> {
  const settingsPath = path.join(basePath, ".claude", "settings.local.json");
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), "utf8");
}

function hasValidateHook(settings: ClaudeSettings, companionPath: string): boolean {
  return (settings.hooks?.PreToolUse ?? []).some((group) =>
    (group.hooks ?? []).some(
      (hook) => hook.command === `${companionPath}/.claude/hooks/validate-artifact-path`,
    ),
  );
}

function hasArtifactFinishHook(
  settings: ClaudeSettings,
  event: string,
  companionPath: string,
): boolean {
  return (settings.hooks?.[event] ?? []).some((group) =>
    (group.hooks ?? []).some(
      (hook) => hook.command === `sh "${companionPath}/.claude/hooks/mate-artifact-finish.sh"`,
    ),
  );
}

function hasPostToolHook(
  settings: ClaudeSettings,
  event: "PostToolUse" | "PostToolBatch",
  command: string,
): boolean {
  return (settings.hooks?.[event] ?? []).some((group) =>
    (group.hooks ?? []).some((hook) => hook.command === command),
  );
}

describe("claudeRulePath", () => {
  test("spells a Windows path as Claude Code matches it, and leaves others alone", () => {
    expect(claudeRulePath("C:\\acme\\.mate\\config", "win32")).toBe("/c/acme/.mate/config");
    expect(claudeRulePath("/acme/.mate/config", "linux")).toBe("/acme/.mate/config");
  });
});

describe("claudeAbsolutePathRule", () => {
  test("names an absolute path with Claude's `//` prefix, in POSIX form on Windows", () => {
    expect(claudeAbsolutePathRule("Read", "/acme/companion", "/**", "darwin")).toBe(
      "Read(//acme/companion/**)",
    );
    expect(claudeAbsolutePathRule("Edit", "C:\\acme\\companion", "/**", "win32")).toBe(
      "Edit(//c/acme/companion/**)",
    );
  });
});

describe("syncCompanionClaudeSettings", () => {
  test("writes no mate hook groups by default (plugin-delivered)", async () => {
    const companionPath = await makeTempDir("mate-companion-basic-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.hooks).toBeUndefined();
  });

  test("disables auto memory by default", async () => {
    const companionPath = await makeTempDir("mate-companion-auto-memory-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.autoMemoryEnabled).toBe(false);
  });

  test("disables plan mode, DesignSync, feedback drafts and the Artifact tool", async () => {
    const companionPath = await makeTempDir("mate-companion-disabled-features-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.deny).toEqual([
      "EnterPlanMode",
      "DesignSync",
      "SendFeedback",
      ...renderSecretDenyEntries(),
    ]);
    expect(settings.enableArtifact).toBe(false);
    expect("feedbackDrafts" in settings).toBe(false);
  });

  test("suppresses commit and PR attribution in the object form, idempotently", async () => {
    const companionPath = await makeTempDir("mate-companion-attribution-");
    const userConfigDir = await makeTempDir("mate-claude-user-");
    const config = { allowedAgents: ["claude"], capabilities: [] };
    const env = { CLAUDE_CONFIG_DIR: userConfigDir };
    await syncCompanionClaudeSettings(companionPath, config, [], env);
    const first = await fs.readFile(getCompanionClaudeSettingsPath(companionPath), "utf8");
    await syncCompanionClaudeSettings(companionPath, config, [], env);

    expect(await fs.readFile(getCompanionClaudeSettingsPath(companionPath), "utf8")).toBe(first);
    expect(JSON.parse(first).attribution).toEqual({ commit: "", pr: "", sessionUrl: false });
  });

  test("yields attribution to the user scope, and keeps the companion's own value", async () => {
    const companionPath = await makeTempDir("mate-companion-attribution-yield-");
    const userConfigDir = await makeTempDir("mate-claude-user-");
    const config = { allowedAgents: ["claude"], capabilities: [] };
    const env = { CLAUDE_CONFIG_DIR: userConfigDir };
    await syncCompanionClaudeSettings(companionPath, config, [], env);

    await fs.writeFile(
      path.join(userConfigDir, "settings.json"),
      JSON.stringify({ attribution: { commit: "Generated with AI" } }),
    );
    await syncCompanionClaudeSettings(companionPath, config, [], env);
    expect("attribution" in (await readCompanionSettings(companionPath))).toBe(false);

    const own = { commit: "Reviewed by a human" };
    await seedSettings(companionPath, { attribution: own });
    await syncCompanionClaudeSettings(companionPath, config, [], env);
    expect((await readCompanionSettings(companionPath)).attribution).toEqual(own);
  });

  test("denies reading .env at any depth but never the example file", async () => {
    const companionPath = await makeTempDir("mate-companion-secret-deny-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const deny = (await readCompanionSettings(companionPath)).permissions?.deny ?? [];
    expect(deny).toContain("Read(**/.env)");
    expect(deny).toContain("Edit(**/.env.local)");
    expect(deny).toContain("Edit(**/*.key)");
    expect(deny.some((entry: string) => entry.startsWith("Write("))).toBe(false);
    expect(deny.some((entry: string) => entry.includes(".env.*)"))).toBe(false);
    expect(deny.some((entry: string) => entry.includes("example"))).toBe(false);
  });

  test("strips legacy Write secret entries and keeps the user entry", async () => {
    const companionPath = await makeTempDir("mate-companion-secret-legacy-write-");
    await seedSettings(companionPath, {
      permissions: { deny: ["Bash(rm:*)", "Write(**/.npmrc)"] },
    });
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const deny = (await readCompanionSettings(companionPath)).permissions?.deny ?? [];
    expect(deny).not.toContain("Write(**/.npmrc)");
    expect(deny).toContain("Bash(rm:*)");
    expect(deny).toContain("Read(**/.npmrc)");
    expect(deny).toContain("Edit(**/.npmrc)");
  });

  test("an opt-out strips the secret entries and keeps the fixed and user entries", async () => {
    const companionPath = await makeTempDir("mate-companion-secret-optout-");
    await seedSettings(companionPath, {
      permissions: { deny: ["Bash(rm:*)", "Write(**/.env)", "Write(**/.npmrc)"] },
    });
    const config = { allowedAgents: ["claude"], capabilities: [] };
    await syncCompanionClaudeSettings(companionPath, config);

    const configPath = companionFrameworkConfigPath(companionPath);
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, "secrets:\n  guardrails: false\n", "utf8");
    await syncCompanionClaudeSettings(companionPath, config);

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.deny).toEqual([
      "Bash(rm:*)",
      "EnterPlanMode",
      "DesignSync",
      "SendFeedback",
    ]);
  });

  test("disables nothing beyond the fixed set", async () => {
    const companionPath = await makeTempDir("mate-companion-kept-features-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    for (const kept of [
      "ExitPlanMode",
      "AskUserQuestion",
      "SendMessage",
      "Agent",
      "TaskStop",
      "Monitor",
      "ListAgents",
      "PushNotification",
      "ScheduleWakeup",
      "CronCreate",
      "CronDelete",
      "CronList",
      "RemoteTrigger",
      "ReportFindings",
      "NotebookEdit",
    ]) {
      expect(settings.permissions?.deny).not.toContain(kept);
    }
    expect(Object.keys(settings).filter((key) => key.startsWith("disable"))).toEqual([]);
  });

  test("keeps a user deny entry and adds each managed entry once across syncs", async () => {
    const companionPath = await makeTempDir("mate-companion-user-deny-");
    await seedSettings(companionPath, { permissions: { deny: ["Bash(rm:*)"] } });
    const config = { allowedAgents: ["claude"], capabilities: [] };

    await syncCompanionClaudeSettings(companionPath, config);
    await syncCompanionClaudeSettings(companionPath, config);

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.deny).toEqual([
      "Bash(rm:*)",
      "EnterPlanMode",
      "DesignSync",
      "SendFeedback",
      ...renderSecretDenyEntries(),
    ]);
  });

  test("adds no react-doctor hook when capability enabled", async () => {
    const companionPath = await makeTempDir("mate-companion-react-doctor-");
    await syncCompanionClaudeSettings(
      companionPath,
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "react-doctor" }],
      },
      await reactDoctorContributions(companionPath, true),
    );

    const settings = await readCompanionSettings(companionPath);
    expect(JSON.stringify(settings.hooks ?? {})).not.toContain("react-doctor");
  });

  test("does not write an openspec archive-finish hook even with git auto", async () => {
    const companionPath = await makeTempDir("mate-companion-openspec-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      git: "auto",
      capabilities: [{ name: "openspec" }],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(hasArtifactFinishHook(settings, "PostToolUse", companionPath)).toBe(false);
    expect(hasArtifactFinishHook(settings, "PreToolUse", companionPath)).toBe(false);
    expect(settings.hooks?.Stop).toBeUndefined();
  });

  test("does not register an openspec archive-finish hook when git auto mode is disabled", async () => {
    const companionPath = await makeTempDir("mate-companion-openspec-no-auto-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [{ name: "openspec" }],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(hasArtifactFinishHook(settings, "PostToolUse", companionPath)).toBe(false);
    expect(hasArtifactFinishHook(settings, "PreToolUse", companionPath)).toBe(false);
  });

  test("resync strips stale mate-artifact-finish registrations and does not re-add them", async () => {
    const companionPath = await makeTempDir("mate-companion-openspec-migrate-");
    await seedSettings(companionPath, {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: `sh "${companionPath}/.claude/hooks/mate-artifact-finish.sh"`,
              },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: `sh "${companionPath}/.claude/hooks/mate-artifact-finish.sh"`,
              },
            ],
          },
        ],
      },
    });

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      git: "auto",
      capabilities: [{ name: "openspec" }],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(hasArtifactFinishHook(settings, "PreToolUse", companionPath)).toBe(false);
    expect(hasArtifactFinishHook(settings, "PostToolUse", companionPath)).toBe(false);
  });

  test("preserves an unmanaged hook and unmanaged permissions.allow entry", async () => {
    const companionPath = await makeTempDir("mate-companion-preserve-");
    await seedSettings(companionPath, {
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo custom" }] }],
      },
      permissions: { allow: ["Bash(ls:*)"] },
    });

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.hooks?.PreToolUse).toContainEqual({
      matcher: "Bash",
      hooks: [{ type: "command", command: "echo custom" }],
    });
    expect(hasValidateHook(settings, companionPath)).toBe(false);
    expect(settings.permissions?.allow).toContain("Bash(ls:*)");
  });

  test("seeds Read and Edit companion permissions and never an ineffective Glob rule", async () => {
    const companionPath = await makeTempDir("mate-companion-permissions-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain(`Read(/${claudeRulePath(companionPath)}/**)`);
    expect(settings.permissions?.allow).toContain(`Edit(/${claudeRulePath(companionPath)}/**)`);
    expect(settings.permissions?.allow).not.toContain(`Read(${companionPath}/**)`);
    expect(settings.permissions?.allow).not.toContain(`Glob(${companionPath}/**)`);
  });

  test("asks before an agent edits the policy file, keeping a user ask entry", async () => {
    const companionPath = await makeTempDir("mate-companion-ask-");
    await seedSettings(companionPath, { permissions: { ask: ["Bash(git push:*)"] } });
    const config = { allowedAgents: ["claude"], capabilities: [] };

    await syncCompanionClaudeSettings(companionPath, config);
    await syncCompanionClaudeSettings(companionPath, config);

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.ask).toEqual([
      "Bash(git push:*)",
      `Edit(/${claudeRulePath(companionPath)}/.mate/config/framework.yaml)`,
      `Edit(/${claudeRulePath(companionPath)}/.mate/config/mcp.yaml)`,
    ]);
    expect(settings.permissions?.allow).toContain(`Edit(/${claudeRulePath(companionPath)}/**)`);
  });

  test("resync replaces the legacy companion rules, which Claude read as relative to the project", async () => {
    const companionPath = await makeTempDir("mate-companion-glob-migrate-");
    await seedSettings(companionPath, {
      permissions: {
        allow: [
          "Bash(ls:*)",
          `Read(${companionPath}/**)`,
          `Edit(${companionPath}/**)`,
          `Glob(${companionPath}/**)`,
        ],
      },
    });

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toEqual([
      "Bash(ls:*)",
      `Bash(${FRAMEWORK_NAME}:*)`,
      `Read(/${claudeRulePath(companionPath)}/**)`,
      `Edit(/${claudeRulePath(companionPath)}/**)`,
    ]);
  });

  test("resync strips the legacy managed banner and preserves user-authored SessionStart hooks", async () => {
    const companionPath = await makeTempDir("mate-companion-session-start-");
    await seedSettings(companionPath, {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: `${companionPath}/.claude/hooks/mate-session-banner` },
            ],
          },
          { hooks: [{ type: "command", command: "echo custom-session-start" }] },
        ],
      },
    });

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.hooks?.SessionStart).toEqual([
      { hooks: [{ type: "command", command: "echo custom-session-start" }] },
    ]);
  });

  test("applies declared capability hooks without duplication across repeated syncs", async () => {
    const companionPath = await makeTempDir("mate-companion-hooks-");
    const binDir = await makeTempDir("mate-companion-bin-");
    const toolPath = await makeExecutable(binDir, "acme-hook-tool");

    await seedSettings(companionPath, {
      permissions: { allow: ["Bash(ls:*)"] },
    });

    const config = {
      allowedAgents: ["claude"],
      capabilities: [{ name: "acme-hooks" }],
    };
    const contributions = [
      {
        pluginId: "acme-hooks",
        enabled: true,
        contributions: {
          hookGroups: [
            {
              event: "PreToolUse",
              marker: "acme-hook-tool",
              group: {
                matcher: "Agent|Grep|Bash",
                hooks: [{ type: "command", command: toolPath, args: ["hook-pre-tool-use"] }],
              },
            },
            {
              event: "UserPromptSubmit",
              marker: "acme-hook-tool",
              group: {
                hooks: [{ type: "command", command: toolPath, args: ["hook-prompt-submit"] }],
              },
            },
            {
              event: "Stop",
              marker: "acme-hook-tool",
              group: { hooks: [{ type: "command", command: toolPath, args: ["hook-stop"] }] },
            },
          ],
          permissionEntries: ["mcp__acme__*"],
        },
      },
    ];

    await syncCompanionClaudeSettings(companionPath, config, contributions);
    await syncCompanionClaudeSettings(companionPath, config, contributions);

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Bash(ls:*)");
    expect(settings.permissions?.allow ?? []).toContain("mcp__acme__*");
    expect(settings.mcpServers?.tokensave).toBeUndefined();

    const mcpConfig = JSON.parse(
      await fs.readFile(getCompanionClaudeMcpConfigPath(companionPath), "utf8"),
    ) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
    expect(mcpConfig.mcpServers?.tokensave).toBeUndefined();

    expect(
      settings.hooks?.PreToolUse?.filter(
        (group) =>
          group.matcher === "Agent|Grep|Bash" &&
          group.hooks?.[0]?.command === toolPath &&
          group.hooks?.[0]?.args?.[0] === "hook-pre-tool-use",
      ),
    ).toHaveLength(1);
    expect(settings.hooks?.UserPromptSubmit).toContainEqual({
      hooks: [{ type: "command", command: toolPath, args: ["hook-prompt-submit"] }],
    });
    expect(settings.hooks?.Stop).toContainEqual({
      hooks: [{ type: "command", command: toolPath, args: ["hook-stop"] }],
    });
  });

  test("preserves an unmanaged .mcp.json server and prunes legacy tokensave", async () => {
    const companionPath = await makeTempDir("mate-companion-mcp-prune-");
    const mcpConfigPath = getCompanionClaudeMcpConfigPath(companionPath);
    await fs.writeFile(
      mcpConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            other: { command: "echo", args: ["ok"] },
            tokensave: { command: "tokensave", args: ["serve"] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const mcpConfig = JSON.parse(await fs.readFile(mcpConfigPath, "utf8")) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>;
    };
    expect(mcpConfig.mcpServers?.other).toEqual({ command: "echo", args: ["ok"] });
    expect(mcpConfig.mcpServers?.tokensave).toBeUndefined();
  });

  test.each([
    { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp@4.2.0"] }, removed: true },
    { context7: { command: "bunx", args: ["@upstash/context7-mcp"] }, removed: false },
  ])("a sync removes only the context7 server Mate wrote: %j", async ({ context7, removed }) => {
    const companionPath = await makeTempDir("mate-companion-context7-prune-");
    const mcpConfigPath = getCompanionClaudeMcpConfigPath(companionPath);
    const acmeDocs = { command: "acme-docs", args: ["serve"] };
    await fs.writeFile(
      mcpConfigPath,
      JSON.stringify({ mcpServers: { context7, "acme-docs": acmeDocs } }),
      "utf8",
    );

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const mcpConfig = JSON.parse(await fs.readFile(mcpConfigPath, "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(mcpConfig.mcpServers?.["acme-docs"]).toEqual(acmeDocs);
    expect(mcpConfig.mcpServers?.context7).toEqual(removed ? undefined : context7);
  });

  test("is idempotent across repeated syncs (no duplicate hooks or allow entries)", async () => {
    const companionPath = await makeTempDir("mate-companion-idempotent-");
    const config: FrameworkConfig = {
      allowedAgents: ["claude"],
      git: "auto",
      capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
    };

    await syncCompanionClaudeSettings(companionPath, config);
    const first = await fs.readFile(getCompanionClaudeSettingsPath(companionPath), "utf8");
    await syncCompanionClaudeSettings(companionPath, config);
    const second = await fs.readFile(getCompanionClaudeSettingsPath(companionPath), "utf8");

    expect(second).toBe(first);
  });

  test.each([
    [createRtkPlugin, "Bash(rtk:*)"],
    [createContextModePlugin, "Skill(context-mode:context-mode)"],
    [createContextModePlugin, "mcp__plugin_context-mode_context-mode__*"],
  ])("pre-seeds declared permission allowance %#: %s", async (factory, entry) => {
    const companionPath = await makeTempDir("mate-companion-perm-");
    const plugin = factory();
    await syncCompanionClaudeSettings(
      companionPath,
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: plugin.id }],
      },
      await declaredContributionsAsync(plugin, companionPath, true),
    );

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain(entry);
  });

  test("pre-seeds declared react-doctor permission allowances", async () => {
    const companionPath = await makeTempDir("mate-companion-perm-declared-");
    await syncCompanionClaudeSettings(
      companionPath,
      { allowedAgents: ["claude"], capabilities: [{ name: "react-doctor" }] },
      await reactDoctorContributions(companionPath, true),
    );

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Skill(mate-react-doctor)");
    expect(settings.permissions?.allow).toContain(`Bash(${getReactDoctorBinPath()}:*)`);
    expect(settings.permissions?.allow).not.toContain("Bash(npx react-doctor:*)");
  });

  test("pre-seeds declared openspec permission allowances", async () => {
    const companionPath = await makeTempDir("mate-companion-perm-openspec-");
    await syncCompanionClaudeSettings(
      companionPath,
      { allowedAgents: ["claude"], capabilities: [{ name: "openspec" }] },
      await openspecContributions(companionPath, true),
    );

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Bash(openspec:*)");
    expect(settings.permissions?.allow).toContain(
      `Bash(${getWrapperBinPath().replaceAll(path.sep, "/")}/openspec:*)`,
    );
  });

  test("strips legacy graphify and tokensave permissions during reconciliation", async () => {
    const companionPath = await makeTempDir("mate-companion-legacy-retired-perm-");
    const graphifyWrapper = `Bash(${path.join(getWrapperBinPath(), "graphify")}:*)`;
    await seedSettings(companionPath, {
      permissions: {
        allow: [
          "Bash(ls:*)",
          graphifyWrapper,
          "Skill(graphify)",
          "Bash(graphify:*)",
          "mcp__tokensave__*",
        ],
      },
    });

    await syncCompanionClaudeSettings(
      companionPath,
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
      },
      await openspecContributions(companionPath, true),
    );

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Bash(ls:*)");
    expect(settings.permissions?.allow).toContain(
      `Bash(${getWrapperBinPath().replaceAll(path.sep, "/")}/openspec:*)`,
    );
    expect(settings.permissions?.allow).not.toContain(graphifyWrapper);
    expect(settings.permissions?.allow).not.toContain("Skill(graphify)");
    expect(settings.permissions?.allow).not.toContain("Bash(graphify:*)");
    expect(settings.permissions?.allow).not.toContain("mcp__tokensave__*");
  });

  test("removes obsolete companion wrapper permissions during reconciliation", async () => {
    const companionPath = await makeTempDir("mate-companion-legacy-bin-perm-");
    await seedSettings(companionPath, {
      permissions: {
        allow: [
          "Bash($MATE_COMPANION_BIN_PATH/openspec:*)",
          "Bash($MATE_COMPANION_BIN_PATH/graphify:*)",
        ],
      },
    });

    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [{ name: "openspec" }],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).not.toContain("Bash($MATE_COMPANION_BIN_PATH/openspec:*)");
    expect(settings.permissions?.allow).not.toContain("Bash($MATE_COMPANION_BIN_PATH/graphify:*)");
  });

  test("pre-seeds base mate permission allowance", async () => {
    const companionPath = await makeTempDir("mate-companion-base-perm-");
    await syncCompanionClaudeSettings(companionPath, {
      allowedAgents: ["claude"],
      capabilities: [],
    });

    const settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Bash(mate:*)");
  });

  test("drops a managed allow entry when its capability is disabled, keeping unmanaged", async () => {
    const companionPath = await makeTempDir("mate-companion-disable-");
    await seedSettings(companionPath, { permissions: { allow: ["Bash(ls:*)"] } });

    await syncCompanionClaudeSettings(
      companionPath,
      {
        allowedAgents: ["claude"],
        git: "auto",
        capabilities: [{ name: "openspec" }],
      },
      await openspecContributions(companionPath, true),
    );
    let settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow).toContain("Bash(openspec:*)");
    expect(settings.permissions?.allow).toContain("Bash(ls:*)");

    await syncCompanionClaudeSettings(
      companionPath,
      {
        allowedAgents: ["claude"],
        capabilities: [],
      },
      await openspecContributions(companionPath, false),
    );
    settings = await readCompanionSettings(companionPath);
    expect(settings.permissions?.allow ?? []).not.toContain("Bash(openspec:*)");
    expect(settings.permissions?.allow).toContain("Bash(ls:*)");
  });

  for (const enabled of [true, false]) {
    test(`strips retired react-doctor hook groups and permissions (enabled: ${enabled})`, async () => {
      const companionPath = await makeTempDir("mate-companion-react-doctor-legacy-");
      const hookCommand = `sh "${companionPath}/.claude/hooks/react-doctor.sh"`;
      const settingsPath = path.join(companionPath, ".claude", "settings.local.json");
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.writeFile(
        settingsPath,
        JSON.stringify({
          hooks: {
            PostToolUse: [
              { matcher: "Write|Edit", hooks: [{ type: "command", command: hookCommand }] },
              { matcher: "Bash", hooks: [{ type: "command", command: "echo user" }] },
            ],
            Stop: [{ hooks: [{ type: "command", command: hookCommand, timeout: 45 }] }],
          },
          permissions: {
            allow: [
              "Skill(react-doctor)",
              "Bash(npx react-doctor:*)",
              "Bash(npx react-doctor@latest *)",
              "Bash(ls:*)",
            ],
          },
        }),
        "utf8",
      );

      await syncCompanionClaudeSettings(
        companionPath,
        {
          allowedAgents: ["claude"],
          capabilities: enabled ? [{ name: "react-doctor" }] : [],
        },
        await reactDoctorContributions(companionPath, enabled),
      );

      const settings = await readCompanionSettings(companionPath);
      expect(JSON.stringify(settings.hooks ?? {})).not.toContain("react-doctor.sh");
      expect(settings.hooks?.PostToolUse).toEqual([
        { matcher: "Bash", hooks: [{ type: "command", command: "echo user" }] },
      ]);
      expect(settings.hooks?.Stop).toBeUndefined();
      const allow = settings.permissions?.allow ?? [];
      expect(allow).not.toContain("Skill(react-doctor)");
      expect(allow).not.toContain("Bash(npx react-doctor:*)");
      expect(allow).not.toContain("Bash(npx react-doctor@latest *)");
      expect(allow).toContain("Bash(ls:*)");
      expect(allow.includes("Skill(mate-react-doctor)")).toBe(enabled);
    });
  }
});

describe("Claude provider apply (mate hook migration)", () => {
  test("creates no mate hook files and strips previously copied ones, keeping capability hooks", async () => {
    const companionPath = await makeTempDir("mate-claude-apply-migrate-");
    const hooksDir = path.join(companionPath, ".claude", "hooks");
    await fs.mkdir(hooksDir, { recursive: true });
    for (const stale of [
      "validate-artifact-path",
      "mate-session-banner",
      "mate-artifact-finish.sh",
    ]) {
      await fs.writeFile(path.join(hooksDir, stale), "#!/bin/sh\nexit 0\n", "utf8");
    }
    await fs.writeFile(path.join(hooksDir, "user-hook.sh"), "#!/bin/sh\nexit 0\n", "utf8");

    await createClaudePlugin().apply({
      companionPath,
      config: { allowedAgents: ["claude"], capabilities: [] },
      mode: "sync",
      activeProviders: ["claude"],
    });

    for (const stale of [
      "validate-artifact-path",
      "mate-session-banner",
      "mate-artifact-finish.sh",
    ]) {
      await expect(fs.access(path.join(hooksDir, stale))).rejects.toThrow();
    }
    await expect(fs.access(path.join(hooksDir, "user-hook.sh"))).resolves.toBeNull();
  });

  test("prunes the emptied hooks directory on a fully migrated companion", async () => {
    const companionPath = await makeTempDir("mate-claude-apply-prune-");
    const hooksDir = path.join(companionPath, ".claude", "hooks");
    await fs.mkdir(hooksDir, { recursive: true });
    await fs.writeFile(path.join(hooksDir, "validate-artifact-path"), "#!/bin/sh\n", "utf8");

    await createClaudePlugin().apply({
      companionPath,
      config: { allowedAgents: ["claude"], capabilities: [] },
      mode: "sync",
      activeProviders: ["claude"],
    });

    await expect(fs.access(hooksDir)).rejects.toThrow();
  });
});
