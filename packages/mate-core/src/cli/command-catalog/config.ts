import type { CommandHelp } from "./types";

export const configCommands: readonly CommandHelp[] = [
  {
    path: "config",
    syntax: ["config [options]"],
    description: "Open the global configuration folder.",
    options: [["--vscode", "Open it in VS Code"]],
  },
];
