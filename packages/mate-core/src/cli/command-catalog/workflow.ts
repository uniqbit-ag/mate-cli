import { commandGroup, COMPANION_OPTION, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const workflowCommands: readonly CommandHelp[] = [
  commandGroup("workflow", "Show and record the steps of a change."),
  {
    path: "workflow next",
    syntax: ["workflow next <change> [options]"],
    description: "Show where a change stands and what comes next.",
    args: [["<change>", "The change"]],
    refusesExtraArgs: true,
    options: [
      ["--after <skill>", "Show what comes after this step"],
      COMPANION_OPTION,
      JSON_OPTION,
    ],
  },
  {
    path: "workflow steps",
    summary: "Show the steps of a stage",
    syntax: ["workflow steps <stage> [options]"],
    description: "Show the steps of a stage and the next stage.",
    args: [["<stage>", "The stage, such as apply"]],
    refusesExtraArgs: true,
    options: [["--workflow <name>", "Use this Delivery Path"], COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "workflow done",
    summary: "Record a finished step",
    syntax: ["workflow done <skill> [<change>] [options]"],
    description: "Record a finished step and show what comes next.",
    args: [
      ["<skill>", "The skill that finished"],
      ["<change>", "The change; leave it out before one exists"],
    ],
    refusesExtraArgs: true,
    options: [["--workflow <name>", "Use this Delivery Path"], COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "workflow list",
    summary: "List the companion's Delivery Paths",
    syntax: ["workflow list [options]"],
    description: "List the companion's Delivery Paths and their stages.",
    options: [COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "workflow branch",
    syntax: ["workflow branch [<branch>] [options]"],
    description: "Show the changes a branch delivers.",
    args: [["<branch>", "The branch; default: the current one"]],
    refusesExtraArgs: true,
    options: [COMPANION_OPTION, JSON_OPTION],
  },
  {
    path: "workflow trust",
    summary: "Approve the commands the workflow runs",
    syntax: ["workflow trust [options]"],
    description: "Approve the commands the companion's workflow runs.",
    options: [COMPANION_OPTION, ["--json", "Print JSON and approve nothing"]],
  },
];
