import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { version } from "../package.json";
import { GraphRegistry } from "./graph/registry";
import { registerGraphTools } from "./graph/tools";
import { redactDeep, type Redactor } from "./redact";
import { fullView, scopedView, type SourceScope } from "./scope";
import type { McpSources } from "./sources";
import type { ToolContext } from "./tool-context";
import { registerCompanionTools } from "./tools-companion";
import { registerRepositoryTools } from "./tools-repository";

/**
 * Sent on `initialize`. Fixed by Mate and free of any companion or repository
 * text, so it cannot carry instructions injected through their content.
 */
export const SERVER_INSTRUCTIONS = [
  "Read-only access to Mate Companion Repositories and the Working Repositories they link.",
  "Recommended order:",
  "1. list_sources: the companions and repositories this server serves.",
  "2. resolve_context: the domain context for a repository and Area, before reading specs or code. read_context_map returns a map on its own.",
  "3. list_specs, read_spec, list_changes, read_change, search_companion: the specs and active changes of a companion.",
  "4. graph_status, then find_symbol, callers, callees, implementations, file_dependencies and module_overview, when the repository has a code graph: locate code by structure before reading it. Graph answers name their freshness; confirm a stale or unknown one with read_file.",
  "5. search_code, then read_file (list_files to browse): the code of a Working Repository, last.",
  "Only Git-tracked files are visible in a repository. Secret files and content in which the secret scan finds a secret are always refused.",
].join("\n");

const unchanged: Redactor = (text) => text;

/** The stderr logger, every line redacted before it is written. */
export function stderrLog(redact: Redactor = unchanged): (message: string) => void {
  return (message) => process.stderr.write(redact(`mate-mcp: ${message}\n`));
}

/**
 * `transport` with every outgoing message redacted, so no tool result, tool
 * error or SDK message carries a forge token, whoever wrote its text.
 */
export function redactingTransport<T extends Transport>(transport: T, redact: Redactor): T {
  const send = transport.send.bind(transport);
  transport.send = (message, options) => send(redactDeep(message, redact), options);
  return transport;
}

/**
 * The server with every tool registered, not yet connected to a transport.
 * With `scope`, every tool sees only the sources it names; without, all.
 * `graphs` is shared by every server of one process, so a graph loads once.
 */
export function createMcpServer(
  sources: McpSources,
  log: (message: string) => void = stderrLog(),
  scope?: SourceScope,
  graphs: GraphRegistry = new GraphRegistry(),
): McpServer {
  const server = new McpServer(
    { name: "mate-mcp", version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const context: ToolContext = {
    sources: scope ? scopedView(sources, scope) : fullView(sources),
    log,
    graphs,
  };
  registerCompanionTools(server, context);
  registerRepositoryTools(server, context);
  registerGraphTools(server, context);
  return server;
}

/**
 * Serves over stdin and stdout until the client closes stdin. Logs go to
 * stderr only. The server is not closed on end of input: answers still in
 * flight are written, then the process exits with nothing left to do.
 */
export async function serveStdio(sources: McpSources, redact: Redactor = unchanged): Promise<void> {
  const log = stderrLog(redact);
  const server = createMcpServer(sources, log);
  const finished = new Promise<void>((resolve) => {
    process.stdin.once("end", () => resolve());
    process.stdin.once("close", () => resolve());
  });
  await server.connect(redactingTransport(new StdioServerTransport(), redact));
  log(
    `serving ${sources.companions.length} companion(s) and ${sources.repositories.length} repository(ies) over stdio`,
  );
  await finished;
}
