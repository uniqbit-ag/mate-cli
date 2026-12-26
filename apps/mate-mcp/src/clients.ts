import { tokensEqual } from "@uniqbit/mate-core/mcp-host";
import type { SourceScope } from "./scope";

export interface McpClient {
  name: string;
  token: string;
  scope: SourceScope;
}

/**
 * The client whose token equals `bearer`, or undefined. Every client is
 * compared in constant time and the loop never stops early, so the time taken
 * does not tell which client, if any, matched.
 */
export function matchClient(
  clients: readonly McpClient[],
  bearer: string | null,
): McpClient | undefined {
  if (bearer === null) return undefined;
  let matched: McpClient | undefined;
  for (const client of clients) {
    if (tokensEqual(bearer, client.token) && matched === undefined) matched = client;
  }
  return matched;
}
