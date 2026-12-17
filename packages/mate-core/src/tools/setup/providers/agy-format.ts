import fs from "node:fs/promises";
import path from "node:path";

import { AGY_GUARDED_TOOLS } from "../../../runtime/agy-tools";
import { runtimeAgyGuardEntry } from "../../../runtime/runtime-directory";
import {
  AGY_HOOKS_DOCUMENT,
  AGY_MCP_DOCUMENT,
  renderedDocument,
  type RenderedRuntimeDocuments,
} from "../../../runtime/runtime-document-manifest";
import { writeAtomic } from "../../../runtime/write-atomic";
import type { CapabilityContributionInput, McpServerDescriptor, SetupContext } from "../plugin";
import { isLegacyRetiredClaudeMcpEntry } from "../retired-capabilities";

/**
 * Antigravity CLI's Runtime Surface: the only module that reads or writes its
 * workspace `hooks.json` and `mcp_config.json`.
 */

/** The hook name Mate owns in `.agents/hooks.json`; every other hook stays the user's. */
const AGY_MATE_HOOK = "mate";

/** `agy`'s default hook timeout, written so a slower default never applies. */
const AGY_GUARD_TIMEOUT_SECONDS = 30;

/** POSIX single quotes, so no character of the path is expanded by a shell. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The `PreToolUse` hook that runs Mate's guard on `agy`'s shell and file tools. */
function renderAgyHook(guardEntry: string = runtimeAgyGuardEntry()): Record<string, unknown> {
  return {
    enabled: true,
    PreToolUse: [
      {
        matcher: `^(${AGY_GUARDED_TOOLS.join("|")})$`,
        hooks: [
          {
            type: "command",
            command: `node ${shellQuote(guardEntry)}`,
            timeout: AGY_GUARD_TIMEOUT_SECONDS,
          },
        ],
      },
    ],
  };
}

/** One server as `agy` declares it, or the variables that keep it out. */
export function toAgyMcpEntry(
  descriptor: McpServerDescriptor,
): { entry: Record<string, unknown> } | { unexpandable: string[] } | { invalid: string } {
  const unexpandable = [
    ...(descriptor.envRefs ?? []),
    ...Object.values(descriptor.headerRefs ?? {}).map((ref) => ref.variable),
  ];
  if (unexpandable.length > 0) return { unexpandable };
  if (descriptor.url) return { entry: { serverUrl: descriptor.url } };
  if (!descriptor.command) return { invalid: "it declares neither a command nor a URL" };
  return {
    entry: {
      command: descriptor.command ?? "",
      args: [...(descriptor.args ?? [])],
      ...(descriptor.env && Object.keys(descriptor.env).length > 0
        ? { env: { ...descriptor.env } }
        : {}),
    },
  };
}

function withheldWarning(name: string, variables: string[]): string {
  return `Antigravity CLI cannot expand variables, so MCP server "${name}" (needs ${variables.join(", ")}) is not rendered for agy; add it with \`agy mcp add\` if you need it.`;
}

/** The enabled Capabilities' servers `agy` can declare, and a warning per withheld one. */
export function renderAgyMcpServers(inputs: readonly CapabilityContributionInput[]): {
  entries: Record<string, unknown>;
  warnings: string[];
} {
  const entries: Record<string, unknown> = {};
  const warnings: string[] = [];
  for (const input of inputs) {
    if (!input.enabled) continue;
    for (const descriptor of input.contributions.mcpServers ?? []) {
      const rendered = toAgyMcpEntry(descriptor);
      if ("entry" in rendered) entries[descriptor.name] = rendered.entry;
      else if ("unexpandable" in rendered) {
        warnings.push(withheldWarning(descriptor.name, rendered.unexpandable));
      } else {
        warnings.push(
          `MCP server "${descriptor.name}" is not rendered for agy: ${rendered.invalid}.`,
        );
      }
    }
  }
  return { entries, warnings };
}

/** The working target's `agy` documents, rendered as values for the Projection Root. */
export async function renderAgyWorkingDocuments(
  _ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<RenderedRuntimeDocuments> {
  const { entries, warnings } = renderAgyMcpServers(inputs);
  return {
    documents: [
      ...renderedDocument(AGY_HOOKS_DOCUMENT, [
        { at: [AGY_MATE_HOOK], kind: "value", value: renderAgyHook() },
      ]),
      ...renderedDocument(AGY_MCP_DOCUMENT, [{ at: ["mcpServers"], kind: "map", entries }]),
    ],
    warnings,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The parsed object; absent reads as `null`, unparseable throws naming the file. */
async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${filePath} is not valid JSON; fix or remove it so mate can update it.`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath} is not a JSON object.`);
  return parsed;
}

/** Writes `next`, or deletes the file when Mate's change left it empty. Never creates an empty file. */
async function writeJsonObject(
  filePath: string,
  previous: Record<string, unknown> | null,
  next: Record<string, unknown>,
): Promise<void> {
  if (JSON.stringify(previous) === JSON.stringify(next)) return;
  if (Object.keys(next).length === 0) {
    if (previous !== null) await fs.rm(filePath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
}

function companionAgyHooksPath(companionPath: string): string {
  return path.join(companionPath, ...AGY_HOOKS_DOCUMENT.split("/"));
}

function companionAgyMcpPath(companionPath: string): string {
  return path.join(companionPath, ...AGY_MCP_DOCUMENT.split("/"));
}

/** Sets or removes Mate's hook in the companion's `.agents/hooks.json`. */
export async function reconcileCompanionAgyHook(
  companionPath: string,
  active: boolean,
): Promise<void> {
  const filePath = companionAgyHooksPath(companionPath);
  const previous = await readJsonObject(filePath);
  if (!previous && !active) return;
  const next = { ...previous };
  if (active) next[AGY_MATE_HOOK] = renderAgyHook();
  else delete next[AGY_MATE_HOOK];
  await writeJsonObject(filePath, previous, next);
}

/**
 * Sets one server under `mcpServers`, or removes it with `entry: null`; other keys stay.
 * Resolves `false` when a removal finds no such server.
 */
export async function updateCompanionAgyMcpServer(
  companionPath: string,
  name: string,
  entry: Record<string, unknown> | null,
): Promise<boolean> {
  const filePath = companionAgyMcpPath(companionPath);
  const previous = await readJsonObject(filePath);
  if (!previous && entry === null) return false;
  const servers = isRecord(previous?.mcpServers) ? { ...previous.mcpServers } : {};
  const present = Object.hasOwn(servers, name);
  if (entry) servers[name] = entry;
  else delete servers[name];
  const next: Record<string, unknown> = { ...previous };
  if (Object.keys(servers).length > 0) next.mcpServers = servers;
  else delete next.mcpServers;
  await writeJsonObject(filePath, previous, next);
  return entry !== null || present;
}

export async function removeLegacyRetiredCompanionAgyMcpServers(
  companionPath: string,
  declared: ReadonlySet<string>,
): Promise<void> {
  const filePath = companionAgyMcpPath(companionPath);
  const previous = await readJsonObject(filePath);
  if (!previous || !isRecord(previous.mcpServers)) return;
  const servers = Object.fromEntries(
    Object.entries(previous.mcpServers).filter(
      ([name, entry]) => !isLegacyRetiredClaudeMcpEntry(name, entry, declared),
    ),
  );
  const next: Record<string, unknown> = { ...previous };
  if (Object.keys(servers).length > 0) next.mcpServers = servers;
  else delete next.mcpServers;
  await writeJsonObject(filePath, previous, next);
}

/**
 * The companion target's MCP servers: enabled inputs set theirs, disabled
 * inputs remove theirs, and a server `agy` cannot express is removed (the
 * working pass reports it). Other targets are Claude's and OpenCode's only.
 */
export async function reconcileAgyContributions(
  ctx: SetupContext,
  inputs: CapabilityContributionInput[],
): Promise<void> {
  if (ctx.scope === "hub" || (ctx.target ?? "companion") !== "companion") return;
  for (const input of inputs) {
    for (const descriptor of input.contributions.mcpServers ?? []) {
      const rendered = toAgyMcpEntry(descriptor);
      const entry = input.enabled && "entry" in rendered ? rendered.entry : null;
      await updateCompanionAgyMcpServer(ctx.companionPath, descriptor.name, entry);
    }
  }
}
