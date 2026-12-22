import { resolveMcpServers } from "../../../lib/mcp-manager/resolve";
import { parseHeaderRef, type ResolvedMcpServer } from "../../../lib/mcp-manager/types";
import type { CapabilityPlugin, McpServerDescriptor } from "../plugin";

export const MCP_MANAGER_PLUGIN_ID = "mcp-manager";

export const MCP_SERVER_RENAME_HINT =
  "rename it under servers in mcp.yaml, or under mcpManager.servers in framework.yaml where it is not moved yet.";

/** A validated declared server as a descriptor holding references only. */
export function toMcpServerDescriptor({ name, server }: ResolvedMcpServer): McpServerDescriptor {
  const envRefs = server.env?.length ? { envRefs: server.env } : {};
  if ("command" in server) {
    return {
      name,
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      ...envRefs,
    };
  }
  const headerRefs = Object.entries(server.headers ?? {}).flatMap(([header, value]) => {
    const ref = parseHeaderRef(value);
    return ref ? [[header, ref] as const] : [];
  });
  return {
    name,
    url: server.url,
    transport: server.transport ?? "http",
    ...envRefs,
    ...(headerRefs.length > 0 ? { headerRefs: Object.fromEntries(headerRefs) } : {}),
  };
}

export function createMcpManagerPlugin(): CapabilityPlugin {
  return {
    id: MCP_MANAGER_PLUGIN_ID,
    kind: "capability",
    label: "MCP Manager",
    description: "MCP servers the companion declares in mcp.yaml.",
    defaultSelected: false,
    selectable: false,
    isEnabled: (config) => config.mcpManager !== undefined,
    getInstallRequirements: () => [],
    async apply(ctx) {
      const servers = resolveMcpServers(ctx.config, null);
      if (servers.length === 0) return;
      const owners = (await ctx.mcp?.owners?.()) ?? new Map<string, string>();
      const declared = Object.keys(ctx.config.mcpManager?.servers ?? {});
      const clashes = declared.flatMap((name) => {
        const owner = owners.get(name);
        return owner ? [`"${name}" (also registered by the "${owner}" Capability)`] : [];
      });
      if (clashes.length > 0) {
        const reason = `${MCP_MANAGER_PLUGIN_ID}: error: the companion declares MCP server ${clashes.join(", ")}; ${MCP_SERVER_RENAME_HINT} No declared MCP server was rendered.`;
        if (ctx.mcp?.withhold) {
          ctx.mcp.withhold(reason);
          return;
        }
        throw new Error(reason);
      }
      for (const server of servers) {
        await ctx.mcp?.register(toMcpServerDescriptor(server));
      }
    },
    async teardown() {},
  };
}
