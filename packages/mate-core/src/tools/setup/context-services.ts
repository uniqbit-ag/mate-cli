import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { managedBlockMarkers, managedBlockStartPattern } from "../../runtime/managed-block";
import { removeEmptiedFile, writeAtomicThroughLink } from "../../runtime/write-atomic";
import type {
  InstructionsService,
  McpServerDescriptor,
  McpService,
  Plugin,
  ProviderHosting,
  ProviderPlugin,
  SetupContext,
  TemplatesService,
} from "./plugin";

// ---------------------------------------------------------------------------
// Bookkeeping manifest
//
// Records, per plugin, the MCP servers and instruction blocks it registered
// through the context services. Reconciliation removes exactly the entries a
// plugin no longer registers (including all of them on teardown).
// ---------------------------------------------------------------------------

interface PluginServiceRecord {
  mcpServers?: string[];
  instructionBlocks?: string[];
}

interface ContextServicesManifest {
  plugins: Record<string, PluginServiceRecord>;
}

function getContextServicesManifestPath(companionPath: string, frameworkName: string): string {
  return path.join(companionPath, `.${frameworkName}`, "state", "context-services.json");
}

async function loadManifest(manifestPath: string): Promise<ContextServicesManifest> {
  try {
    const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && "plugins" in parsed) {
      return parsed as ContextServicesManifest;
    }
  } catch {
    // Absent or unparseable — start fresh.
  }
  return { plugins: {} };
}

async function saveManifest(
  manifestPath: string,
  manifest: ContextServicesManifest,
): Promise<void> {
  if (Object.keys(manifest.plugins).length === 0) {
    await fs.rm(manifestPath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// Managed instruction blocks
// ---------------------------------------------------------------------------

export function instructionBlockKey(pluginId: string, content: string): string {
  const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 12);
  return `${pluginId}:${hash}`;
}

/** Insert (or leave untouched) a marker-delimited block. Idempotent per key. */
export async function upsertManagedBlock(
  filePath: string,
  frameworkName: string,
  blockKey: string,
  content: string,
): Promise<void> {
  const { start, end } = managedBlockMarkers(frameworkName, blockKey);
  let existing = "";
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    // Absent — the block becomes the file's first content.
  }
  const block = `${start}\n${content.trim()}\n${end}\n`;
  if (existing.includes(start)) return;
  const separator = existing.length === 0 || existing.endsWith("\n\n") ? "" : "\n";
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  /** A session-start hook may read the file while another session's prepare rewrites it. */
  await writeAtomicThroughLink(filePath, existing + (existing ? separator : "") + block);
}

/**
 * Remove every managed block a plugin owns in `filePath`, except blocks whose
 * key is in `keepKeys`. Used by contribution reconciliation: current sections
 * are upserted (content-hashed keys), then stale keys are swept here.
 */
export async function removeManagedBlocksForPlugin(
  filePath: string,
  frameworkName: string,
  pluginId: string,
  keepKeys: Set<string> = new Set(),
): Promise<void> {
  let existing: string;
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    return;
  }
  const keyPattern = managedBlockStartPattern(frameworkName, pluginId);
  const keys = [...existing.matchAll(keyPattern)].map((match) => match[1]);
  for (const key of keys) {
    if (keepKeys.has(key)) continue;
    await removeManagedBlock(filePath, frameworkName, key);
  }
}

/** Remove a marker-delimited block if present. No-op when file or block is absent. */
async function removeManagedBlock(
  filePath: string,
  frameworkName: string,
  blockKey: string,
): Promise<void> {
  const { start, end } = managedBlockMarkers(frameworkName, blockKey);
  let existing: string;
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch {
    return;
  }
  const startIdx = existing.indexOf(start);
  if (startIdx === -1) return;
  const endIdx = existing.indexOf(end, startIdx);
  if (endIdx === -1) return;
  const before = existing.slice(0, startIdx).replace(/\n+$/, "\n");
  const after = existing.slice(endIdx + end.length).replace(/^\n+/, "\n");
  const next = (before + after).replace(/^\n+/, "");
  if (!next.trim()) {
    await removeEmptiedFile(filePath).catch(() => {});
    return;
  }
  await writeAtomicThroughLink(filePath, next);
}

// ---------------------------------------------------------------------------
// Asset resolution (distribution overrides win over core defaults)
// ---------------------------------------------------------------------------

/**
 * Distribution asset roots mirror core's asset layout: `templates/**`,
 * `playbooks/**`, and `wrappers/bin/*` below the root. Core's own templates
 * live at `src/templates`.
 */
async function resolveTemplateAsset(
  templatePath: string,
  overrideRoots: string[] = [],
): Promise<string> {
  const candidates = [
    ...overrideRoots.map((root) => path.join(root, "templates", templatePath)),
    path.join(import.meta.dirname, "../../templates", templatePath),
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next root in the chain.
    }
  }
  throw new Error(`template not found in any asset root: ${templatePath}`);
}

// ---------------------------------------------------------------------------
// Engine-side service mediation
// ---------------------------------------------------------------------------

export interface HostingProvider {
  id: string;
  hosting: ProviderHosting;
}

export function collectHostingProviders(
  plugins: Plugin[],
  activeProviders: string[],
): HostingProvider[] {
  return plugins
    .filter(
      (plugin): plugin is ProviderPlugin =>
        plugin.kind === "provider" &&
        activeProviders.includes(plugin.id) &&
        (plugin as ProviderPlugin).hosting !== undefined,
    )
    .map((plugin) => ({ id: plugin.id, hosting: plugin.hosting as ProviderHosting }));
}

export interface PluginContextServices {
  services: { mcp: McpService; instructions: InstructionsService; templates: TemplatesService };
  /** MCP server names and instruction block keys registered during this run. */
  registered: { mcpServers: Set<string>; instructionBlocks: Set<string> };
  /** Set by `mcp.withhold`: finalize keeps this plugin's previous MCP servers and their record. */
  mcpWithheld?: boolean;
}

export interface ContextServiceMediatorOptions {
  ctx: SetupContext;
  frameworkName: string;
  hostingProviders: HostingProvider[];
  assetOverrideRoots?: string[];
  warn(message: string): void;
  /** MCP server names enabled Capabilities declare as contributions, by name to plugin id. */
  declaredMcpOwners?(): Promise<ReadonlyMap<string, string>>;
  /**
   * Audience plugin ids: a record of one that registered nothing this pass was
   * written by an older Mate under an audience, and is withdrawn.
   */
  withdrawnOwners?: ReadonlySet<string>;
}

/**
 * Mediates context-service calls for one plan execution. Each plugin gets a
 * scoped service set that records what it registered; `finalize()` reconciles
 * the bookkeeping manifest and removes entries no longer registered.
 */
export class ContextServiceMediator {
  private readonly byPlugin = new Map<string, PluginContextServices>();

  constructor(private readonly options: ContextServiceMediatorOptions) {}

  servicesFor(pluginId: string): PluginContextServices["services"] {
    return this.entryFor(pluginId).services;
  }

  /** Ensure a plugin participates in reconciliation even if it never calls a service. */
  track(pluginId: string): void {
    this.entryFor(pluginId);
  }

  private entryFor(pluginId: string): PluginContextServices {
    let entry = this.byPlugin.get(pluginId);
    if (entry) return entry;

    const { ctx, frameworkName, hostingProviders, warn } = this.options;
    const registered = { mcpServers: new Set<string>(), instructionBlocks: new Set<string>() };

    const mcp: McpService = {
      register: async (descriptor: McpServerDescriptor) => {
        const hosts = hostingProviders.filter((provider) => provider.hosting.mcp);
        if (hosts.length === 0) {
          warn(
            `${pluginId}: no active provider hosts MCP registration; skipping "${descriptor.name}"`,
          );
          return;
        }
        if (entry?.mcpWithheld) return;
        for (const provider of hosts) {
          await provider.hosting.mcp?.register(ctx, descriptor);
        }
        registered.mcpServers.add(descriptor.name);
      },
      owners: async () => {
        const owners = new Map(await this.options.declaredMcpOwners?.());
        for (const [otherId, other] of this.byPlugin) {
          if (otherId === pluginId) continue;
          for (const name of other.registered.mcpServers) owners.set(name, otherId);
        }
        owners.forEach((owner, name) => owner === pluginId && owners.delete(name));
        return owners;
      },
      withhold: (reason: string) => {
        if (entry) entry.mcpWithheld = true;
        warn(reason);
      },
    };

    const instructions: InstructionsService = {
      append: async (content: string, options) => {
        const hosts = hostingProviders.filter(
          (provider) =>
            provider.hosting.instructions &&
            (options?.providers === undefined || options.providers.includes(provider.id)),
        );
        if (hosts.length === 0) {
          warn(`${pluginId}: no active provider hosts instruction injection; skipping append`);
          return;
        }
        const blockKey = instructionBlockKey(pluginId, content);
        for (const provider of hosts) {
          const filePath = provider.hosting.instructions?.getFilePath(ctx);
          if (!filePath) continue;
          await upsertManagedBlock(filePath, frameworkName, blockKey, content);
        }
        registered.instructionBlocks.add(blockKey);
      },
    };

    const templates: TemplatesService = {
      render: async (templatePath, destination, data) => {
        const resolved = await resolveTemplateAsset(
          templatePath,
          this.options.assetOverrideRoots ?? [],
        );
        let content = await fs.readFile(resolved, "utf8");
        if (data) {
          content = content.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) =>
            key in data ? data[key] : match,
          );
        }
        const destPath = path.isAbsolute(destination)
          ? destination
          : path.join(ctx.companionPath, destination);
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.writeFile(destPath, content, "utf8");
      },
    };

    entry = { services: { mcp, instructions, templates }, registered };
    this.byPlugin.set(pluginId, entry);
    return entry;
  }

  /** MCP server names any plugin registered in this pass. */
  registeredMcpServers(): Set<string> {
    return new Set(
      [...this.byPlugin.values()].flatMap((entry) => [...entry.registered.mcpServers]),
    );
  }

  /**
   * Reconcile the bookkeeping manifest: remove provider entries that were
   * previously registered but not re-registered in this run, then persist the
   * new registration state.
   */
  async finalize(): Promise<void> {
    const { ctx, frameworkName, hostingProviders } = this.options;
    const manifestPath = getContextServicesManifestPath(ctx.companionPath, frameworkName);
    const manifest = await loadManifest(manifestPath);

    /** A name that moved to another plugin this pass is that plugin's now, never removed. */
    const registeredThisPass = this.registeredMcpServers();

    for (const [pluginId, entry] of this.byPlugin) {
      const previous = manifest.plugins[pluginId] ?? {};
      const mcpServers = entry.mcpWithheld
        ? (previous.mcpServers ?? [])
        : [...entry.registered.mcpServers];
      const staleMcpServers = entry.mcpWithheld
        ? []
        : (previous.mcpServers ?? []).filter((name) => !registeredThisPass.has(name));
      const staleBlocks = (previous.instructionBlocks ?? []).filter(
        (blockKey) => !entry.registered.instructionBlocks.has(blockKey),
      );

      for (const provider of hostingProviders) {
        for (const name of staleMcpServers) {
          await provider.hosting.mcp?.unregister(ctx, name);
        }
        const instructionsFilePath = provider.hosting.instructions?.getFilePath(ctx);
        if (instructionsFilePath) {
          for (const blockKey of staleBlocks) {
            await removeManagedBlock(instructionsFilePath, this.options.frameworkName, blockKey);
          }
        }
      }

      const record: PluginServiceRecord = {};
      if (mcpServers.length > 0) record.mcpServers = mcpServers;
      if (entry.registered.instructionBlocks.size > 0) {
        record.instructionBlocks = [...entry.registered.instructionBlocks];
      }
      if (Object.keys(record).length > 0) {
        manifest.plugins[pluginId] = record;
      } else {
        delete manifest.plugins[pluginId];
      }
    }

    await this.withdrawAudienceRecords(manifest, registeredThisPass);
    await saveManifest(manifestPath, manifest);
  }

  /** Skills, agents and commands stay: no record names who wrote them. */
  private async withdrawAudienceRecords(
    manifest: ContextServicesManifest,
    registeredThisPass: ReadonlySet<string>,
  ): Promise<void> {
    const { ctx, frameworkName, hostingProviders, withdrawnOwners, warn } = this.options;
    const removed: string[] = [];
    for (const pluginId of withdrawnOwners ?? []) {
      const record = manifest.plugins[pluginId];
      if (!record || this.byPlugin.has(pluginId)) continue;
      const servers = (record.mcpServers ?? []).filter((name) => !registeredThisPass.has(name));
      const blocks = record.instructionBlocks ?? [];
      for (const provider of hostingProviders) {
        for (const name of servers) await provider.hosting.mcp?.unregister(ctx, name);
        const instructionsFilePath = provider.hosting.instructions?.getFilePath(ctx);
        if (instructionsFilePath && blocks.length > 0) {
          await removeManagedBlocksForPlugin(instructionsFilePath, frameworkName, pluginId);
        }
      }
      delete manifest.plugins[pluginId];
      const parts = [
        ...(servers.length > 0 ? [`MCP servers ${servers.join(", ")}`] : []),
        ...(blocks.length > 0 ? [`guidance blocks ${blocks.join(", ")}`] : []),
      ];
      removed.push(`${pluginId} (${parts.length > 0 ? parts.join("; ") : "its record"})`);
    }
    if (removed.length === 0) return;
    warn(
      `${frameworkName}: removed what audience plugins had written into committed companion files: ${removed.join(", ")}. Commit this change so the companion stops handing them to everyone.`,
    );
  }
}
