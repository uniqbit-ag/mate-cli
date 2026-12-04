import fs from "node:fs/promises";
import path from "node:path";

import { getActiveDistribution } from "../../../distribution";
import { FRAMEWORK_NAME } from "../../../framework";
import { CompanionResolver } from "../../../lib/orchestrator/repository-link";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import type { Plugin } from "../plugin";
import type { PluginRegistry } from "../registry";
import {
  describeUnknownAudience,
  effectivePluginEntries,
  readAudienceSelection,
  readFrameworkRaw,
  resolveAudience,
} from "./audiences";
import { validateDeclaration } from "./declarations";
import { admitLocalPlugin, readLoadableEntries } from "./local";
import { loadDynamicPlugin, type DynamicPluginLoadDeps } from "./loader";

// Packages already registered or refused in this process; re-hydration (e.g.
// right after an install inside the same run) only picks up plugins that failed to load.
const hydratedPackages = new Set<string>();

/** A plugin hydration registered: its package, installed version and plugin id. */
export interface HydratedPlugin {
  package: string;
  version: string | null;
  pluginId: string;
}

/** The companion hydration resolved in this process, and the plugins it registered from it. */
export interface DynamicPluginHydration {
  companionPath: string;
  plugins: HydratedPlugin[];
}

let hydration: DynamicPluginHydration | null = null;

/** `null` while no hydration resolved a companion. */
export function dynamicPluginHydration(): DynamicPluginHydration | null {
  return hydration;
}

export function resetDynamicPluginHydration(): void {
  hydratedPackages.clear();
  hydration = null;
}

export interface HydrateDynamicPluginsDeps extends DynamicPluginLoadDeps {
  cwd?: string;
  /** Explicit companion context; skips quiet resolution. */
  companionPath?: string;
  registry?: PluginRegistry;
  warn?: (message: string) => void;
  /** `false` for a frozen restore, which never reads `framework.local.yaml`. */
  includeLocal?: boolean;
}

/**
 * Quiet variant of companion resolution: never prompts, never errors, never
 * writes, so a command that refuses writes nothing (a new worktree's link
 * included). An ambiguous or absent companion means hydration is a no-op —
 * `ensureUnambiguousCompanion` later in `main()` stays the authoritative,
 * user-facing resolution.
 */
async function resolveCompanionQuietly(
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string | null> {
  const pinned = env.MATE_ARTIFACT_PATH;
  if (pinned) return path.resolve(pinned);
  const resolver = new CompanionResolver(new GlobalConfigStore());
  const resolution = await resolver.resolveWithDiagnostics(path.resolve(cwd), { write: false });
  if (resolution.ambiguousMatches.length > 1) return null;
  if (resolution.match) return resolution.match.companionPath;
  try {
    // Running inside a companion directory itself.
    await fs.access(path.join(cwd, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"));
    return path.resolve(cwd);
  } catch {
    return null;
  }
}

/**
 * A framework declaration is the activation switch for a dynamic plugin.
 * Own-property override rather than a spread: class-instance plugins keep
 * their prototype members.
 */
function activateDeclaredPlugin(plugin: Plugin): Plugin {
  plugin.isEnabled = () => true;
  return plugin;
}

/**
 * Registers the companion's effective plugins (base plus the active
 * `MATE_AUDIENCE`) into the active registry — compiled-in plugins first
 * (they are already registered), declared order after, this machine's local
 * plugins last. Runs before cap-command detection on every invocation. No-op
 * without a companion or `plugins:` entries; all diagnostics go to stderr;
 * never throws.
 */
export async function hydrateDynamicPlugins(deps: HydrateDynamicPluginsDeps = {}): Promise<void> {
  const warn =
    deps.warn ?? ((message: string) => process.stderr.write(`${FRAMEWORK_NAME}: ${message}\n`));
  try {
    const env = deps.env ?? process.env;
    const companionPath =
      deps.companionPath ?? (await resolveCompanionQuietly(deps.cwd ?? process.cwd(), env));
    if (!companionPath) return;
    const resolved = path.resolve(companionPath);
    if (hydration?.companionPath !== resolved) hydration = { companionPath: resolved, plugins: [] };
    const record = hydration;

    const raw = await readFrameworkRaw(companionPath);
    const audience = resolveAudience(raw, readAudienceSelection(env));
    if (!audience.ok) {
      warn(`${describeUnknownAudience(audience)}; applying the base configuration only`);
    }
    const active = audience.ok ? audience.active : null;
    const { entries, problems } =
      deps.includeLocal === false
        ? { entries: effectivePluginEntries(raw, active), problems: [] }
        : await readLoadableEntries(companionPath, raw, active);
    for (const problem of problems) warn(problem.message);
    if (entries.length === 0) return;

    const registry = deps.registry ?? getActiveDistribution().registry;

    for (const { entry, origin } of entries) {
      const { declaration, error } = validateDeclaration(entry);
      if (!declaration) {
        if (error) warn(error);
        continue;
      }
      if (hydratedPackages.has(declaration.package)) continue;

      // oxlint-disable-next-line no-await-in-loop -- declared order is part of the contract
      const result = await loadDynamicPlugin(companionPath, declaration, deps, origin);
      if (!result.ok) {
        warn(result.warning);
        continue;
      }

      let plugin: Plugin | null = result.plugin;
      if (origin.kind === "local") {
        plugin = admitLocalPlugin(registry, plugin, declaration.package, warn);
        if (!plugin) {
          hydratedPackages.add(declaration.package);
          continue;
        }
      } else {
        const namespace = plugin.cliNamespace ?? plugin.id;
        const holder = registry
          .getAll()
          .find((existing) => (existing.cliNamespace ?? existing.id) === namespace);
        if (holder) {
          warn(
            `plugin "${declaration.package}" ("${plugin.id}") claims cap namespace "${namespace}" already registered by "${holder.id}"; first registration wins.`,
          );
        }
      }

      registry.register({
        plugin: activateDeclaredPlugin(plugin),
        policy: declaration.policy ?? "optional",
      });
      hydratedPackages.add(declaration.package);
      record.plugins.push({
        package: declaration.package,
        version: result.version,
        pluginId: plugin.id,
      });
    }
  } catch (error) {
    warn(
      `dynamic plugin hydration failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
