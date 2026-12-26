import { commandGroup, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const companionCommands: readonly CommandHelp[] = [
  commandGroup("companion", "Set up, link and maintain companions."),
  {
    path: "companion link",
    summary: "Connect this repository to a companion",
    syntax: ["companion link [options]"],
    description: "Connect this repository to a companion. Without options, mate asks.",
    options: [
      ["--companion <path>", "Link this companion, which must be on disk; needs --yes"],
      ["--yes", "Link without questions; needs --companion"],
    ],
  },
  {
    path: "companion setup",
    summary: "Create or reconfigure a companion",
    syntax: ["companion setup [options]"],
    description: "Create or reconfigure a companion. Without options, mate asks.",
    options: [
      ["--allowed-agent <agent>", "Allow an agent, such as claude", "repeatable"],
      ["--package-manager <name>", "Allow a package manager, such as bun", "repeatable"],
      ["--capability <name>", "Enable a capability, such as openspec", "repeatable"],
      ["--git-mode <auto|default>", "auto lets mate sync the companion with Git"],
    ],
    insteadOf: {
      "--openspec-schema":
        "Drop it: the schema is chosen per change, such as `--schema mate-minimal` when you create one.",
      "--ticket":
        'Set `branch.ticket` in .mate/config/workflow.yaml instead, which needs `engines.mate: ">=1.1.0-canary.6"` or later in framework.yaml; a saved openspec `ticket` still applies without it.',
    },
    notes: [
      "Any option skips the configuration picker.",
      "--capability keeps a saved openspec; deselect it in the picker to remove it.",
      "mate may still ask to initialize the folder or to choose a companion.",
    ],
  },
  {
    path: "companion list",
    summary: "List companions and their linked repositories",
    syntax: ["companion list [options]"],
    description: "List companions. In a companion, list its linked repositories.",
    options: [JSON_OPTION],
  },
  {
    path: "companion open",
    summary: "Open the workspace in your editor",
    syntax: ["companion open [options]"],
    description: "Prepare the workspace and open it in your editor.",
    options: [["--no-open", "Prepare the workspace only"], JSON_OPTION],
  },
  {
    path: "companion sync",
    summary: "Sync the companion with Git",
    syntax: ["companion sync"],
    description: "Sync the companion with its Git upstream.",
  },
  {
    path: "companion update",
    summary: "Update the companion's mate files",
    syntax: ["companion update [options]"],
    description: "Update the companion's mate files to the newest stable mate.",
    options: [["--yes", "Commit and push without asking"]],
  },
  {
    path: "companion tui",
    syntax: ["companion tui"],
    description: "Open a shell in the companion.",
  },
  {
    path: "companion register",
    syntax: ["companion register [path]"],
    description: "Register a companion folder on this machine.",
    args: [["[path]", "The companion folder; default: this folder"]],
  },
  {
    path: "companion prepare",
    summary: "Copy prebuilt dependencies into a companion",
    syntax: ["companion prepare --from <bundle> [path]"],
    description: "Copy prebuilt dependencies into a companion, without a package manager.",
    args: [["[path]", "The companion folder; default: this folder"]],
    options: [["--from <bundle>", "The fully installed bundle to copy; required"]],
  },
];
