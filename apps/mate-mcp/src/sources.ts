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
import { syncForgeClone } from "./forge-clone";
import { openForgeSource, type ForgeSource } from "./forge-source";
import type { Redactor } from "./redact";

export interface CompanionSource {
  id: string;
  /** Real path of the companion root; a forge companion's current snapshot. */
  readonly root: string;
  /** Present for a companion served from a forge clone. */
  forge?: ForgeSource;
}

export interface RepositorySource {
  repository: string;
  /** Real path of the checkout root, or of a forge source's bare clone. */
  readonly root: string;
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
  forge?: ForgeSource;
}

export interface McpSources {
  companions: CompanionSource[];
  repositories: RepositorySource[];
}

export type McpSourcesResult =
  | ({
      ok: true;
      /** One per forge source, for the refresh. */
      forgeSources: ForgeSource[];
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
  const forgeSources: ForgeSource[] = [];
  const warnings: string[] = [];
  const open = async (
    at: string,
    forgeId: string,
    repository: string,
    ref?: string,
    bare?: boolean,
  ): Promise<{ ok: true; forge: ForgeSource } | { ok: false; error: string }> => {
    const forge = config.forges.find((entry) => entry.id === forgeId)!;
    const token = tokens.get(forgeId);
    if (!token) return { ok: false, error: `no token for forge ${forgeId}` };
    const opened = await openForgeSource({
      label: at,
      refreshMinutes: forge.refreshMinutes,
      sync: (lockTimeoutMs) =>
        syncForgeClone(
          { forge, token, repository, ...(ref ? { ref } : {}), ...(bare ? { bare } : {}) },
          {
            redact,
            ...(options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}),
            ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
          },
        ),
    });
    if (!opened.ok) return opened;
    const { commit, stale } = opened.source.current();
    if (stale) {
      warnings.push(redact(`${at}: serving cached commit ${commit.slice(0, 12)}: ${stale}`));
    }
    forgeSources.push(opened.source);
    return { ok: true, forge: opened.source };
  };

  const companions: CompanionSource[] = [];
  for (const [index, companion] of config.companions.entries()) {
    if ("path" in companion) {
      companions.push({ id: companion.id, root: realPath(companion.path) });
      continue;
    }
    const at = `companions[${index}] (${companion.id})`;
    const cloned = await open(at, companion.forge, companion.repository);
    if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
    const { forge } = cloned;
    if (!(await isFile(companionFrameworkConfigPath(forge.current().root)))) {
      return {
        ok: false,
        error: `${at}: ${companion.repository} is not a Companion Repository (no .mate/config/framework.yaml)`,
      };
    }
    companions.push({
      id: companion.id,
      get root() {
        return forge.current().root;
      },
      forge,
    });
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
      const cloned = await open(at, entry.forge, entry.repository, entry.ref, true);
      if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
      const { forge } = cloned;
      repositories.push({
        repository: entry.repository,
        get root() {
          return forge.current().root;
        },
        ...narrowing,
        companionId: companions[0]!.id,
        resolvedBy: "forge",
        bare: true,
        forge,
      });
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

  return { ok: true, companions, repositories, forgeSources, warnings };
}
