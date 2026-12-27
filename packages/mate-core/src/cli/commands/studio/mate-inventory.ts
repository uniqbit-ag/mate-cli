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
import { promptTargetsFor, STUDIO_ACTIONS, WORK_ACTIONS } from "./actions";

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
  /** Why no runtime can get a prompt, with the remedy. */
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
  if (agents !== undefined && agents !== null && !Array.isArray(agents)) {
    return `No prompts to copy: allowedAgents in ${name} is not a list. Write it as one, such as [claude], then reload.`;
  }
  return `No prompts to copy: ${name} allows no agent. Run \`mate companion setup\` in the companion to choose yours, then reload.`;
}

const NO_SKILLS =
  "No prompts to copy: the agents this companion allows lack mate's skills. Run `mate companion setup` in the companion to install them, then reload.";

export async function readPromptSource(companionPath: string): Promise<StudioPromptSource> {
  const skills = await collectSkillInventory(companionPath);
  const { allowedAgents } = readCompanionPolicy(companionPath);
  if (allowedAgents.length === 0) {
    return { skills, allowedAgents, promptProblem: await noAgentsReason(companionPath) };
  }
  const offered = [...STUDIO_ACTIONS, ...WORK_ACTIONS].some(
    ({ skill }) => promptTargetsFor(skill, skills, allowedAgents).length > 0,
  );
  return { skills, allowedAgents, ...(offered ? {} : { promptProblem: NO_SKILLS }) };
}
