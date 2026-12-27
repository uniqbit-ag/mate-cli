import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { isRecord } from "../../../runtime/is-record";
import {
  companionFrameworkConfigPath,
  declaredAllowedAgents,
  readCompanionPolicy,
} from "../../../runtime/policy";

export interface StudioSkillInventory {
  claude: string[];
  opencode: string[];
  agents: string[];
}

export const SKILL_DIRS = {
  claude: ".claude",
  opencode: ".opencode",
  agents: ".agents",
} as const;

async function skillNamesAt(companionPath: string, runtimeDir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(companionPath, runtimeDir, "skills"), {
      withFileTypes: true,
    });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
}

export async function collectSkillInventory(companionPath: string): Promise<StudioSkillInventory> {
  const [claude, opencode, agents] = await Promise.all([
    skillNamesAt(companionPath, SKILL_DIRS.claude),
    skillNamesAt(companionPath, SKILL_DIRS.opencode),
    skillNamesAt(companionPath, SKILL_DIRS.agents),
  ]);
  return { claude, opencode, agents };
}

/** What decides which prompts a companion offers; read live, never from a snapshot. */
export interface StudioPromptSource {
  skills: StudioSkillInventory;
  /** Runtimes the companion allows; empty when its config cannot be read. */
  allowedAgents: string[];
  /** Why no runtime is allowed, with the remedy; absent when one is. */
  promptProblem?: string;
}

async function noAgentsReason(companionPath: string): Promise<string> {
  const file = companionFrameworkConfigPath(companionPath);
  const name = path.relative(companionPath, file);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return `No prompts to copy: ${name} is missing or cannot be read. Restore it, then reload.`;
  }
  let agents: unknown;
  try {
    const config: unknown = parse(text);
    if (!isRecord(config)) throw new Error("not a mapping");
    agents = declaredAllowedAgents(config);
  } catch {
    return `No prompts to copy: ${name} is not valid YAML configuration. Fix it, then reload.`;
  }
  const problem =
    agents === undefined || agents === null || Array.isArray(agents)
      ? `${name} allows no agent`
      : `allowedAgents in ${name} is not a list`;
  return `No prompts to copy: ${problem}. Run \`mate companion setup\` in the companion to choose yours, then reload.`;
}

export async function readPromptSource(companionPath: string): Promise<StudioPromptSource> {
  const skills = await collectSkillInventory(companionPath);
  const { allowedAgents } = readCompanionPolicy(companionPath);
  return allowedAgents.length > 0
    ? { skills, allowedAgents }
    : { skills, allowedAgents, promptProblem: await noAgentsReason(companionPath) };
}
