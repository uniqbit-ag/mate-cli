import type { CommandHelp, OptionRow } from "./types";

export const JSON_OPTION: OptionRow = ["--json", "Print JSON"];

export const COMPANION_OPTION: OptionRow = [
  "--companion <path>",
  "Use this linked companion for this command only",
];

/** For a command in a repository that may be linked to several companions. */
export const LINKED_COMPANION_OPTION: OptionRow = [
  "--companion <path>",
  "Use this linked companion, when the repository has several",
];

/** The entry of a command that only has subcommands. */
export function commandGroup(path: string, description: string): CommandHelp {
  return { path, syntax: [`${path} <command>`], description, group: true };
}
