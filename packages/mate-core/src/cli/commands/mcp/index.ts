import { print } from "../../print";

/** Runs no server: points `mate mcp …` to the `mate-mcp` command of `@uniqbit/mate-mcp`. */
export function runMcpCommand(): void {
  print.error(
    "mcp serve: the MCP server ships as its own package.",
    [
      "Install it and run it as mate-mcp:",
      "  npm install -g @uniqbit/mate-mcp",
      "  mate-mcp serve [--config <path>]",
    ].join("\n"),
  );
  process.exitCode = 1;
}
