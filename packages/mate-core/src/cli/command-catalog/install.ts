import type { CommandHelp } from "./types";

export const installCommands: readonly CommandHelp[] = [
  {
    path: "install",
    syntax: ["install [options]"],
    description: "Install and check what mate needs.",
    options: [
      ["--yes", "Skip the confirmation; needed without a terminal"],
      ["--with <capability>", "Also install a tool the companion recommends", "repeatable"],
      ["--without <capability>", "Decline a recommended tool", "repeatable"],
      ["--frozen-plugins", "Install plugins exactly from the lockfiles; ignore local plugins"],
    ],
  },
];
