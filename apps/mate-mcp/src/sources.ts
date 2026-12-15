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
import type { Redactor } from "./redact";

export interface CompanionSource {
  id: string;
  /** Real path of the companion root. */
  root: string;
}

export interface RepositorySource {
  repository: string;
  /** Real path of the checkout root. */
  root: string;
  /** Repository-relative paths the tools are narrowed to; absent for the whole checkout. */
  areas?: string[];
  companionId: string;
  resolvedBy: "registry" | "path" | "forge";
  /** True for a bare clone: the tools read the files of its `HEAD` commit from Git's objects. */
  bare?: boolean;
  /**
   * The id the owning companion's registry links this checkout under. Only
   * for a checkout the registry links directly, not an Umbrella child.
   */
  registryId?: string;
  /** The entry's explicit `.graphify/<graph>/` folder name. */
  graph?: string;
}

export interface McpSources {
  companions: CompanionSource[];
  repositories: RepositorySource[];
}

export type McpSourcesResult = ({ ok: true } & McpSources) | { ok: false; error: string };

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
  const clone = (forgeId: string, repository: string, ref?: string, bare?: boolean) => {
    const forge = config.forges.find((entry) => entry.id === forgeId)!;
    const token = tokens.get(forgeId);
    if (!token)
      return Promise.resolve({ ok: false as const, error: `no token for forge ${forgeId}` });
    return syncForgeClone(
      { forge, token, repository, ...(ref ? { ref } : {}), ...(bare ? { bare } : {}) },
      { redact, ...(options.cacheRoot ? { cacheRoot: options.cacheRoot } : {}) },
    );
  };

  const companions: CompanionSource[] = [];
  for (const [index, companion] of config.companions.entries()) {
    if ("path" in companion) {
      companions.push({ id: companion.id, root: realPath(companion.path) });
      continue;
    }
    const at = `companions[${index}] (${companion.id})`;
    const cloned = await clone(companion.forge, companion.repository);
    if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
    if (!(await isFile(companionFrameworkConfigPath(cloned.root)))) {
      return {
        ok: false,
        error: `${at}: ${companion.repository} is not a Companion Repository (no .mate/config/framework.yaml)`,
      };
    }
    companions.push({ id: companion.id, root: realPath(cloned.root) });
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
      const cloned = await clone(entry.forge, entry.repository, entry.ref, true);
      if (!cloned.ok) return { ok: false, error: redact(`${at}: ${cloned.error}`) };
      repositories.push({
        repository: entry.repository,
        root: realPath(cloned.root),
        ...narrowing,
        companionId: companions[0]!.id,
        resolvedBy: "forge",
        bare: true,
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

  return { ok: true, companions, repositories };
}
