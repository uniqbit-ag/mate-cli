import type { CommandHelp } from "./types";

export const wrapCommands: readonly CommandHelp[] = [
  {
    path: "wrap",
    syntax: ["wrap [options]"],
    description: "Let sessions you start yourself use the companion.",
    options: [["--companion <path>", "Use this linked companion, when the repository has several"]],
    notes: ["mate claude and the other launch commands wrap the repository themselves."],
  },
];
