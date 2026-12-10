import type { ProviderPlugin, SetupContext } from "../plugin";
import {
  applyAgentsMdGuidance,
  companionAgentsMdPath,
  teardownAgentsMdGuidance,
} from "./agents-md-guidance";

/** pi reads the companion `AGENTS.md`, so mate's guidance block lives there. */
export function createPiPlugin(): ProviderPlugin {
  return {
    id: "pi",
    kind: "provider",
    label: "pi",
    description: "Load the Mate pi extension in pi sessions.",
    defaultSelected: false,
    isEnabled: (config) => (config.allowedAgents ?? []).includes("pi"),
    hosting: {
      instructions: { getFilePath: companionAgentsMdPath },
    },
    async apply(ctx: SetupContext) {
      await applyAgentsMdGuidance(ctx);
    },
    async teardown(ctx: SetupContext) {
      await teardownAgentsMdGuidance(ctx.companionPath, ctx.activeProviders);
    },
  };
}
