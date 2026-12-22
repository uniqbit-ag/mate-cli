import { commandGroup, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const hubCommands: readonly CommandHelp[] = [
  commandGroup("hub", "Manage a companion hub."),
  {
    path: "hub init",
    syntax: ["hub init [folder]"],
    description: "Create a hub.",
    args: [["[folder]", "The hub folder; default: this folder"]],
  },
  {
    path: "hub add",
    syntax: ["hub add [source] [options]"],
    description: "Add a companion to the hub.",
    args: [["[source]", "A folder or a Git URL; without it, mate asks"]],
    options: [
      ["--id <id>", "The name in the hub"],
      ["--path <path>", "The folder in the hub"],
      ["--ref <ref>", "The Git branch or tag, for a Git URL"],
    ],
  },
  {
    path: "hub sync",
    syntax: ["hub sync [options]"],
    description: "Sync the companions and plugins of the hub.",
    options: [JSON_OPTION],
  },
];
