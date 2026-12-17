import { commandGroup } from "./shared";
import type { CommandHelp } from "./types";

export const pluginCommands: readonly CommandHelp[] = [
  commandGroup("plugin", "Install plugins."),
  {
    path: "plugin install",
    summary: "Declare a plugin and install it",
    syntax: ["plugin install <package>[@version] [options]"],
    description: "Declare a plugin in the companion and install it.",
    args: [["<package>", "The npm package; default version: latest"]],
    options: [["--local", "Only on this machine, without a trace in the companion"]],
  },
];
