import { artifactCommands } from "./artifact";
import { capCommands } from "./cap";
import { companionCommands } from "./companion";
import { completionCommands } from "./completion";
import { configCommands } from "./config";
import { doctorCommands } from "./doctor";
import { frictionCommands } from "./friction";
import { hubCommands } from "./hub";
import { installCommands } from "./install";
import { launchCommands } from "./launch";
import { mcpCommands } from "./mcp";
import { pluginCommands } from "./plugin";
import { reportCommands } from "./report";
import { sessionCommands } from "./session";
import { studioCommands } from "./studio";
import { triageCommands } from "./triage";
import { unwrapCommands } from "./unwrap";
import { updateCommands } from "./update";
import { vscodeCommands } from "./vscode";
import { workflowCommands } from "./workflow";
import { workingCommands } from "./working";
import { wrapCommands } from "./wrap";
import type { CommandHelp } from "./types";

export { OVERVIEW, OVERVIEW_OPTIONS } from "./overview";
export type { CommandHelp, HelpRow, OptionRow } from "./types";

/** Every command and subcommand, in the order of `mate help all`. */
export const COMMAND_CATALOG: readonly CommandHelp[] = [
  ...installCommands,
  ...companionCommands,
  ...workingCommands,
  ...wrapCommands,
  ...unwrapCommands,
  ...artifactCommands,
  ...workflowCommands,
  ...doctorCommands,
  ...studioCommands,
  ...reportCommands,
  ...frictionCommands,
  ...triageCommands,
  ...updateCommands,
  ...configCommands,
  ...pluginCommands,
  ...vscodeCommands,
  ...completionCommands,
  ...hubCommands,
  ...sessionCommands,
  ...mcpCommands,
  ...capCommands,
  ...launchCommands,
];

const LONGEST_PATH = Math.max(...COMMAND_CATALOG.map(({ path }) => path.split(" ").length));

/** The longest command that `words` start with, and the words after it. */
export function leadingCommand(
  words: readonly string[],
): { entry: CommandHelp; rest: readonly string[] } | undefined {
  for (let length = Math.min(words.length, LONGEST_PATH); length > 0; length -= 1) {
    const entry = findCommandHelp(words.slice(0, length).join(" "));
    if (entry) return { entry, rest: words.slice(length) };
  }
  return undefined;
}

/** The arguments and options `entry` takes, its own or those of the command it shares them with. */
export function commandInputs(entry: CommandHelp): Pick<CommandHelp, "args" | "options"> {
  if (!entry.optionsOf) return entry;
  const { args, options } = findCommandHelp(entry.optionsOf)!;
  return {
    args,
    options: options?.filter(([name]) => !entry.insteadOf?.[name.split(" ")[0]!]),
  };
}

export function findCommandHelp(path: string): CommandHelp | undefined {
  return COMMAND_CATALOG.find((entry) => entry.path === path);
}
