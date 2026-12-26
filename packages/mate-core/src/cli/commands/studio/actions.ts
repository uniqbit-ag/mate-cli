import type { StudioSkillInventory } from "./mate-inventory";
import { runtimesWith, type RuntimeWith } from "../../../runtime/agent-runtimes";

/** Runtimes Studio writes a prompt to copy for. */
export type PromptAgent = RuntimeWith<"studioPrompts">;

export const PROMPT_AGENT_LABELS: Readonly<Record<PromptAgent, string>> = {
  claude: "Claude Code",
  opencode: "OpenCode",
};

export const SUBJECT_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface StudioAction {
  id: string;
  skill: string;
  label: string;
  subject: "spec" | "workset" | "change";
  prompts: Record<PromptAgent, (subject: string) => string>;
}

export const WORK_ACTIONS: readonly StudioAction[] = [
  {
    id: "explore-workset",
    skill: "mate-explore-change",
    label: "Explore",
    subject: "workset",
    prompts: {
      claude: (subject) => `/mate-explore-change ${subject}`,
      opencode: (subject) => `Use the mate-explore-change skill on Workset ${subject}.`,
    },
  },
  {
    id: "propose-workset",
    skill: "mate-propose-change",
    label: "Propose",
    subject: "workset",
    prompts: {
      claude: (subject) => `/mate-propose-change ${subject}`,
      opencode: (subject) => `Use the mate-propose-change skill for ${subject}.`,
    },
  },
  {
    id: "apply-change",
    skill: "mate-apply-change",
    label: "Apply",
    subject: "change",
    prompts: {
      claude: (subject) => `/mate-apply-change ${subject}`,
      opencode: (subject) => `Use the mate-apply-change skill on change ${subject}.`,
    },
  },
];

export const STUDIO_ACTIONS: readonly StudioAction[] = [
  {
    id: "show-me",
    skill: "mate-show-me",
    label: "Show me",
    subject: "spec",
    prompts: {
      claude: (subject) => `/mate-show-me ${subject}`,
      opencode: (subject) => `Use the mate-show-me skill on spec ${subject}.`,
    },
  },
];

export function findAction(id: unknown): StudioAction | null {
  return [...STUDIO_ACTIONS, ...WORK_ACTIONS].find((action) => action.id === id) ?? null;
}

/** Skill trees each agent loads; Claude does not read the shared Agents tree. */
const SKILL_TREES: Record<PromptAgent, (keyof StudioSkillInventory)[]> = {
  claude: ["claude"],
  opencode: ["opencode", "agents"],
};

/** Availability only: a directory shows the skill is installed, not that Mate shipped it. */
export function skillInstalledFor(
  inventory: StudioSkillInventory,
  skill: string,
  agent: PromptAgent,
): boolean {
  return SKILL_TREES[agent].some((tree) => inventory[tree].includes(skill));
}

/** Runtimes the companion allows that have `skill` installed. */
export function promptAgentsFor(
  skill: string,
  inventory: StudioSkillInventory,
  allowedAgents: readonly string[],
): PromptAgent[] {
  return runtimesWith("studioPrompts").filter(
    (agent) => allowedAgents.includes(agent) && skillInstalledFor(inventory, skill, agent),
  );
}

export interface SpecActionOffer {
  action: StudioAction;
  copyAgents: PromptAgent[];
}

/** The actions with a prompt to copy, and the runtimes it can be copied for. */
export function specActionOffers(
  inventory: StudioSkillInventory | undefined,
  allowedAgents: readonly string[],
): SpecActionOffer[] {
  if (!inventory) return [];
  return STUDIO_ACTIONS.flatMap((action) => {
    const copyAgents = promptAgentsFor(action.skill, inventory, allowedAgents);
    return copyAgents.length === 0 ? [] : [{ action, copyAgents }];
  });
}
