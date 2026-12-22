import fs from "node:fs/promises";
import path from "node:path";

import semver from "semver";

import { print } from "../../print";
import { getActiveDistribution } from "../../../distribution";
import { pathIsDirectory } from "../../../lib/fs-utils";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import { errorMessage } from "../../../runtime/error-message";
import {
  readAudienceSelection,
  readFrameworkRawOrNull,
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
import { type DeclaredService, validServices } from "../../../tools/setup/service-registry";
import { companionDigest } from "./selection";
import { SERVICE_START_TIMEOUT_MS, type MountableService } from "./service-host";
import { errnoCode } from "../../../runtime/errno";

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
    raw = await readFrameworkRawOrNull(companionPath);
  } catch (error) {
    return skip(`has an unreadable framework.yaml (${errorMessage(error)})`);
  }
  if (raw === null) return skip("has no readable framework.yaml");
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
      } catch (readError) {
        const reason =
          errnoCode(readError) === "ENOENT"
            ? "is not installed"
            : `has an unreadable package.json (${errorMessage(readError)})`;
        warn(
          `companion ${companionPath}: plugin "${declaration.package}" ${reason}; its service is not mounted.`,
        );
        return null;
      }
    }),
  );
  return holders.filter((holder) => holder !== null);
}

function compareVersions(a: string | null, b: string | null): number {
  const validA = a !== null && semver.valid(a) !== null;
  const validB = b !== null && semver.valid(b) !== null;
  if (validA && validB) return semver.compare(a, b);
  return Number(validA) - Number(validB);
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

type Candidate = DeclaredService & MountableService;

const warnedByHydration = (): void => {};

/**
 * The services Studio mounts: the process registry's (Studio's own companion), then those of
 * every other registered companion, one per package. Another companion's plugin is loaded only
 * for its service and never registered. The own copy of a package wins, else the highest
 * installed version. A distribution with `studio.companionServices: "own"` reads no other
 * companion. Never throws; each skipped companion or plugin warns once.
 */
export async function collectStudioServices(
  deps: StudioServicesDeps = {},
): Promise<MountableService[]> {
  const env = deps.env ?? process.env;
  const warn = deps.warn ?? ((message: string) => print.note(`mate studio: ${message}`));
  const own = "own" in deps ? (deps.own ?? null) : dynamicPluginHydration();
  const ownPath = own ? path.resolve(own.companionPath) : null;

  let registered: string[];
  try {
    registered = await (deps.companions ?? (() => new GlobalConfigStore().list()))();
  } catch (error) {
    warn(`the registered companions could not be read: ${errorMessage(error)}`);
    registered = [];
  }
  const ownOnly = getActiveDistribution().config.studio?.companionServices === "own";
  const registeredPaths = [...new Set(registered.map((entry) => path.resolve(entry)))].filter(
    (companionPath) => !ownOnly || companionPath === ownPath,
  );
  const readOrSkip = (companionPath: string, onWarn: (message: string) => void) =>
    readHolders(companionPath, env, onWarn).catch((error: unknown) => {
      onWarn(
        `companion ${companionPath} could not be read (${errorMessage(error)}); its plugin services are not mounted.`,
      );
      return [];
    });
  const registeredOwnDigest =
    ownPath && registeredPaths.includes(ownPath) ? companionDigest(ownPath) : null;
  const [holders, ownDeclared] = await Promise.all([
    Promise.all(
      registeredPaths
        .filter((companionPath) => companionPath !== ownPath)
        .map((companionPath) => readOrSkip(companionPath, warn)),
    ).then((lists) => lists.flat()),
    registeredOwnDigest ? readOrSkip(ownPath!, warnedByHydration) : Promise.resolve([]),
  ]);

  const ownPlugins = own?.plugins ?? [];
  const heldBy = new Map<string, string[]>();
  if (registeredOwnDigest) {
    for (const name of [
      ...ownDeclared.map((holder) => holder.declaration.package),
      ...ownPlugins.map((plugin) => plugin.package),
    ]) {
      heldBy.set(name, [registeredOwnDigest]);
    }
  }
  for (const holder of holders) {
    const name = holder.declaration.package;
    const digests = heldBy.get(name) ?? [];
    const digest = companionDigest(holder.companionPath);
    if (!digests.includes(digest)) heldBy.set(name, [...digests, digest]);
  }

  const warnDiffering = (name: string, mounted: string | null, copies: readonly Holder[]) => {
    const differing = copies.filter((copy) => copy.version !== mounted);
    if (differing.length === 0) return;
    warn(
      `plugin "${name}": mounted ${mounted ?? "an unversioned copy"}; ${differing
        .map((copy) => `${copy.companionPath} holds ${copy.version ?? "an unversioned copy"}`)
        .join(", ")}.`,
    );
  };

  const timeoutMs = deps.timeoutMs ?? SERVICE_START_TIMEOUT_MS;
  const loaded = await Promise.all(
    [...Map.groupBy(holders, (holder) => holder.declaration.package)].map(
      async ([name, copies]): Promise<Candidate | null> => {
        const ownCopy = ownPlugins.find((plugin) => plugin.package === name);
        if (ownCopy) {
          warnDiffering(name, ownCopy.version, copies);
          return null;
        }
        const ranked = copies.toSorted((a, b) => compareVersions(b.version, a.version));
        for (const holder of ranked) {
          try {
            const result = await loadWithin(holder, deps, env, timeoutMs);
            if (!result.ok) {
              warn(`companion ${holder.companionPath}: ${result.warning}`);
              continue;
            }
            const { plugin } = result;
            if (holder.origin.kind === "local" && plugin.kind !== "capability") {
              warn(
                `companion ${holder.companionPath}: local plugin "${name}" ("${plugin.id}") skipped: it is a ${plugin.kind} plugin; local plugins must be capabilities.`,
              );
              continue;
            }
            warnDiffering(name, holder.version, copies);
            const service = plugin.service;
            return service ? { pluginId: plugin.id, service, heldBy: heldBy.get(name) } : null;
          } catch (error) {
            warn(
              `companion ${holder.companionPath}: plugin "${name}" failed to load: ${errorMessage(error)}`,
            );
          }
        }
        return null;
      },
    ),
  );

  const packageOf = new Map(ownPlugins.map((plugin) => [plugin.pluginId, plugin.package]));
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
  );
}
