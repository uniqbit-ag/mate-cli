import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

import { secretPolicyOf, ToolRefusal } from "./guards";
import type { RepositoryScope } from "./repository-files";
import type { GraphRegistry } from "./graph/registry";
import type { SourceView } from "./scope";
import type { ForgeSource } from "./forge-source";
import type { CompanionSource, RepositorySource } from "./sources";

/** What every tool is marked with: none of them writes, deletes or reaches beyond this machine. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export interface ToolContext {
  /** The sources this session's client may see; the whole config over stdio. */
  sources: SourceView;
  /** Writes one diagnostic line to stderr, never stdout. */
  log: (message: string) => void;
  /** The graphs loaded in this process, shared by every session. */
  graphs: GraphRegistry;
}

export function companionOf(context: ToolContext, id: string): CompanionSource {
  const companion = context.sources.companion(id);
  if (!companion) throw new ToolRefusal(`unknown companion "${id}"`);
  refuseWithheld(`companion "${id}"`, companion.forge);
  return companion;
}

export function repositoryOf(context: ToolContext, repository: string): RepositorySource {
  const found = context.sources.repository(repository);
  if (!found) throw new ToolRefusal(`unknown repository "${repository}"`);
  refuseWithheld(`repository "${repository}"`, found.forge);
  return found;
}

export function refuseWithheld(what: string, forge: ForgeSource | undefined): void {
  if (forge?.current().withheld) {
    throw new ToolRefusal(`${what}: withheld, the forge refused the latest fetch`);
  }
}

/** The commit a forge source serves, and why it may be old, for answers. */
export function forgeStatus(forge: ForgeSource | undefined): Record<string, string> {
  if (!forge) return {};
  const reading = forge.current();
  if (reading.withheld) return { status: "withheld: the forge refused the latest fetch" };
  return {
    commit: reading.commit,
    ...(reading.stale
      ? { status: "stale: the latest sync failed, an earlier commit is served" }
      : {}),
  };
}

/** The repository as the guarded file access sees it, under its owning companion's secret policy. */
export function repositoryScope(context: ToolContext, source: RepositorySource): RepositoryScope {
  const owner = context.sources.policyOwner(source);
  const reading = source.forge?.current();
  return {
    root: reading?.root ?? source.root,
    ...(source.areas ? { areas: source.areas } : {}),
    ...(source.bare ? { bare: true } : {}),
    ...(reading ? { commit: reading.commit } : {}),
    policy: secretPolicyOf(owner.root),
  };
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

export function jsonResult(value: unknown): CallToolResult {
  return textResult(JSON.stringify(value, null, 2));
}

/**
 * Runs a tool body: a refusal becomes a tool error naming what is at fault;
 * any other failure is logged and reaches the client without its message,
 * which can name host paths or a command's output.
 */
export async function runTool(
  context: ToolContext,
  name: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof ToolRefusal) {
      return { isError: true, content: [{ type: "text", text: `${name}: ${error.message}` }] };
    }
    context.log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    return {
      isError: true,
      content: [{ type: "text", text: `${name}: failed, the server log names the cause` }],
    };
  }
}
