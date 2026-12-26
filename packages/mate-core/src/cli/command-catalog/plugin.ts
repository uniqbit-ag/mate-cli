import { commandGroup } from "./shared";
import type { CommandHelp } from "./types";

export const pluginCommands: readonly CommandHelp[] = [
  commandGroup("plugin", "Install plugins."),
  {
    path: "plugin install",
    summary: "Declare a plugin and install it",
    syntax: ["plugin install [--local | --user] <package>[@version]", "plugin install --user"],
    description: "Declare a plugin and install it; --user alone reinstalls the declared set.",
    args: [["<package>", "The npm package; default version: latest"]],
    options: [
      ["--local", "Only on this machine, without a trace in the companion"],
      ["--user", "For every registered companion on this machine"],
    ],
  },
];
