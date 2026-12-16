import fs from "node:fs";

import {
  companionFrameworkConfigPath,
  linkedCheckoutsOf,
  readCompanionRegistry,
  readGitLayout,
  realPath,
  repositoryPath,
} from "@uniqbit/mate-core/mcp-host";
import { isFile, type McpConfig } from "./config";
import { syncForgeClone, type ForgeCloneResult } from "./forge-clone";
import type { Redactor } from "./redact";

/** What a forge source serves; a refresh updates it in place. */
export interface ForgeState {
  /** The commit served. */
  commit: string;
  /** Why the latest sync failed while the commit fetched before it is served. */
  stale?: string;
  /** Why nothing is served: the forge rejected the token on a refresh. */
  withheld?: string;
}

/** Fetches one forge source again and updates its {@link ForgeState}. */
export interface ForgeSync {
  /** `companions[0] (acme)` or `working[1] (acme/web)`, for messages. */
  label: string;
  refreshMinutes: number;
  state: ForgeState;
  /** The source served; a refresh points its `root` at the new commit's snapshot. */
  source: { root: string };
  fetch(): Promise<ForgeCloneResult>;
}

export interface CompanionSource {
  id: string;
  /** Real path of the companion root. */
  root: string;
  /** Present for a companion served from a forge clone. */
  forge?: ForgeState;
}

export interface RepositorySource {
  repository: string;
  /** Real path of the checkout root. */
  root: string;
  /** Repository-relative paths the tools are narrowed to; absent for the whole checkout. */
  areas?: string[];
  companionId: string;
  resolvedBy: "registry" | "path" | "forge";
  bare?: boolean;
  /**
   * The id the owning companion's registry links this checkout under. Only
   * for a checkout the registry links directly, not an Umbrella child.
   */
  registryId?: string;
  /** The entry's explicit `.graphify/<graph>/` folder name. */
  graph?: string;
  /** Present for a repository served from a forge clone. */
  forge?: ForgeState;
}

export interface McpSources {
  companions: CompanionSource[];
  repositories: RepositorySource[];
}

export type McpSourcesResult =
  | ({
      ok: true;
      /** One per forge source, for the refresh. */
      syncs: ForgeSync[];
      /** A forge source served from its cache because the fetch failed. */
      warnings: string[];
    } & McpSources)
  | { ok: false; error: string };

export interface ResolveOptions {
  forgeTokens?: ReadonlyMap<string, string>;
  /** Folder of the clone cache; `~/.mate/cache/mcp-serve` by default. */
  cacheRoot?: string;
  /** Applied to Git's messages; the identity by default. */
  redact?: Redactor;
}

/** A refresh does not wait long for another server syncing the same clone; the next one tries again. */
const REFRESH_LOCK_TIMEOUT_MS = 5000;

const sameIdentity = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Candidate {
  root: string;
  companionId: string;
  registryId?: string;
}

async function linkedIdentities(
  companion: CompanionSource,
): Promise<Array<Candidate & { identity: string }>> {
  let repos: Array<{ id: string; path: string }>;
  try {
    repos = (await readCompanionRegistry(companion.root)).repos;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const linked = await Promise.all(
    repos.map(async (repo) => {
      if (!fs.existsSync(repo.path)) return [];
      return (await linkedCheckoutsOf(repo)).flatMap((checkout) =>
        checkout.remote && readGitLayout(checkout.path)
          ? [
              {
                root: realPath(checkout.path),
                companionId: companion.id,
                ...(checkout.umbrella ? {} : { registryId: repo.id }),
                identity: repositoryPath(checkout.remote),
              },
            ]
          : [],
      );
    }),
  );
  return linked.flat();
}

export async function resolveMcpSources(
  config: McpConfig,
  options: ResolveOptions = {},
): Promise<McpSourcesResult> {
  const tokens = options.forgeTokens ?? new Map<string, string>();
  const redact = options.redact ?? ((text: string) => text);
  const syncs: ForgeSync[] = [];
  const warnings: string[] = [];
  const clone = async (
    at: string,
    forgeId: string,
    repository: string,
    ref?: string,
    bare?: boolean,
  ): Promise<{ ok: true; root: string; sync: ForgeSync } | { ok: false; error: string }> => {
    const forge = config.forges.find((entry) => entry.id === forgeId)!;
    const token = tokens.get(forgeId);
    if (!token) return { ok: false, error: `no token for forge ${forgeId}` };
    const sync = (lockTimeoutMs?: number) =>
      syncForgeClone(
        { forge, token, repository, ...(ref ? { ref } : {}), ...(bare ? { bare } : {}) },
        {
          redact,
          ...(options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}),
          ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs, skipIfBusy: true }),
        },
      );
    const cloned = await sync();
    if (!cloned.ok) return cloned;
    const state: ForgeState = {
      commit: cloned.commit,
      ...(cloned.stale ? { stale: cloned.stale } : {}),
    };
    if (cloned.stale) {
      warnings.push(
        redact(`${at}: serving cached commit ${cloned.commit.slice(0, 12)}: ${cloned.stale}`),
      );
    }
    const forgeSync: ForgeSync = {
      label: at,
      refreshMinutes: forge.refreshMinutes,
      state,
      source: { root: realPath(cloned.root) },
      fetch: () => sync(REFRESH_LOCK_TIMEOUT_MS),
    };
    syncs.push(forgeSync);
    return { ok: true, root: forgeSync.source.root, sync: forgeSync };
  };

  const companions: CompanionSource[] = [];
  for (const [index, companion] of config.companions.entries()) {
    if ("path" in companion) {
      companions.push({ id: companion.id, root: realPath(companion.path) });
      continue;
    }
    const at = `companions[${index}] (${companion.id})`;
    const cloned = await clone(at, companion.forge, companion.repository);
    if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
    if (!(await isFile(companionFrameworkConfigPath(cloned.root)))) {
      return {
        ok: false,
        error: `${at}: ${companion.repository} is not a Companion Repository (no .mate/config/framework.yaml)`,
      };
    }
    const served: CompanionSource = {
      id: companion.id,
      root: cloned.root,
      forge: cloned.sync.state,
    };
    cloned.sync.source = served;
    companions.push(served);
  }

  let linked: Array<Candidate & { identity: string }> | undefined;
  const repositories: RepositorySource[] = [];

  for (const [index, entry] of config.working.entries()) {
    const at = `working[${index}] (${entry.repository})`;
    const narrowing = {
      ...(entry.areas ? { areas: entry.areas } : {}),
      ...(entry.graph ? { graph: entry.graph } : {}),
    };

    if (entry.forge) {
      const cloned = await clone(at, entry.forge, entry.repository, entry.ref, true);
      if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
      const served: RepositorySource = {
        repository: entry.repository,
        root: cloned.root,
        ...narrowing,
        companionId: companions[0]!.id,
        resolvedBy: "forge",
        bare: true,
        forge: cloned.sync.state,
      };
      cloned.sync.source = served;
      repositories.push(served);
      continue;
    }

    if (entry.path) {
      if (!fs.existsSync(entry.path) || !readGitLayout(entry.path)) {
        return { ok: false, error: `${at}: ${entry.path} is not a Git checkout` };
      }
      const [checkout] = await linkedCheckoutsOf({ path: entry.path });
      const identity = checkout?.remote ? repositoryPath(checkout.remote) : null;
      if (!identity) {
        return {
          ok: false,
          error: `${at}: ${entry.path} has no origin remote naming a repository`,
        };
      }
      if (!sameIdentity(identity, entry.repository)) {
        return {
          ok: false,
          error: `${at}: the origin of ${entry.path} names ${identity}, not ${entry.repository}`,
        };
      }
      repositories.push({
        repository: entry.repository,
        root: realPath(entry.path),
        ...narrowing,
        companionId: companions[0]!.id,
        resolvedBy: "path",
      });
      continue;
    }

    linked ??= (await Promise.all(companions.map(linkedIdentities))).flat();
    const matches = new Map<string, Candidate>();
    for (const candidate of linked) {
      if (sameIdentity(candidate.identity, entry.repository) && !matches.has(candidate.root)) {
        matches.set(candidate.root, candidate);
      }
    }
    if (matches.size === 0) {
      return {
        ok: false,
        error: `${at}: no configured companion links a checkout whose origin names ${entry.repository}; link one or set path`,
      };
    }
    if (matches.size > 1) {
      return {
        ok: false,
        error: `${at}: ambiguous, several checkouts name ${entry.repository}: ${[...matches.keys()].join(", ")}; set path`,
      };
    }
    const [match] = matches.values();
    repositories.push({
      repository: entry.repository,
      root: match!.root,
      ...narrowing,
      companionId: match!.companionId,
      resolvedBy: "registry",
      ...(match!.registryId ? { registryId: match!.registryId } : {}),
    });
  }

  return { ok: true, companions, repositories, syncs, warnings };
}
