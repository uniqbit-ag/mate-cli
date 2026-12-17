import type { ProviderPlugin, SetupContext } from "../plugin";
import {
  applyAgentsMdGuidance,
  companionAgentsMdPath,
  teardownAgentsMdGuidance,
} from "./agents-md-guidance";
import {
  reconcileCompanionAgyHook,
  removeLegacyRetiredCompanionAgyMcpServers,
  toAgyMcpEntry,
  updateCompanionAgyMcpServer,
} from "./agy-format";
import { mcpManagerServerNames } from "../retired-capabilities";

/** Both hold this machine's paths or this companion's local servers. */
const COMPANION_GITIGNORE_ENTRIES = [".agents/hooks.json", ".agents/mcp_config.json"];

/**
 * Antigravity CLI (`agy`) reads the companion `AGENTS.md`, the shared
 * `.agents/skills` root and the companion's `.agents/hooks.json` when a session
 * runs in the companion; a Working Repository session gets them through the
 * wrap's projected copies and documents.
 */
export function createAgyPlugin(): ProviderPlugin {
  return {
    id: "agy",
    kind: "provider",
    label: "Antigravity CLI",
    description: "Wire Antigravity CLI (agy) sessions to the companion's rules, skills and guards.",
    defaultSelected: false,
    isEnabled: (config) => (config.allowedAgents ?? []).includes("agy"),
    gitignoreEntries: () => COMPANION_GITIGNORE_ENTRIES,
    hosting: {
      instructions: { getFilePath: companionAgentsMdPath },
      mcp: {
        async register(ctx: SetupContext, descriptor) {
          const rendered = toAgyMcpEntry(descriptor);
          await updateCompanionAgyMcpServer(
            ctx.companionPath,
            descriptor.name,
            "entry" in rendered ? rendered.entry : null,
          );
        },
        async unregister(ctx: SetupContext, name) {
          await updateCompanionAgyMcpServer(ctx.companionPath, name, null);
        },
      },
    },
    async apply(ctx: SetupContext) {
      await applyAgentsMdGuidance(ctx);
      if (ctx.scope !== "hub") {
        await reconcileCompanionAgyHook(ctx.companionPath, true);
        await removeLegacyRetiredCompanionAgyMcpServers(
          ctx.companionPath,
          mcpManagerServerNames(ctx.config),
        );
      }
    },
    async teardown(ctx: SetupContext) {
      await teardownAgentsMdGuidance(ctx.companionPath, ctx.activeProviders);
      if (ctx.scope !== "hub") await reconcileCompanionAgyHook(ctx.companionPath, false);
    },
  };
}
