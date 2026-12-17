import type { CommandHelp } from "./types";

export const updateCommands: readonly CommandHelp[] = [
  {
    path: "update",
    syntax: ["update [options]"],
    description: "Update mate, then run mate install.",
    options: [
      ["--check", "Only check; exits with 1 when an update exists"],
      ["--yes", "Skip the confirmation"],
    ],
  },
];
