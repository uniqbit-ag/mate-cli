import {
  AGENT_RUNTIMES,
  managedRuntimes,
  type ManagedRuntimeId,
} from "../../runtime/agent-runtimes";
import type { CommandHelp } from "./types";

const RUNTIME_NAMES: Partial<Record<ManagedRuntimeId, string>> = { claude: "Claude Code" };

export function runtimeName(runtime: ManagedRuntimeId): string {
  return RUNTIME_NAMES[runtime] ?? AGENT_RUNTIMES.find(({ id }) => id === runtime)!.label;
}

function launchHelp(runtime: ManagedRuntimeId): CommandHelp {
  return {
    path: runtime,
    readsOwnOptions: true,
    syntax: [`${runtime} [agent options] [-- mate options]`],
    description: `Start ${runtimeName(runtime)} with the companion.`,
    options: [
      ["--no-git", "Skip the companion Git sync"],
      ["--companion", "Start in the companion instead of a repository"],
      ["--yes", "Accepted for scripts; has no effect"],
    ],
    notes: [
      `These options count only after --, for example mate ${runtime} -- --no-git.`,
      `All other options go to the agent. Its own help: mate ${runtime} --help`,
    ],
  };
}

export const launchCommands: readonly CommandHelp[] = managedRuntimes().map(launchHelp);
