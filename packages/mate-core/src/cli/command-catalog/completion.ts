import { COMPLETION_SHELLS } from "../completion/shells";
import { commandGroup } from "./shared";
import type { CommandHelp } from "./types";

const SHELLS = COMPLETION_SHELLS.join("|");

export const completionCommands: readonly CommandHelp[] = [
  commandGroup("completion", "Set up Tab completion for your shell."),
  {
    path: "completion install",
    summary: "Turn on Tab completion for a shell",
    syntax: [`completion install [${SHELLS}]`],
    description: "Turn on Tab completion for new sessions of a shell.",
    args: [[`[${SHELLS}]`, "The shell; default: your login shell"]],
  },
  {
    path: "completion uninstall",
    summary: "Turn off Tab completion for a shell",
    syntax: [`completion uninstall [${SHELLS}]`],
    description: "Remove what mate completion install added.",
    args: [[`[${SHELLS}]`, "The shell; default: your login shell"]],
  },
  {
    path: "completion print",
    summary: "Print the completion script of a shell",
    syntax: [`completion print <${SHELLS}>`],
    description: "Print the completion script of a shell, to load it yourself.",
    args: [[`<${SHELLS}>`, "The shell"]],
  },
];
