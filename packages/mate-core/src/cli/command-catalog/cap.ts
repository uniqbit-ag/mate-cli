import type { CommandHelp } from "./types";

export const capCommands: readonly CommandHelp[] = [
  {
    path: "cap",
    syntax: ["cap <capability> <command> [args...]"],
    description: "Run a tool of a capability for the companion.",
    group: true,
    notes: ["Run mate cap openspec --help for the OpenSpec help."],
  },
  {
    path: "cap openspec",
    readsOwnOptions: true,
    syntax: ["cap openspec <command> [args...]"],
    description: "Run OpenSpec for the companion.",
    args: [["<command> [args...]", "The OpenSpec command and its arguments"]],
    notes: ["Run mate cap openspec --help for the OpenSpec help."],
  },
];
