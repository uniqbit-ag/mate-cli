import type { CommandHelp } from "./types";

export const mcpCommands: readonly CommandHelp[] = [
  {
    path: "mcp",
    summary: "Moved to the mate-mcp command of @uniqbit/mate-mcp",
    readsOwnOptions: true,
    syntax: ["mcp serve"],
    description: "Starts no server: the MCP server ships as its own package, @uniqbit/mate-mcp.",
    args: [["serve", "Print how to install and run mate-mcp"]],
  },
];
