import fs from "node:fs/promises";
import path from "node:path";

import {
  CompanionResolver,
  type CompanionResolutionResult,
  findRepoLocalLinkedRepository,
} from "./repository-link";
import { ConfigStore, defaultConfig, mergeWithDefaults } from "./config-store";
import { GlobalConfigStore } from "./global-config-store";
import type { FrameworkConfig, LinkedRepository } from "./types";
import { CompanionUnavailableError, missingFoldersError } from "./companion-unavailable";
import { frameworkConfigPath, readFrameworkKind } from "../../runtime/framework";

/** Root classification shared by install and doctor. `core` = no configured root. */
export type RootKind = "core" | "working" | "companion" | "hub";

export type RootOrigin = "env" | "registry" | "local" | "none";

export interface RootContext {
  /** Kind of the resolved configured root (from `config.type`), or `core`. */
  kind: RootKind;
  origin: RootOrigin;
  rootPath?: string;
  /** Merged config of the resolved root; absent for `core`. */
  config?: FrameworkConfig;
  repositoryId?: string;
  /** Repo-local `registry.yaml` repository entry for cwd, when present. */
  linkedRepository: LinkedRepository | null;
  resolution: CompanionResolutionResult;
  /** Why the companion cannot be used, with the remedies: its `framework.yaml` or every linked folder is missing. */
  unavailable?: string;
}

export interface RootContextDeps {
  globalConfigStore?: GlobalConfigStore;
  /** `false` resolves without writing the repo-local registry. */
  write?: boolean;
}

const emptyResolution = (): CompanionResolutionResult => ({
  match: null,
  ambiguousMatches: [],
  failures: [],
});

function kindForConfig(config: Pick<FrameworkConfig, "type">): Exclude<RootKind, "core"> {
  return config.type === "hub" ? "hub" : config.type === "working" ? "working" : "companion";
}

/** The kind a folder's own `framework.yaml` names; null without one. A file that cannot be read or parsed counts as a companion's. */
export async function localRootKind(folder: string): Promise<Exclude<RootKind, "core"> | null> {
  const declared = await readFrameworkKind(folder);
  if (declared.kind === "absent") return null;
  return declared.kind === "declared" ? declared.type : "companion";
}

async function loadRootConfig(
  rootPath: string,
  failures: CompanionResolutionResult["failures"],
): Promise<{ config: FrameworkConfig; unavailable?: string }> {
  const configPath = frameworkConfigPath(rootPath);
  try {
    return { config: mergeWithDefaults(await new ConfigStore(configPath).load()) };
  } catch (error) {
    if (!(error instanceof CompanionUnavailableError)) throw error;
    failures.push({ companionPath: rootPath, message: `${configPath} is missing.` });
    return { config: mergeWithDefaults(defaultConfig()), unavailable: error.message };
  }
}

export async function resolveRootContext(
  cwd = process.cwd(),
  deps: RootContextDeps = {},
): Promise<RootContext> {
  const resolvedCwd = path.resolve(cwd);
  const linkedRepository = await findRepoLocalLinkedRepository(resolvedCwd);

  const envRootPath = process.env.MATE_ARTIFACT_PATH;
  if (envRootPath) {
    const rootPath = path.resolve(envRootPath);
    const resolution = emptyResolution();
    const { config, unavailable } = await loadRootConfig(rootPath, resolution.failures);
    return {
      kind: kindForConfig(config),
      origin: "env",
      rootPath,
      config,
      unavailable,
      repositoryId: process.env.MATE_REPO_ID ?? linkedRepository?.id,
      linkedRepository,
      resolution,
    };
  }

  const resolver = new CompanionResolver(deps.globalConfigStore ?? new GlobalConfigStore());
  const resolution = await resolver.resolveWithDiagnostics(resolvedCwd, { write: deps.write });
  if (resolution.match) {
    const rootPath = resolution.match.companionPath;
    const { config, unavailable } = await loadRootConfig(rootPath, resolution.failures);
    return {
      kind: kindForConfig(config),
      origin: "registry",
      rootPath,
      config,
      unavailable,
      repositoryId:
        (resolution.standIn ? undefined : linkedRepository?.id) ?? resolution.match.repositoryId,
      linkedRepository,
      resolution,
    };
  }

  const missingFolders = resolution.failures.map((failure) => failure.companionPath);
  const everyLinkMissing =
    missingFolders.length > 0 ? missingFoldersError(missingFolders).message : undefined;
  const localRoot = await findConfiguredRoot(resolvedCwd);
  if (localRoot) {
    const { config, unavailable } = await loadRootConfig(localRoot, resolution.failures);
    const kind = kindForConfig(config);
    return {
      kind,
      unavailable: unavailable ?? (kind === "working" ? everyLinkMissing : undefined),
      origin: "local",
      rootPath: localRoot,
      config,
      linkedRepository,
      resolution,
    };
  }

  return {
    kind: "core",
    origin: "none",
    linkedRepository,
    resolution,
    unavailable: everyLinkMissing,
  };
}

async function findConfiguredRoot(cwd: string): Promise<string | null> {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      await fs.access(frameworkConfigPath(dir));
      return dir;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
