import type { StudioSkillInventory } from "./mate-inventory";
import { runtimesWith } from "../../../runtime/agent-runtimes";
import type { TerminalAgent } from "./terminal";

/** Lowercase letters, digits and hyphens, so a subject can never carry shell syntax or a flag. */
export const SUBJECT_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * A skill Studio may launch with a subject. Fixed in code: the registry, not
 * an installed skill directory, authorizes an action.
 */
export interface StudioAction {
  id: string;
  skill: string;
  label: string;
  subject: "spec" | "workset" | "change";
  prompts: Record<TerminalAgent, (subject: string) => string>;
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
const SKILL_TREES: Record<TerminalAgent, (keyof StudioSkillInventory)[]> = {
  claude: ["claude"],
  opencode: ["opencode", "agents"],
};

/** Availability only: a directory shows the skill is installed, not that Mate shipped it. */
export function skillInstalledFor(
  inventory: StudioSkillInventory,
  skill: string,
  agent: TerminalAgent,
): boolean {
  return SKILL_TREES[agent].some((tree) => inventory[tree].includes(skill));
}

/** The first-turn prompt arguments for one agent: a trailing positional for Claude, `--prompt` for OpenCode. */
export function promptArgs(action: StudioAction, agent: TerminalAgent, subject: string): string[] {
  return PROMPT_ARGS[agent](action.prompts[agent](subject));
}

const PROMPT_ARGS: Record<TerminalAgent, (prompt: string) => string[]> = {
  claude: (prompt) => [prompt],
  opencode: (prompt) => ["--prompt", prompt],
};

/** What the Specs view renders for one action on the displayed companion. */
export interface SpecActionOffer {
  action: StudioAction;
  /** Agents a run button may start; empty without a matching terminal. */
  runAgents: TerminalAgent[];
  /** Agents whose prompt Copy may offer. */
  copyAgents: TerminalAgent[];
}

/**
 * Run needs a terminal targeting the displayed companion and a launchable
 * agent with the skill; Copy needs only the installed skill.
 */
export function specActionOffers(
  companionPath: string,
  inventory: StudioSkillInventory | undefined,
  terminal: { target: { path: string } | null; agents: TerminalAgent[] } | null,
): SpecActionOffer[] {
  if (!inventory) return [];
  const targeted = terminal?.target?.path === companionPath;
  return STUDIO_ACTIONS.flatMap((action) => {
    const copyAgents = runtimesWith("studioTerminal").filter((agent) =>
      skillInstalledFor(inventory, action.skill, agent),
    );
    if (copyAgents.length === 0) return [];
    const runAgents = targeted
      ? copyAgents.filter((agent) => terminal?.agents.includes(agent))
      : [];
    return [{ action, runAgents, copyAgents }];
  });
}
