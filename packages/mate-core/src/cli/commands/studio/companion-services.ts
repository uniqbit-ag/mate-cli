import fs from "node:fs/promises";
import path from "node:path";

import semver from "semver";

import { getActiveDistribution } from "../../../distribution";
import { pathIsDirectory } from "../../../lib/fs-utils";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import { errorMessage } from "../../../runtime/error-message";
import {
  readAudienceSelection,
  readFrameworkRaw,
  resolveAudience,
} from "../../../tools/setup/dynamic-plugins/audiences";
import { validateDeclaration } from "../../../tools/setup/dynamic-plugins/declarations";
import {
  dynamicPluginHydration,
  type DynamicPluginHydration,
} from "../../../tools/setup/dynamic-plugins/hydrate";
import { readLoadableEntries } from "../../../tools/setup/dynamic-plugins/local";
import {
  loadDynamicPlugin,
  type DynamicPluginLoadDeps,
  type DynamicPluginLoadResult,
} from "../../../tools/setup/dynamic-plugins/loader";
import { pluginPackageRoot, type PluginOrigin } from "../../../tools/setup/dynamic-plugins/paths";
import type { Plugin } from "../../../tools/setup/plugin";
import type { PluginService } from "../../../tools/setup/service";
import { validServices } from "../../../tools/setup/service-registry";
import { companionDigest } from "./selection";
import { SERVICE_START_TIMEOUT_MS, type MountableService } from "./service-host";

/** An installed copy of a declared plugin in a companion other than Studio's own. */
interface Holder {
  companionPath: string;
  declaration: PluginDeclaration;
  origin: PluginOrigin;
  version: string | null;
}

export interface StudioServicesDeps extends Pick<DynamicPluginLoadDeps, "importModule" | "host"> {
  env?: Record<string, string | undefined>;
  /** Studio's own companion and its plugins; this process's hydration when absent. */
  own?: DynamicPluginHydration | null;
  /** The process registry's plugins; the active distribution's when absent. */
  plugins?: readonly Plugin[];
  /** The registered companions; `~/.mate/config.yaml` when absent. */
  companions?: () => Promise<string[]>;
  warn?: (message: string) => void;
  timeoutMs?: number;
}

async function installedVersion(holder: Omit<Holder, "version">): Promise<string | null> {
  const manifest = JSON.parse(
    await fs.readFile(
      path.join(
        pluginPackageRoot(holder.companionPath, holder.declaration.package, holder.origin),
        "package.json",
      ),
      "utf8",
    ),
  ) as { version?: unknown };
  return typeof manifest.version === "string" ? manifest.version : null;
}

/** The installed plugins `companionPath` declares; `[]` with a warning when it cannot be read. */
async function readHolders(
  companionPath: string,
  env: Record<string, string | undefined>,
  warn: (message: string) => void,
): Promise<Holder[]> {
  const skip = (reason: string): Holder[] => {
    warn(`companion ${companionPath} ${reason}; its plugin services are not mounted.`);
    return [];
  };
  if (!(await pathIsDirectory(companionPath))) return skip("is missing");
  let raw: unknown;
  try {
    raw = await readFrameworkRaw(companionPath);
  } catch (error) {
    return skip(`has an unreadable framework.yaml (${errorMessage(error)})`);
  }
  if (raw === null) return skip("has no readable framework.yaml");
  // The audience selection is meant for Studio's own companion; another one falls back to base.
  const audience = resolveAudience(raw, readAudienceSelection(env));
  const { entries, problems } = await readLoadableEntries(
    companionPath,
    raw,
    audience.ok ? audience.active : null,
  );
  for (const problem of problems) warn(`companion ${companionPath}: ${problem.message}`);

  const holders = await Promise.all(
    entries.map(async ({ entry, origin }): Promise<Holder | null> => {
      const { declaration, error } = validateDeclaration(entry);
      if (!declaration) {
        if (error) warn(`companion ${companionPath}: ${error}`);
        return null;
      }
      try {
        const version = await installedVersion({ companionPath, declaration, origin });
        return { companionPath, declaration, origin, version };
      } catch {
        warn(
          `companion ${companionPath}: plugin "${declaration.package}" is not installed; its service is not mounted.`,
        );
        return null;
      }
    }),
  );
  return holders.filter((holder) => holder !== null);
}

/** Positive when `a` is the higher version; a version `semver` cannot parse sorts lowest. */
function compareVersions(a: string | null, b: string | null): number {
  const validA = a !== null && semver.valid(a) !== null;
  const validB = b !== null && semver.valid(b) !== null;
  if (validA && validB) return semver.compare(a, b);
  return Number(validA) - Number(validB);
}

function highest(holders: readonly Holder[]): Holder {
  return holders.reduce((best, holder) =>
    compareVersions(holder.version, best.version) > 0 ? holder : best,
  );
}

function loadWithin(
  holder: Holder,
  deps: StudioServicesDeps,
  env: Record<string, string | undefined>,
  ms: number,
): Promise<DynamicPluginLoadResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DynamicPluginLoadResult>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          ok: false,
          warning: `plugin "${holder.declaration.package}" did not load within ${ms / 1000}s.`,
        }),
      ms,
    );
  });
  const loaded = loadDynamicPlugin(
    holder.companionPath,
    holder.declaration,
    { env, importModule: deps.importModule, host: deps.host },
    holder.origin,
  );
  return Promise.race([loaded, timeout]).finally(() => clearTimeout(timer));
}

interface Candidate {
  pluginId: string;
  service: PluginService;
  heldBy?: readonly string[];
}

/**
 * The services Studio mounts: the process registry's (Studio's own companion), then those of
 * every other registered companion, one per package. Another companion's plugin is loaded only
 * for its service and never registered. The own copy of a package wins, else the highest
 * installed version. Never throws; each skipped companion or plugin warns once.
 */
export async function collectStudioServices(
  deps: StudioServicesDeps = {},
): Promise<MountableService[]> {
  const env = deps.env ?? process.env;
  const warn =
    deps.warn ?? ((message: string) => process.stderr.write(`mate studio: ${message}\n`));
  const own = "own" in deps ? (deps.own ?? null) : dynamicPluginHydration();
  const ownPath = own ? path.resolve(own.companionPath) : null;

  let registered: string[];
  try {
    registered = await (deps.companions ?? (() => new GlobalConfigStore().list()))();
  } catch (error) {
    warn(`the registered companions could not be read: ${errorMessage(error)}`);
    registered = [];
  }
  const others = [...new Set(registered.map((entry) => path.resolve(entry)))].filter(
    (companionPath) => companionPath !== ownPath,
  );
  const holders = (
    await Promise.all(
      others.map((companionPath) =>
        readHolders(companionPath, env, warn).catch((error: unknown) => {
          warn(
            `companion ${companionPath} could not be read (${errorMessage(error)}); its plugin services are not mounted.`,
          );
          return [];
        }),
      ),
    )
  ).flat();

  const ownVersions = new Map((own?.plugins ?? []).map((plugin) => [plugin.package, plugin]));
  const packages = [...new Set(holders.map((holder) => holder.declaration.package))];
  const heldBy = new Map<string, string[]>();
  for (const plugin of own?.plugins ?? []) heldBy.set(plugin.package, [companionDigest(ownPath!)]);

  const winners: { holder: Holder; heldBy: string[] }[] = [];
  for (const name of packages) {
    const copies = holders.filter((holder) => holder.declaration.package === name);
    const digests = [
      ...new Set([
        ...(heldBy.get(name) ?? []),
        ...copies.map((c) => companionDigest(c.companionPath)),
      ]),
    ];
    heldBy.set(name, digests);
    const ownCopy = ownVersions.get(name);
    const winner = ownCopy ? null : highest(copies);
    const mountedVersion = ownCopy ? ownCopy.version : winner!.version;
    const differing = copies.filter((copy) => copy !== winner && copy.version !== mountedVersion);
    if (differing.length > 0) {
      warn(
        `plugin "${name}": mounted ${mountedVersion ?? "an unversioned copy"}; ${differing
          .map((copy) => `${copy.companionPath} holds ${copy.version ?? "an unversioned copy"}`)
          .join(", ")}.`,
      );
    }
    if (winner) winners.push({ holder: winner, heldBy: digests });
  }

  const timeoutMs = deps.timeoutMs ?? SERVICE_START_TIMEOUT_MS;
  const loaded = await Promise.all(
    winners.map(async ({ holder, heldBy: digests }): Promise<Candidate | null> => {
      const result = await loadWithin(holder, deps, env, timeoutMs);
      if (!result.ok) {
        warn(`companion ${holder.companionPath}: ${result.warning}`);
        return null;
      }
      const service = result.plugin.service;
      return service ? { pluginId: result.plugin.id, service, heldBy: digests } : null;
    }),
  );

  const packageOf = new Map(
    (own?.plugins ?? []).map((plugin) => [plugin.pluginId, plugin.package]),
  );
  const ownCandidates = (deps.plugins ?? getActiveDistribution().registry.getAll()).flatMap(
    (plugin): Candidate[] => {
      if (!plugin.service) return [];
      const name = packageOf.get(plugin.id);
      const digests = name ? heldBy.get(name) : undefined;
      return [
        { pluginId: plugin.id, service: plugin.service, ...(digests ? { heldBy: digests } : {}) },
      ];
    },
  );

  return validServices(
    [...ownCandidates, ...loaded.filter((candidate) => candidate !== null)],
    warn,
  ).map(({ service, heldBy: digests }) => (digests ? { service, heldBy: digests } : { service }));
}
