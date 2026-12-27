import type { StudioSkillInventory } from "./mate-inventory";
import { runtimesOfTrait, runtimesWith, type RuntimeWith } from "../../../runtime/agent-runtimes";

/** Runtimes Studio writes a prompt to copy for. */
export type PromptAgent = RuntimeWith<"studioPrompts">;

export const PROMPT_AGENT_LABELS: Readonly<Record<PromptAgent, string>> = {
  claude: "Claude Code",
  opencode: "OpenCode",
};

/** Whom a prompt is written for; `shared` suits any runtime that reads the shared skill tree. */
export type PromptTarget = PromptAgent | "shared";

export const PROMPT_TARGETS: readonly PromptTarget[] = [...runtimesWith("studioPrompts"), "shared"];

export function promptName(target: PromptTarget): string {
  return target === "shared" ? "prompt" : `prompt for ${PROMPT_AGENT_LABELS[target]}`;
}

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

/** Runtimes that load the shared skill tree and get no prompt by name. */
const UNNAMED_READERS = runtimesOfTrait("sharedSkillRoot").filter((id) =>
  runtimesWith("studioPrompts").every((named) => named !== id),
);

/**
 * The allowed runtimes with `skill`, each by name; then `shared` when the companion allows another
 * runtime that reads the shared skill tree and that tree has `skill`.
 */
export function promptTargetsFor(
  skill: string,
  inventory: StudioSkillInventory,
  allowedAgents: readonly string[],
): PromptTarget[] {
  const named = runtimesWith("studioPrompts").filter(
    (agent) => allowedAgents.includes(agent) && skillInstalledFor(inventory, skill, agent),
  );
  const shared =
    inventory.agents.includes(skill) && UNNAMED_READERS.some((id) => allowedAgents.includes(id));
  return shared ? [...named, "shared"] : [...named];
}

export function promptsFor(
  action: StudioAction,
  targets: readonly PromptTarget[],
  subject: string,
): Partial<Record<PromptTarget, string>> {
  return Object.fromEntries(
    targets.map((target) => [
      target,
      action.prompts[target === "shared" ? "opencode" : target](subject),
    ]),
  );
}

export interface SpecActionOffer {
  action: StudioAction;
  copyAgents: PromptTarget[];
}

/** The actions with a prompt to copy, and whom it can be copied for. */
export function specActionOffers(
  inventory: StudioSkillInventory | undefined,
  allowedAgents: readonly string[],
): SpecActionOffer[] {
  if (!inventory) return [];
  return STUDIO_ACTIONS.flatMap((action) => {
    const copyAgents = promptTargetsFor(action.skill, inventory, allowedAgents);
    return copyAgents.length === 0 ? [] : [{ action, copyAgents }];
  });
}
