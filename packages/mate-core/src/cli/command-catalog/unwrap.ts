import type { CommandHelp } from "./types";

export const unwrapCommands: readonly CommandHelp[] = [
  {
    path: "unwrap",
    summary: "Undo mate wrap",
    syntax: ["unwrap"],
    description: "Undo mate wrap. The link to the companion stays.",
    notes: ["The next launch, such as mate claude, wraps the repository again."],
  },
];
