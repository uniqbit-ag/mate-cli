import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { FRAMEWORK_NAME } from "../../framework";
import { errorMessage } from "../../runtime/error-message";
import { withPathLock } from "../../runtime/companion-lock";
import {
  checkoutCommonDir,
  checkoutAt,
  mainWorktreeOf,
  namesOtherCheckout,
} from "../../runtime/git-layout";
import { physicalPath } from "../../runtime/physical-path";
import {
  ancestorDirectories,
  repoLocalDirName,
  repoLocalRegistryPath,
  type RepoLocalRegistryFile,
} from "../../runtime/repo-local";
import { pathIsDirectory, realOrResolved } from "../fs-utils";
import { CompanionRegistryStore } from "./companion-registry-store";
import { companionRegistryPath, readCompanionRegistry } from "./companion-registry-read";
import type { GlobalConfigStore } from "./global-config-store";
import { firstFailure } from "./projection-types";
import {
  normalizeLinkedRepository,
  type RepoLocalCompanionPointer,
  type RepoLocalRegistry,
  RepoLocalRegistryStore,
} from "./repo-local-store";
import {
  entryOfClone,
  type MergedEntry,
  reconcileRegistry,
  registryListsRepository,
} from "./registry-checkouts";
import { project, projectWorkingRepository } from "./working-repo-projection";
import { readProjectionFile } from "../../runtime/projection";
import { type CompanionSource, ConfigError, type LinkedRepository } from "./types";

/** Builds a {@link CompanionStore} whose registry file lives under `<companionPath>/.mate/config`, regardless of `process.cwd()`. */
export function companionRootedStore(companionPath: string): CompanionStore {
  return new CompanionStore(
    companionPath,
    new CompanionRegistryStore(companionRegistryPath(companionPath)),
  );
}

export class CompanionStore {
  constructor(
    private readonly companionPath = process.cwd(),
    private readonly companionRegistryStore = new CompanionRegistryStore(),
  ) {}

  /**
   * One load and save under the registry's own lock: hand over or drop dead
   * entries, merge hand-linked Checkouts of one clone, reuse the clone's entry
   * or upsert by ID, and record each clone's shared Git folder. Returns the
   * entry it kept. After the save, outside the lock, the asking folder's
   * repo-local link takes the kept ID, as do the Checkouts of merged-away
   * entries; those writes only warn.
   */
  async registerRepository(
    repository: LinkedRepository,
    options: { companionSource?: CompanionSource } = {},
  ): Promise<LinkedRepository> {
    const stats = await fs.stat(repository.path).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new ConfigError(
        `Linked repository path must exist and be a directory: ${repository.path}`,
      );
    }

    const { kept, merged } = await this.withRegistryLock(async () => {
      const working = await this.companionRegistryStore.load().catch((error) => {
        if (error instanceof ConfigError) return CompanionRegistryStore.defaultConfig();
        throw error;
      });
      const reconciled = reconcileRegistry(working.repos, repository);
      working.repos = reconciled.repos;
      await this.companionRegistryStore.save(working);
      return reconciled;
    });
    const companionPath = path.resolve(this.companionPath);
    const source = options.companionSource ?? "git";
    try {
      await writeRepoLocalRegistryEntry(
        repository.path,
        companionPath,
        { id: kept.id, path: repository.path },
        source,
      );
    } catch (error) {
      const message = errorMessage(error);
      console.error(
        `mate: warning: failed to write repo-local registry for ${repository.path}: ${message}`,
      );
    }
    for (const entry of merged) {
      await relinkMergedCheckout(companionPath, entry, source);
    }

    return kept;
  }

  /** Drops every entry whose path resolves to `repositoryPath`, under the registry's lock; a missing registry is left alone. */
  async removeRepository(repositoryPath: string): Promise<void> {
    const resolvedRepositoryPath = path.resolve(repositoryPath);
    await this.withRegistryLock(async () => {
      const working = await this.companionRegistryStore.load().catch((error) => {
        if (error instanceof ConfigError) return null;
        throw error;
      });
      if (!working) return;
      const repos = working.repos.filter(
        (repo) => path.resolve(repo.path) !== resolvedRepositoryPath,
      );
      if (repos.length === working.repos.length) return;
      working.repos = repos;
      await this.companionRegistryStore.save(working);
    });
  }

  private async withRegistryLock<T>(update: () => Promise<T>): Promise<T> {
    const registryPath = this.companionRegistryStore.configPath;
    const locked = await withPathLock(
      REGISTRY_LOCK_NAMESPACE,
      physicalPath(registryPath),
      {},
      update,
    );
    if (!locked.acquired) {
      throw new ConfigError(
        `another ${FRAMEWORK_NAME} process is still writing ${registryPath}; try again.`,
      );
    }
    return locked.value;
  }

  async getRepository(repositoryId: string): Promise<LinkedRepository | undefined> {
    const working = await this.companionRegistryStore.load();
    return working.repos.find((r) => r.id === repositoryId);
  }

  async listRepositories(): Promise<LinkedRepository[]> {
    const working = await this.companionRegistryStore.load();
    return working.repos;
  }
}

const REGISTRY_LOCK_NAMESPACE = "companion-registry";

async function relinkMergedCheckout(
  companionPath: string,
  { removed, kept }: MergedEntry,
  source: CompanionSource,
): Promise<void> {
  console.error(
    `${FRAMEWORK_NAME}: merged ${removed.id} (${removed.path}) into ${kept.id}, the entry of its clone in ${companionPath}; ${removed.path} now uses ${kept.id}.`,
  );
  const repository = { id: kept.id, path: removed.path };
  try {
    await writeRepoLocalRegistryEntry(removed.path, companionPath, repository, source);
    if (readProjectionFile(removed.path)) {
      const projected = await projectWorkingRepository(companionPath, repository);
      if (projected.kind === "failed") throw projected.error;
    }
  } catch (error) {
    console.error(
      `${FRAMEWORK_NAME}: warning: failed to point ${removed.path} at ${kept.id}: ${errorMessage(error)}`,
    );
  }
}

export { companionRegistryPath, readCompanionRegistry };

/**
 * Backfills the companion-side entry from the repo-local pointer when the
 * registry lacks it, and returns the ID the registry keeps. Best-effort: a
 * failure warns and returns `repository.id`.
 */
export async function backfillCompanionRegistration(
  companionPath: string,
  repository: LinkedRepository,
): Promise<string> {
  try {
    const { repos } = await readCompanionRegistry(companionPath).catch(() => ({ repos: [] }));
    if (registryListsRepository(repos, repository)) return repository.id;

    const registered = { ...repository, path: await mainCheckoutOf(repository.path) };
    return (await companionRootedStore(companionPath).registerRepository(registered)).id;
  } catch (error) {
    console.error(
      `${FRAMEWORK_NAME}: warning: failed to backfill companion registry for ${repository.id}: ${errorMessage(
        error,
      )}`,
    );
    return repository.id;
  }
}

async function mainCheckoutOf(checkout: string): Promise<string> {
  const commonDir = checkoutCommonDir(checkout);
  const main = commonDir ? mainWorktreeOf(commonDir) : null;
  return main && (await pathIsDirectory(main)) ? main : checkout;
}

export interface CompanionMatch {
  companionPath: string;
  repositoryId: string;
}

export interface CompanionResolutionFailure {
  companionPath: string;
  message: string;
}

export interface CompanionResolutionResult {
  match: CompanionMatch | null;
  /** Every companion linking the repository `match` links, one per companion, when more than one does; else empty. */
  ambiguousMatches: CompanionMatch[];
  failures: CompanionResolutionFailure[];
  /** Every linked companion is missing, and `match` only lists the repository: its link is not to be recorded. */
  standIn?: true;
}

interface ResolveOptions {
  logFailures?: boolean;
  /** `false` looks up without the self-heal. */
  write?: boolean;
  /** Only links recorded for `cwd` itself: none inherited from an ancestor folder or another Checkout of the clone. */
  own?: boolean;
}

interface LinkRegistry {
  companions: RepoLocalCompanionPointer[];
  repository?: { path?: unknown };
}

async function readLinkRegistry(registryPath: string): Promise<LinkRegistry | null> {
  try {
    const parsed = parse(await fs.readFile(registryPath, "utf8")) as Partial<LinkRegistry> | null;
    return parsed && Array.isArray(parsed.companions) ? (parsed as LinkRegistry) : null;
  } catch {
    return null;
  }
}

async function writeRepoLocalCache(folder: string, match: CompanionMatch): Promise<void> {
  const store = new RepoLocalRegistryStore(repoLocalRegistryPath(folder));
  await store.save({
    ...(await store.load().catch(() => ({}))),
    repository: { id: match.repositoryId, path: folder },
    companions: [{ path: match.companionPath, repositoryId: match.repositoryId }],
  });
}

export class CompanionResolver {
  constructor(private readonly globalConfigStore: GlobalConfigStore) {}

  async resolve(cwd: string): Promise<CompanionMatch | null> {
    return (await this.resolveWithDiagnostics(cwd, { logFailures: true })).match;
  }

  async resolveWithDiagnostics(
    cwd: string,
    options: ResolveOptions = {},
  ): Promise<CompanionResolutionResult> {
    const resolvedCwd = path.resolve(cwd);

    const { matches, missing } = await this.readRepoLocalLinks(resolvedCwd, options);
    if (options.logFailures) reportMissingFolders(missing);
    if (isNonEmpty(matches)) return { ...resolvedTo(matches), failures: missing };
    const linked = missing.length > 0;
    const scanned = await this.resolveFromGlobalRegistry(resolvedCwd, {
      ...options,
      write: options.write !== false && !linked,
    });
    return {
      ...scanned,
      failures: missing,
      ...(linked && scanned.match ? { standIn: true as const } : {}),
    };
  }

  private async resolveFromGlobalRegistry(
    resolvedCwd: string,
    options: ResolveOptions,
  ): Promise<CompanionResolutionResult> {
    const candidates = await this.globalConfigStore.list();
    const checkoutRoot = checkoutAt(resolvedCwd)?.root;
    const clone = checkoutRoot ? checkoutCommonDir(checkoutRoot) : null;
    const insideEntrysOwnCheckout = (entry: LinkedRepository) =>
      physicalPath(entry.path) === checkoutRoot;
    const found = await Promise.all(
      candidates.map(async (candidate) => {
        const companionPath = path.resolve(candidate);
        try {
          const { repos } = await readCompanionRegistry(companionPath);
          const byPath = repos.find((r) => path.resolve(r.path) === resolvedCwd);
          if (byPath) {
            return { companionPath, repositoryId: byPath.id, folder: resolvedCwd };
          }
          const byClone =
            clone && !options.own
              ? repos.find((r) => entryOfClone(r, clone) && !insideEntrysOwnCheckout(r))
              : undefined;
          return byClone && checkoutRoot
            ? { companionPath, repositoryId: byClone.id, folder: checkoutRoot }
            : null;
        } catch {
          return null;
        }
      }),
    );

    const matched = found.filter((match) => match !== null);
    const matches = uniqueByCompanion(
      matched.map(({ companionPath, repositoryId }) => ({ companionPath, repositoryId })),
    );

    if (!isNonEmpty(matches)) return { match: null, ambiguousMatches: [], failures: [] };

    if (matches.length === 1 && options.write !== false) {
      const { folder } = matched[0]!;
      const linkedMeanwhile = await this.readRepoLocalLinks(folder, { own: true });
      if (isNonEmpty(linkedMeanwhile.matches)) return resolvedTo(linkedMeanwhile.matches);
      if (linkedMeanwhile.missing.length === 0) {
        await writeRepoLocalCache(folder, matches[0]).catch((error: unknown) =>
          console.error(
            `${FRAMEWORK_NAME}: warning: failed to write the repository link in ${folder}: ${errorMessage(error)}`,
          ),
        );
      }
    }

    return resolvedTo(matches);
  }

  private async readRepoLocalLinks(
    resolvedCwd: string,
    options: ResolveOptions,
  ): Promise<RepoLocalLinks> {
    const none: RepoLocalLinks = { matches: [], missing: [] };
    const found = await findRepoLocalRegistryFile(resolvedCwd);
    if (!found || (options.own && found.repoRoot !== resolvedCwd)) return none;

    const registry = await readLinkRegistry(found.registryPath);
    if (!registry) return none;
    const named = registry.repository?.path;
    if (typeof named === "string" && namesOtherCheckout(found.repoRoot, named)) return none;

    const links = await Promise.all(
      registry.companions.map(async (pointer) => {
        const companionPath = path.resolve(pointer.path);
        return {
          match: { companionPath, repositoryId: pointer.repositoryId },
          exists: await pathIsDirectory(companionPath),
        };
      }),
    );
    const linked = (exists: boolean) =>
      uniqueByCompanion(links.filter((link) => link.exists === exists).map((link) => link.match));
    return {
      matches: linked(true),
      missing: linked(false).map((match) => ({
        companionPath: match.companionPath,
        message: `the companion folder is missing; its link is kept. Run \`${FRAMEWORK_NAME} companion link\` in ${found.repoRoot} to replace it.`,
      })),
    };
  }
}

interface RepoLocalLinks {
  matches: CompanionMatch[];
  /** Linked companions whose folder does not exist; their pointers stay in the file. */
  missing: CompanionResolutionFailure[];
}

const reportedMissingFolders = new Set<string>();

/** Prints each missing linked folder on stderr, once per process. */
export function reportMissingFolders(failures: CompanionResolutionFailure[]): void {
  for (const { companionPath, message } of failures) {
    if (reportedMissingFolders.has(companionPath)) continue;
    reportedMissingFolders.add(companionPath);
    console.error(`${FRAMEWORK_NAME}: ${companionPath}: ${message}`);
  }
}

function uniqueByCompanion(matches: CompanionMatch[]): CompanionMatch[] {
  const seenCompanionPaths = new Set<string>();
  return matches.filter((match) => {
    if (seenCompanionPaths.has(match.companionPath)) return false;
    seenCompanionPaths.add(match.companionPath);
    return true;
  });
}

type NonEmpty<T> = [T, ...T[]];

function isNonEmpty<T>(items: T[]): items is NonEmpty<T> {
  return items.length > 0;
}

function resolvedTo(matches: NonEmpty<CompanionMatch>): CompanionResolutionResult {
  return {
    match: matches[0],
    ambiguousMatches: matches.length > 1 ? matches : [],
    failures: [],
  };
}

const repoLocalScanSkipDirNames = () =>
  new Set([
    ".git",
    repoLocalDirName(),
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".venv",
    "venv",
    "target",
    ".cache",
  ]);

/** Records a Repository Link without wrapping. Throws on the first failed entry. */
export async function writeRepoLocalRegistryEntry(
  repoPath: string,
  companionPath: string,
  repository: LinkedRepository,
  source: CompanionSource,
): Promise<void> {
  const { outcomes } = await project("link", { repoPath, companionPath, repository, source });
  const failure = firstFailure(outcomes);
  if (failure) throw failure.error ?? new Error(`failed to project ${failure.path}`);
}

/**
 * The Repository Link the nearest repo-local registry records; null when it names
 * another live Checkout of the clone, as a `.mate/` folder copied from it does.
 * A link naming a missing folder is returned.
 */
export async function findRepoLocalLinkedRepository(cwd: string): Promise<LinkedRepository | null> {
  const found = await findRepoLocalRegistryFile(cwd);
  if (!found) return null;

  try {
    const raw = await fs.readFile(found.registryPath, "utf8");
    const parsed = parse(raw) as Partial<RepoLocalRegistry> | null;
    if (!parsed?.repository) return null;
    const repository = normalizeLinkedRepository(parsed.repository);
    return namesOtherCheckout(found.repoRoot, repository.path) ? null : repository;
  } catch {
    return null;
  }
}

/**
 * The checkout holding `cwd`, with the repository id of its repo-local link, when
 * that link points at `companionPath`; null otherwise. Never writes.
 */
export async function findRepoLocalLinkTo(
  cwd: string,
  companionPath: string,
): Promise<LinkedRepository | null> {
  const found = await findRepoLocalRegistryFile(cwd);
  if (!found) return null;
  try {
    const parsed = parse(await fs.readFile(found.registryPath, "utf8")) as {
      companions?: unknown;
    } | null;
    const pointers = Array.isArray(parsed?.companions)
      ? (parsed.companions as Partial<RepoLocalCompanionPointer>[])
      : [];
    const companion = await realOrResolved(companionPath);
    for (const pointer of pointers) {
      if (typeof pointer?.path !== "string" || typeof pointer.repositoryId !== "string") continue;
      if ((await realOrResolved(pointer.path)) === companion) {
        return { id: pointer.repositoryId, path: found.repoRoot };
      }
    }
  } catch {}
  return null;
}

/** Walks up from `cwd` looking for the nearest ancestor holding a repo-local registry file. */
export async function findRepoLocalRegistryFile(
  cwd: string,
): Promise<RepoLocalRegistryFile | null> {
  for (const dir of ancestorDirectories(cwd)) {
    const candidate = repoLocalRegistryPath(dir);
    try {
      if ((await fs.stat(candidate)).isFile()) return { repoRoot: dir, registryPath: candidate };
    } catch {}
  }
  return null;
}

/** Finds repo-local registries strictly beneath `rootPath`, skipping noisy directories. */
export async function findDescendantRepoLocalRegistries(rootPath: string): Promise<string[]> {
  const resolvedRootPath = path.resolve(rootPath);
  const pending = [resolvedRootPath];
  const registryCandidates: Array<{ registryPath: string; shadowedPath: string }> = [];
  const skipDirNames = repoLocalScanSkipDirNames();

  while (pending.length > 0) {
    const currentPath = pending.pop();
    if (!currentPath) continue;

    const entries = await fs.readdir(currentPath, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const entryPath = path.join(currentPath, entry.name);
      if (entry.name === repoLocalDirName()) {
        if (currentPath !== resolvedRootPath) {
          registryCandidates.push({
            registryPath: path.join(entryPath, "config", "registry.yaml"),
            shadowedPath: currentPath,
          });
        }
        continue;
      }
      if (skipDirNames.has(entry.name)) continue;

      pending.push(entryPath);
    }
  }

  const shadowedPaths = await Promise.all(
    registryCandidates.map(async ({ registryPath, shadowedPath }) =>
      (await readLinkRegistry(registryPath)) ? shadowedPath : null,
    ),
  );
  return shadowedPaths.filter((candidate): candidate is string => candidate !== null).toSorted();
}
