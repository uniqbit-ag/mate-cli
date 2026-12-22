import fs from "node:fs/promises";
import path from "node:path";

import { emitWarning } from "../../../lib/live-progress";
import {
  CONTEXT_MODE_PACKAGE_NAME,
  CONTEXT_MODE_VERSION,
  getContextModeInstallDir,
  getContextModePackageReference,
  getContextModePackageRoot,
  installContextModePackage,
  isContextModePackageReference,
  validateContextModePackage,
} from "../../../lib/context-mode-package";
import {
  readMemberChoices as readStoredMemberChoices,
  type MemberChoices,
} from "../../../lib/member-choices";
import { warmOpenCodePackageCache } from "../../../lib/opencode-plugin-package";
import { installedVersionAt, isPreinstalledPluginPath } from "../../../lib/preinstalled-plugins";
import { launchPassesClaudePluginFolders } from "../../../runtime/claude-delivery-plan";
import type {
  CapabilityPlugin,
  LaunchPreflightContext,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "../plugin";
import type { InstallRequirement } from "../install-contract";
import { readClaudeMcpConfig } from "../providers/claude-format";
import { getOpenCodePluginReferences, readOpenCodeConfig } from "../providers/opencode-format";
import { pruneEmptyAncestors } from "../utils";

interface ContextModePluginDeps {
  installPackage?: typeof installContextModePackage;
  validatePackage?: typeof validateContextModePackage;
  warmOpenCodePackage?: typeof warmOpenCodePackageCache;
  readMemberChoices?: (companionPath: string) => Promise<MemberChoices>;
}

async function isPackagePresent(companionPath: string): Promise<boolean> {
  return fs.access(getContextModePackageRoot(companionPath)).then(
    () => true,
    () => false,
  );
}

export const CONTEXT_MODE_OPENCODE_GUIDANCE = `## Context Mode

Use Context Mode tools for commands or tool calls whose output may be large, for sandboxed analysis of large files or structured data, and when indexing large fetched content.

Canonical Mate policy and any more specific tool-routing instructions remain authoritative. In particular, follow explicit requirements to use a specific documentation tool and specialized tools for their assigned operations; Context Mode complements rather than replaces them.`;

function getLegacyOwnershipPath(companionPath: string): string {
  return path.join(companionPath, ".mate", "state", "context-mode.json");
}

function getLegacyInstallDir(companionPath: string): string {
  return path.join(companionPath, ".mate", "dependencies", CONTEXT_MODE_PACKAGE_NAME);
}

function hasContextModeMcp(servers: Record<string, unknown>): boolean {
  return Object.entries(servers).some(
    ([name, value]) =>
      name.toLowerCase().includes("context-mode") || JSON.stringify(value).includes("context-mode"),
  );
}

const MCP_CONFIGS = {
  claude: {
    path: (companionPath: string) => path.join(companionPath, ".mcp.json"),
    servers: async (file: string) => (await readClaudeMcpConfig(file)).config.mcpServers ?? {},
  },
  opencode: {
    path: (companionPath: string) => path.join(companionPath, ".opencode", "opencode.json"),
    servers: async (file: string) =>
      ((await readOpenCodeConfig(file)).config.mcp as Record<string, unknown>) ?? {},
  },
};

async function assertNoMcpConflict(ctx: SetupContext, provider: keyof typeof MCP_CONFIGS) {
  const mcpConfig = MCP_CONFIGS[provider];
  const configPath = mcpConfig.path(ctx.companionPath);
  const servers: Record<string, unknown> = await mcpConfig.servers(configPath);
  if (hasContextModeMcp(servers)) {
    throw new Error(
      `Cannot enable context-mode for ${provider}: ${configPath} already contains a context-mode MCP registration. Remove the duplicate registration or deselect the context-mode capability; mate did not modify it.`,
    );
  }
}

function isBoundCopyReference(reference: unknown): reference is string {
  return (
    typeof reference === "string" && isPreinstalledPluginPath(reference, CONTEXT_MODE_PACKAGE_NAME)
  );
}

async function validateOpenCodeReferences(ctx: LaunchPreflightContext): Promise<string[]> {
  const expected = getContextModePackageReference();
  const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
  const { config } = await readOpenCodeConfig(configPath);
  const references = getOpenCodePluginReferences(config);
  if (references.includes(expected)) return [];

  const bound = references.find(isBoundCopyReference);
  if (bound !== undefined) {
    const version = await installedVersionAt(bound);
    if (version === CONTEXT_MODE_VERSION) return [];
    return [
      `Stale context-mode package reference in ${configPath}; it points at ${bound}, which is ${version ?? "not installed"} rather than ${CONTEXT_MODE_VERSION}.`,
    ];
  }

  return [
    `Missing or stale context-mode package reference in ${configPath}; expected ${expected}.`,
  ];
}

async function validateClaudePackage(
  ctx: LaunchPreflightContext,
  validatePackage: typeof validateContextModePackage,
): Promise<string[]> {
  if (!launchPassesClaudePluginFolders(ctx.sessionKind)) return [];
  try {
    await validatePackage(ctx.companionPath);
    return [];
  } catch (error) {
    return [
      `Claude context-mode plugin is unavailable: ${(error as Error).message} Repair it with \`mate companion setup\`.`,
    ];
  }
}

export function createContextModePlugin(deps: ContextModePluginDeps = {}): CapabilityPlugin {
  const installPackage = deps.installPackage ?? installContextModePackage;
  const validatePackage = deps.validatePackage ?? validateContextModePackage;
  const warmOpenCodePackage = deps.warmOpenCodePackage ?? warmOpenCodePackageCache;
  const readMemberChoices = deps.readMemberChoices ?? readStoredMemberChoices;
  const isWiredForMember = async (companionPath: string): Promise<boolean> =>
    (await isPackagePresent(companionPath)) ||
    (await readMemberChoices(companionPath))["context-mode"] === "accepted";
  return {
    id: "context-mode",
    kind: "capability",
    label: "Context Mode",
    description: "Protect context windows with pinned native Claude and OpenCode plugins.",
    defaultSelected: false,
    isEnabled: (config) =>
      (config.capabilities ?? []).some((capability) => capability.name === "context-mode"),
    async getRuntimeContributions(ctx): Promise<RuntimeContributionsByRuntime> {
      const wired = await isWiredForMember(ctx.companionPath);
      return {
        claude: {
          // The context-mode Claude plugin exposes its skill and MCP tools
          // under the plugin namespace; pre-seed both so routine routing
          // doesn't prompt.
          permissionEntries: [
            "Skill(context-mode:context-mode)",
            "mcp__plugin_context-mode_context-mode__*",
          ],
          pluginDirectories: wired ? [{ path: getContextModePackageRoot(ctx.companionPath) }] : [],
        },
        opencode: {
          pluginReferences: [
            {
              reference: getContextModePackageReference(),
              isManagedReference: isContextModePackageReference,
              configFiles: ["opencode.json"],
              preinstalled: {
                packageName: CONTEXT_MODE_PACKAGE_NAME,
                version: CONTEXT_MODE_VERSION,
              },
            },
          ],
        },
      };
    },
    getInstallRequirements: ({ companionPath }): InstallRequirement[] => {
      if (!companionPath) return [];
      const command = `npm install ${getContextModePackageReference()} (in .mate/plugins/.local)`;
      return [
        {
          id: "capability:context-mode",
          label: "Context Mode package",
          group: "companion",
          source: "Context Mode capability",
          recommendedBy: ["context-mode"],
          command,
          fingerprint: `context-mode:${command}`,
          detect: () =>
            validatePackage(companionPath).then(
              () => true,
              () => false,
            ),
          install: () => installPackage(companionPath),
        },
      ];
    },
    async apply(ctx) {
      const legacyInstallDir = getLegacyInstallDir(ctx.companionPath);
      await fs.rm(legacyInstallDir, { recursive: true, force: true });
      await pruneEmptyAncestors(path.dirname(legacyInstallDir), ctx.companionPath);
      const declined = (await readMemberChoices(ctx.companionPath))["context-mode"] === "declined";
      if (ctx.mode === "setup" && !declined) {
        await installPackage(ctx.companionPath);
      } else if (await isWiredForMember(ctx.companionPath)) {
        await validatePackage(ctx.companionPath);
      }
      await ctx.instructions?.append(CONTEXT_MODE_OPENCODE_GUIDANCE, {
        providers: ["opencode"],
      });
      await fs.rm(getLegacyOwnershipPath(ctx.companionPath), { force: true });
    },
    async teardown(ctx) {
      await fs.rm(getContextModeInstallDir(ctx.companionPath), { recursive: true, force: true });
      await pruneEmptyAncestors(getContextModeInstallDir(ctx.companionPath), ctx.companionPath);
      await fs.rm(getLegacyOwnershipPath(ctx.companionPath), { force: true });
    },
    forProvider: {
      claude: {
        preflight: async (ctx) =>
          (await isWiredForMember(ctx.companionPath))
            ? validateClaudePackage(ctx, validatePackage)
            : [],
        async apply(ctx) {
          await assertNoMcpConflict(ctx, "claude");
        },
        async teardown() {},
      },
      opencode: {
        preflight: validateOpenCodeReferences,
        async apply(ctx) {
          await assertNoMcpConflict(ctx, "opencode");
          if (ctx.mode === "setup") {
            const result = await warmOpenCodePackage(
              CONTEXT_MODE_PACKAGE_NAME,
              getContextModePackageReference(),
            );
            if (!result.ok) {
              emitWarning(
                `mate: could not pre-fetch ${getContextModePackageReference()} for OpenCode: ${result.detail ?? "unknown error"}`,
              );
            }
          }
        },
        async teardown() {},
      },
    },
  };
}
