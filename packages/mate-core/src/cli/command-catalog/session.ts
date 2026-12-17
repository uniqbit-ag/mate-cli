import { runtimesWith } from "../../runtime/agent-runtimes";
import { commandGroup, JSON_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const sessionCommands: readonly CommandHelp[] = [
  commandGroup("session", "Session commands for editors and scripts."),
  {
    path: "session prepare",
    summary: "Prepare a wrapped repository for a session",
    syntax: ["session prepare --repo <dir> [options]"],
    description: "Prepare a wrapped repository for a session, without starting an agent.",
    options: [
      ["--repo <dir>", "The repository; required"],
      ["--sync", "Sync the companion with Git first"],
      JSON_OPTION,
    ],
  },
  {
    path: "session context",
    readsOwnOptions: true,
    summary: "Show the companion and policy of a folder",
    syntax: ["session context --repo <dir> [options]"],
    description: "Show the companion and policy of a folder. Changes nothing.",
    options: [["--repo <dir>", "The folder; required"], JSON_OPTION],
  },
  {
    path: "session list",
    syntax: ["session list --json"],
    description: "List the recorded sessions.",
    options: [JSON_OPTION],
  },
  {
    path: "session add",
    syntax: ["session add --runtime <agent> --id <id> --cwd <dir> --json"],
    description: "Record a session.",
    options: [
      [`--runtime <${runtimesWith("sessionList").join("|")}>`, "The agent; required"],
      ["--id <id>", "The session id; required"],
      ["--cwd <dir>", "The folder of the session; required"],
      ["--origin <origin>", "editor, managed or unmanaged; default: editor"],
      JSON_OPTION,
    ],
  },
  {
    path: "session remove",
    syntax: ["session remove <id> --json"],
    description: "Remove a session from the list.",
    args: [["<id>", "The session id"]],
    dashArgs: true,
    options: [JSON_OPTION],
  },
  {
    path: "session stop",
    syntax: ["session stop <id> --json"],
    description: "Stop a session.",
    args: [["<id>", "The session id"]],
    dashArgs: true,
    options: [JSON_OPTION],
  },
];
