import type { CommandHelp, HelpRow } from "./types";

export const JSON_OPTION: HelpRow = ["--json", "Print JSON"];

export const COMPANION_OPTION: HelpRow = [
  "--companion <path>",
  "Use this linked companion for this command only",
];

/** The entry of a command that only has subcommands. */
export function commandGroup(path: string, description: string): CommandHelp {
  return { path, syntax: [`${path} <command>`], description, group: true };
}
