import fs from "node:fs/promises";
import path from "node:path";

import { refreshFromTemplate, stripGuidanceBlock } from "../plugins/guidance";
import type { SetupContext } from "../plugin";
import { isSharedSkillRootActive } from "./agents-skill-root";
import { getSetupRootTemplates } from "./utils";

/** Where a provider that reads the companion `AGENTS.md` hosts Mate's guidance. */
export function companionAgentsMdPath(ctx: SetupContext): string {
  return path.join(ctx.companionPath, "AGENTS.md");
}

/** Writes Mate's guidance block into the companion `AGENTS.md`; hub scope has none. */
export async function applyAgentsMdGuidance(ctx: SetupContext): Promise<void> {
  if (ctx.scope === "hub") return;
  const template = path.join(getSetupRootTemplates(), "TEMPLATE_AGENTS.md");
  await refreshFromTemplate(companionAgentsMdPath(ctx), template);
}

/**
 * The companion `AGENTS.md` is shared, so Mate's block goes only when no other
 * reader still needs it, and the file only when that leaves it empty.
 */
export async function teardownAgentsMdGuidance(
  companionPath: string,
  activeProviders: string[],
): Promise<void> {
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
