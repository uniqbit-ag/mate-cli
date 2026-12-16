import { commandGroup } from "./shared";
import type { CommandHelp } from "./types";

export const vscodeCommands: readonly CommandHelp[] = [
  commandGroup("vscode", "Install the editor extension."),
  {
    path: "vscode setup",
    syntax: ["vscode setup [options]"],
    description: "Install the mate extension into VS Code and Cursor.",
    options: [
      ["--editor <code|cursor>", "Only into this editor"],
      ["--vsix <path>", "Install this file instead of downloading"],
      ["--if-installed", "Only into editors that already have the extension"],
    ],
  },
];
