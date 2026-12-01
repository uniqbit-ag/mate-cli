import fs from "node:fs/promises";
import path from "node:path";

import { refreshFromTemplate, stripGuidanceBlock } from "../plugins/guidance";
import type { ProviderPlugin, SetupContext } from "../plugin";
import { isSharedSkillRootActive } from "./agents-skill-root";
import { getSetupRootTemplates } from "./utils";

/**
 * pi reads the companion `AGENTS.md`, so mate's guidance block lives there; the
 * file is shared, so it goes only when no other reader still needs it.
 */
async function teardownPiGuidance(companionPath: string, activeProviders: string[]): Promise<void> {
  if (activeProviders.includes("claude") || isSharedSkillRootActive(activeProviders)) return;

  const agentsMdPath = path.join(companionPath, "AGENTS.md");
  await stripGuidanceBlock(agentsMdPath);
  try {
    const content = await fs.readFile(agentsMdPath, "utf8");
    if (!content.trim()) await fs.unlink(agentsMdPath);
  } catch {
    /* not present */
  }
}

export function createPiPlugin(): ProviderPlugin {
  return {
    id: "pi",
    kind: "provider",
    label: "pi",
    description: "Load the Mate pi extension in pi sessions.",
    defaultSelected: false,
    isEnabled: (config) => (config.allowedAgents ?? []).includes("pi"),
    hosting: {
      instructions: {
        getFilePath: (ctx: SetupContext) => path.join(ctx.companionPath, "AGENTS.md"),
      },
    },
    async apply(ctx: SetupContext) {
      if (ctx.scope === "hub") return;
      const agentsMdPath = path.join(ctx.companionPath, "AGENTS.md");
      const template = path.join(getSetupRootTemplates(), "TEMPLATE_AGENTS.md");
      await refreshFromTemplate(agentsMdPath, template);
    },
    async teardown(ctx: SetupContext) {
      await teardownPiGuidance(ctx.companionPath, ctx.activeProviders);
    },
  };
}
