import { managedRuntimes } from "../../runtime/agent-runtimes";
import { runtimeName } from "./launch";
import type { HelpRow } from "./types";

/**
 * `mate help` in order; plugin and service commands join the last group. The VS Code extension
 * reads `--no-open` and `--json` on the `companion open` line before it prepares a workspace.
 */
export const OVERVIEW: readonly { title: string; rows: readonly HelpRow[] }[] = [
  {
    title: "Start",
    rows: [
      ["install", "Install and check what mate needs"],
      ["companion setup", "Set up a companion"],
      ["companion link", "Connect this repository to a companion"],
      ...managedRuntimes().map((runtime): HelpRow => [
        runtime,
        `Start ${runtimeName(runtime)} with the companion`,
      ]),
    ],
  },
  {
    title: "Work",
    rows: [
      ["companion open", "Open the workspace in your editor [--no-open] [--json]"],
      ["companion sync", "Sync the companion with Git"],
      ["working", "Manage worktrees and this repository's link"],
      ["wrap", "Let sessions you start yourself use the companion"],
      ["unwrap", "Undo mate wrap"],
      ["artifact", "Submit and publish changes"],
      ["workflow", "Show and record the steps of a change"],
    ],
  },
  {
    title: "Inspect",
    rows: [
      ["doctor", "Check this setup"],
      ["studio", "Open the browser view"],
      ["report", "Show token usage and cost"],
      ["friction", "Record and list problems with mate"],
      ["triage", "Hand a mate problem to your agent"],
      ["companion list", "List companions and their linked repositories"],
    ],
  },
  {
    title: "Maintain",
    rows: [
      ["update", "Update mate"],
      ["companion update", "Update the companion's mate files"],
      ["config", "Open the global configuration folder"],
      ["plugin", "Install a plugin"],
      ["vscode", "Install the editor extension"],
      ["completion", "Set up Tab completion for your shell"],
      ["hub", "Manage a companion hub"],
      ["session", "Session commands for editors and scripts"],
    ],
  },
  { title: "Capabilities", rows: [["cap openspec", "Run OpenSpec for the companion"]] },
];
