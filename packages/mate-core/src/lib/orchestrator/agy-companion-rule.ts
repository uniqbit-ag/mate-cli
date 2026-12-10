import fs from "node:fs";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../runtime/framework";
import { buildSystemPrompt, materializeCompanionGuidance } from "../../runtime/companion-session";
import { runtimeWrapperBinPath } from "../../runtime/runtime-directory";
import { buildLaunchGuidance } from "./adapters/base";
import type { CapabilityConfig, LinkedRepository } from "./types";

/** Antigravity CLI ignores a rule file past this size. */
export const AGY_RULE_BYTE_LIMIT = 24_000;

export interface AgyCompanionRuleInput {
  companionPath: string;
  repository: LinkedRepository;
  capabilities: CapabilityConfig[];
  allowedAgents: string[];
  /** The runtime directory's wrapper bin; injectable for tests. */
  wrapperBinPath?: string;
  /** The companion `AGENTS.md`; read from disk when absent. */
  agentsMd?: string;
}

function readAgentsMd(companionPath: string): string {
  try {
    return fs.readFileSync(path.join(companionPath, "AGENTS.md"), "utf8");
  } catch {
    return "";
  }
}

/** The longest prefix of `text` within `bytes` UTF-8 bytes, never splitting a character. */
function truncateUtf8(text: string, bytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= bytes) return text;
  // A cut inside a multi-byte character decodes to one replacement character at the end.
  return encoded.subarray(0, Math.max(0, bytes)).toString("utf8").replace(/�$/, "");
}

/**
 * The always-on rule a wrap places at `.agents/rules/mate-companion.md`: the
 * text pi's extension puts into its system prompt, since Antigravity CLI reads
 * rules only from the launch folder up to the repository root. The companion
 * `AGENTS.md` is cut first when the rule would pass the size limit.
 */
export function renderAgyCompanionRule(input: AgyCompanionRuleInput): string {
  const wrapperBinPath = input.wrapperBinPath ?? runtimeWrapperBinPath();
  const guidance = buildLaunchGuidance({
    repository: input.repository,
    launchWorkingDirectory: input.repository.path,
    allowedAgents: input.allowedAgents,
    companionPath: input.companionPath,
    capabilities: input.capabilities,
  });
  const context = {
    frameworkName: FRAMEWORK_NAME,
    companionPath: input.companionPath,
    repositoryPath: input.repository.path,
    repositoryId: input.repository.id,
    policyJson: "",
    gitAutoModeEnabled: false,
    agentsMd: "",
  };
  const agentsMdPath = path.join(input.companionPath, "AGENTS.md");
  const rawAgentsMd = (input.agentsMd ?? readAgentsMd(input.companionPath)).trim();
  const agentsMd = rawAgentsMd
    ? materializeCompanionGuidance(rawAgentsMd, context, wrapperBinPath)
    : "";

  const head = [
    "---",
    "trigger: always_on",
    `description: ${FRAMEWORK_NAME} companion policy and instructions for ${input.repository.id}`,
    "---",
    "",
    `<!-- Written by \`${FRAMEWORK_NAME} wrap\` from ${input.companionPath}; a local edit lasts until the companion changes. -->`,
    "",
    buildSystemPrompt(context, guidance, wrapperBinPath).join("\n").trim(),
    "",
  ].join("\n");
  if (!agentsMd) return truncateUtf8(head, AGY_RULE_BYTE_LIMIT);

  const heading = `\n## Companion Instructions (${agentsMdPath})\n\n`;
  const full = `${head}${heading}${agentsMd}\n`;
  if (Buffer.byteLength(full) <= AGY_RULE_BYTE_LIMIT) return full;

  const note = `\n\n[Truncated to fit Antigravity CLI's rule limit; read the full instructions in ${agentsMdPath}.]\n`;
  const room = AGY_RULE_BYTE_LIMIT - Buffer.byteLength(head + heading + note);
  if (room <= 0) return truncateUtf8(`${head}${note.trimStart()}`, AGY_RULE_BYTE_LIMIT);
  return `${head}${heading}${truncateUtf8(agentsMd, room).trimEnd()}${note}`;
}
