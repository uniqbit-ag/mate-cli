import { randomUUID } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import {
  isLoopbackHostname,
  normalizeAuthority,
  normalizeOrigin,
  readBearer,
} from "@uniqbit/mate-core/mcp-host";
import { matchClient, type McpClient } from "./clients";
import type { McpHttpServerConfig } from "./config";
import type { Redactor } from "./redact";
import { GraphRegistry } from "./graph/registry";
import { createMcpServer, redactingTransport, stderrLog } from "./server";
import type { McpSources } from "./sources";

/**
 * The HTTP transport of `mate-mcp serve`: MCP Streamable HTTP at `/mcp`.
 * Every request passes the Host check, the Origin check and the bearer check,
 * in that order, before the SDK transport sees it. Each session gets its own
 * `McpServer`, bound to the scope of the client that opened it, and answers
 * only that client.
 */

export const MCP_PATH = "/mcp";
/** Largest request body accepted; MCP messages from a client are small. */
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const SESSION_HEADER = "mcp-session-id";
/**
 * Open sessions one client may hold. A client that drops a session without
 * `DELETE` leaves it open, so past the cap its least recently used one is closed.
 */
export const MAX_SESSIONS_PER_CLIENT = 16;

export interface McpHttpOptions {
  server: McpHttpServerConfig;
  clients: readonly McpClient[];
  redact?: Redactor;
  /** Writes one diagnostic line; stderr by default. */
  log?: (message: string) => void;
  /** Open sessions per client; {@link MAX_SESSIONS_PER_CLIENT} by default. */
  maxSessionsPerClient?: number;
}

export interface McpHttpHandle {
  /** `http://<host>:<port>/mcp`, with the port actually bound. */
  url: string;
  port: number;
  stop(): Promise<void>;
}

interface Session {
  client: McpClient;
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer;
  /** Order of the last request that reached the session; higher is more recent. */
  lastUsed: number;
}

function bracketed(hostname: string): string {
  return hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
}

/** A JSON-RPC error body, as the SDK's own transport answers. */
function jsonRpcError(status: number, code: number, message: string, headers?: HeadersInit) {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, ...(headers ? { headers } : {}) },
  );
}

/** The same answer the SDK gives a session it does not know. */
const sessionNotFound = () => jsonRpcError(404, -32001, "Session not found");
const forbidden = () => jsonRpcError(403, -32000, "Forbidden");
/** Names no client: the body is the same for a missing and a wrong token. */
const unauthorized = () =>
  jsonRpcError(401, -32001, "Unauthorized", { "WWW-Authenticate": "Bearer" });

export const PLAINTEXT_WARNING =
  "serving plain HTTP on a non-loopback address: bearer tokens and content cross the network unencrypted; terminate TLS in a reverse proxy in front of this server";

/** What `serve` warns about at start for this bind address. */
export function startupWarnings(host: string): string[] {
  return isLoopbackHostname(host) ? [] : [PLAINTEXT_WARNING];
}

/** Binds and serves until `stop`. Throws when the address cannot be bound. */
export function startMcpHttpServer(sources: McpSources, options: McpHttpOptions): McpHttpHandle {
  const redact = options.redact ?? ((text: string) => text);
  const log = options.log ?? stderrLog(redact);
  const { host } = options.server;
  const sessions = new Map<string, Session>();
  const maxSessions = options.maxSessionsPerClient ?? MAX_SESSIONS_PER_CLIENT;
  // A counter, not a clock: requests in the same millisecond still order.
  let uses = 0;
  const allowedOrigins = new Set(options.server.allowedOrigins);
  // One registry for every session, so each graph loads once per process.
  const graphs = new GraphRegistry();

  let acceptedHosts = new Set<string>();
  const hostAccepted = (request: Request): boolean => {
    const authority = normalizeAuthority(request.headers.get("host") ?? "");
    return authority !== null && acceptedHosts.has(authority);
  };
  const originAccepted = (request: Request): boolean => {
    const origin = request.headers.get("origin");
    if (origin === null) return true;
    const normalized = normalizeOrigin(origin);
    return normalized !== null && allowedOrigins.has(normalized);
  };

  /** Closes the client's least recently used sessions until a new one fits under the cap. */
  const evictLeastRecentlyUsed = (client: McpClient): void => {
    const own = [...sessions.entries()]
      .filter(([, session]) => session.client === client)
      .toSorted(([, a], [, b]) => a.lastUsed - b.lastUsed);
    for (const [sessionId, session] of own.slice(0, Math.max(0, own.length - maxSessions + 1))) {
      sessions.delete(sessionId);
      void session.server.close().catch(() => {});
    }
  };

  const openSession = async (client: McpClient): Promise<Session> => {
    const server = createMcpServer(sources, log, client.scope, graphs);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (sessionId) => {
        evictLeastRecentlyUsed(client);
        sessions.set(sessionId, session);
      },
      // A client ends its session with DELETE, after which the SDK closes the transport.
      onsessionclosed: (sessionId) => {
        sessions.delete(sessionId);
      },
    });
    const session: Session = { client, transport, server, lastUsed: ++uses };
    await server.connect(redactingTransport(transport, redact));
    return session;
  };

  const handle = async (request: Request): Promise<Response> => {
    if (!hostAccepted(request) || !originAccepted(request)) return forbidden();
    if (new URL(request.url).pathname !== MCP_PATH) {
      return new Response("Not Found", { status: 404 });
    }
    const client = matchClient(options.clients, readBearer(request));
    if (!client) return unauthorized();

    const sessionId = request.headers.get(SESSION_HEADER);
    if (sessionId !== null) {
      const session = sessions.get(sessionId);
      // A session answers only the client that opened it; any other is told it does not exist.
      if (!session || session.client !== client) return sessionNotFound();
      session.lastUsed = ++uses;
      return session.transport.handleRequest(request);
    }

    if (request.method !== "POST") {
      return jsonRpcError(400, -32000, "Bad Request: No valid session ID provided");
    }
    // A fresh session; the SDK refuses anything but `initialize` on it, and then it is dropped.
    const session = await openSession(client);
    const response = await session.transport.handleRequest(request);
    if (!session.transport.sessionId) await session.server.close();
    return response;
  };

  const server = Bun.serve({
    hostname: host,
    port: options.server.port,
    // Server-sent event streams stay open between messages; the SDK sends keep-alives.
    idleTimeout: 0,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    async fetch(request) {
      try {
        return await handle(request);
      } catch (error) {
        log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
        return jsonRpcError(500, -32603, "Internal error");
      }
    },
  });
  const port = server.port!;

  acceptedHosts = new Set(options.server.allowedHosts);
  const boundNames = isLoopbackHostname(host)
    ? ["localhost", "127.0.0.1", "[::1]", bracketed(host)]
    : [bracketed(host)];
  for (const name of boundNames) {
    const authority = normalizeAuthority(`${name}:${port}`);
    if (authority) acceptedHosts.add(authority);
  }

  for (const warning of startupWarnings(host)) log(warning);
  const url = `http://${bracketed(host)}:${port}${MCP_PATH}`;
  log(
    `serving ${sources.companions.length} companion(s) and ${sources.repositories.length} repository(ies) to ${options.clients.length} client(s) over http at ${url}`,
  );

  return {
    url,
    port,
    stop: async () => {
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(open.map((session) => session.server.close()));
      await server.stop(true);
    },
  };
}

const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Serves until the first SIGINT or SIGTERM, then closes every session and the listener. */
export async function serveHttp(sources: McpSources, options: McpHttpOptions): Promise<void> {
  const handle = startMcpHttpServer(sources, options);
  await new Promise<void>((resolve) => {
    const stop = () => {
      for (const signal of INTERRUPT_SIGNALS) process.off(signal, stop);
      void handle.stop().then(resolve, resolve);
    };
    for (const signal of INTERRUPT_SIGNALS) process.on(signal, stop);
  });
}

/** Why the listener could not bind, naming the address and the error code only. */
export function bindFailure(server: McpHttpServerConfig, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return `cannot listen on ${bracketed(server.host)}:${server.port}${code ? ` (${code})` : ""}`;
}
