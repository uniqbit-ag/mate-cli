import { commandGroup, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const workingCommands: readonly CommandHelp[] = [
  commandGroup("working", "Manage worktrees and this repository's link."),
  {
    path: "working worktree",
    summary: "Create worktrees for a Workset or a change",
    syntax: [
      "working worktree <workset-id> [options]",
      "working worktree --change <change> [options]",
    ],
    description: "Create a Git worktree in each repository of a Workset.",
    args: [["<workset-id>", "The Workset"]],
    options: [
      ["--change <change>", "Use the Workset of this change"],
      ["--enter", "Record the branch and say how to enter; needs --change"],
      ["--take-branch", "Move the branch out of the main checkout; needs --change"],
      ["--ticket <KEY>", "Put a Jira key into the branch name"],
      ["--no-install", "Skip the dependency install"],
      ["--companion <path>", "Use this linked companion, when the repository has several"],
      JSON_OPTION,
    ],
  },
  {
    path: "working worktree prune",
    summary: "Remove the worktrees of finished Worksets",
    syntax: ["working worktree prune [options]"],
    description: "Remove the worktrees of finished Worksets. Worktrees with open work stay.",
    options: [
      ["--companion <path>", "Use this linked companion, when the repository has several"],
      JSON_OPTION,
    ],
  },
  {
    path: "working link",
    summary: "Link this repository from a script",
    syntax: ["working link --companion <path> --yes"],
    description: "Link this repository from a script. By hand, use mate companion link.",
    options: [
      ["--companion <path>", "The companion to link; required"],
      ["--yes", "Link without questions; required"],
    ],
  },
  {
    path: "working cleanup",
    syntax: ["working cleanup"],
    description: "Remove mate's local files from this repository.",
    notes: ["Tracked files stay untouched. The next link or launch recreates what it needs."],
  },
];
