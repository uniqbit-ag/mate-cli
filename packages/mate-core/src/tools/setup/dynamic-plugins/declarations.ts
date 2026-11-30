import { PLUGIN_DECLARATION_POLICIES } from "../../../lib/orchestrator/config-store";
import type { PluginDeclaration } from "../../../lib/orchestrator/types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateDeclaration(entry: unknown): {
  declaration?: PluginDeclaration;
  error?: string;
} {
  if (!isRecord(entry) || typeof entry.package !== "string" || typeof entry.version !== "string") {
    return { error: `ignoring malformed plugins entry: ${JSON.stringify(entry)}` };
  }
  const policy = entry.policy;
  if (policy !== undefined && !PLUGIN_DECLARATION_POLICIES.includes(policy as never)) {
    return {
      error: `plugin "${entry.package}": policy "${String(policy)}" is not allowed for declared plugins (allowed: ${PLUGIN_DECLARATION_POLICIES.join(", ")}).`,
    };
  }
  return { declaration: entry as unknown as PluginDeclaration };
}
