import { FRAMEWORK_NAME } from "../../../framework";

export const MCP_MOVED_MESSAGE = [
  `${FRAMEWORK_NAME} mcp serve: the MCP server ships as its own package.`,
  "Install it and run it as mate-mcp:",
  "  npm install -g @uniqbit/mate-mcp",
  "  mate-mcp serve [--config <path>]",
].join("\n");

/** Runs no server: points `mate mcp …` to the `mate-mcp` command of `@uniqbit/mate-mcp`. */
export function runMcpCommand(): void {
  process.stderr.write(`${MCP_MOVED_MESSAGE}\n`);
  process.exitCode = 1;
}
