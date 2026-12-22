import { LINKED_COMPANION_OPTION } from "./shared";
import type { CommandHelp } from "./types";

export const wrapCommands: readonly CommandHelp[] = [
  {
    path: "wrap",
    syntax: ["wrap [options]"],
    description: "Let sessions you start yourself use the companion.",
    options: [LINKED_COMPANION_OPTION],
    notes: ["mate claude and the other launch commands wrap the repository themselves."],
  },
];
