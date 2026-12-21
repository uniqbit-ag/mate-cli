import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { FRAMEWORK_NAME } from "../../../framework";
import { realOrResolved } from "../../../lib/fs-utils";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import { withPathLock } from "../../../runtime/companion-lock";
import { mateHome } from "../../../runtime/runtime-directory";
import { committedPluginPackages, type OriginPluginEntry } from "./audiences";
import { validateDeclaration } from "./declarations";
import {
  installDeclaredPlugins,
  type PluginInstallDeps,
  type PluginInstallResult,
} from "./install";
import {
  dropStaleTarballInstall,
  readLoadableEntries,
  supportsLocalPlugins,
  upsertPluginEntry,
  type LocalPluginProblem,
} from "./local";
import { USER_PLUGIN_ORIGIN, userPluginsFilePath, userPluginsWorkspaceRoot } from "./paths";
import { errnoCode } from "../../../runtime/errno";

export interface UserPluginEntry {
  declaration: PluginDeclaration;
  /** Absolute companion paths, as written. */
  excludedCompanions: string[];
}

export interface UserPluginRead {
  /** Usable entries. Any problem leaves none. */
  entries: UserPluginEntry[];
  problems: LocalPluginProblem[];
}

const NO_USER_PLUGINS: UserPluginRead = { entries: [], problems: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileProblem(messages: string[]): UserPluginRead {
  return {
    entries: [],
    problems: [{ message: `${userPluginsFilePath()}: ${messages.join("; ")}` }],
  };
}

function readEntry(entry: unknown): { entry?: UserPluginEntry; error?: string } {
  if (!isRecord(entry))
    return { error: `ignoring malformed plugins entry: ${JSON.stringify(entry)}` };
  const { excludedCompanions = [], ...rest } = entry;
  const { declaration, error } = validateDeclaration(rest);
  if (!declaration) return { error: error ?? "invalid plugins entry" };
  if (
    !Array.isArray(excludedCompanions) ||
    !excludedCompanions.every((item) => typeof item === "string" && path.isAbsolute(item))
  ) {
    return {
      error: `plugin "${declaration.package}": excludedCompanions must be a list of absolute paths`,
    };
  }
  return { entry: { declaration, excludedCompanions: excludedCompanions as string[] } };
}

/** Reads `~/.mate/config/plugins.yaml`. Any problem yields no entry and one problem naming the file. */
export async function readUserPlugins(): Promise<UserPluginRead> {
  let text: string;
  try {
    text = await fs.readFile(userPluginsFilePath(), "utf8");
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return NO_USER_PLUGINS;
    return fileProblem([`could not be read: ${(error as Error).message}`]);
  }

  let raw: unknown;
  try {
    raw = parse(text) as unknown;
  } catch (error) {
    return fileProblem([`not valid YAML: ${(error as Error).message}`]);
  }
  raw ??= {};
  if (!isRecord(raw)) return fileProblem(["must be a mapping with a plugins list"]);
  const unknownKeys = Object.keys(raw).filter((key) => key !== "plugins");
  if (unknownKeys.length > 0) {
    return fileProblem([`may contain only plugins; found: ${unknownKeys.join(", ")}`]);
  }
  const list = raw.plugins ?? [];
  if (!Array.isArray(list)) return fileProblem(["plugins must be a list"]);

  const entries: UserPluginEntry[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const { entry, error } = readEntry(item);
    if (!entry) errors.push(error!);
    else if (seen.has(entry.declaration.package)) {
      errors.push(`package "${entry.declaration.package}" is declared more than once`);
    } else {
      seen.add(entry.declaration.package);
      entries.push(entry);
    }
  }
  if (errors.length > 0) return fileProblem(errors);
  return { entries, problems: [] };
}

async function registeredRealPath(companionPath: string): Promise<string | null> {
  const store = new GlobalConfigStore(path.join(mateHome(), "config.yaml"));
  const registered = (await store.list().catch(() => [])).filter(
    (entry): entry is string => typeof entry === "string",
  );
  const own = await realOrResolved(companionPath);
  const real = await Promise.all(registered.map(realOrResolved));
  return real.includes(own) ? own : null;
}

/** Whether the companion's real path is registered in `~/.mate/config.yaml`. */
export async function isRegisteredCompanion(companionPath: string): Promise<boolean> {
  return (await registeredRealPath(companionPath)) !== null;
}

/**
 * The user plugins this companion may load, after its committed and local ones. None for
 * a hub, an unreadable `framework.yaml` or an unregistered companion; an entry that
 * excludes the companion, or whose package a committed or local declaration holds, is
 * dropped. Every check runs before any import.
 */
export async function readUserLoadableEntries(
  companionPath: string,
  framework: unknown,
  localPackages: Iterable<string>,
): Promise<{ entries: OriginPluginEntry[]; problems: LocalPluginProblem[] }> {
  if (!supportsLocalPlugins(framework)) return { entries: [], problems: [] };
  const read = await readUserPlugins();
  if (read.problems.length > 0 || read.entries.length === 0) {
    return { entries: [], problems: read.problems };
  }
  const own = await registeredRealPath(companionPath);
  if (!own) return { entries: [], problems: [] };

  const committed = committedPluginPackages(framework);
  const local = new Set(localPackages);
  const entries: OriginPluginEntry[] = [];
  const problems: LocalPluginProblem[] = [];
  for (const { declaration, excludedCompanions } of read.entries) {
    const excluded = await Promise.all(excludedCompanions.map(realOrResolved));
    if (excluded.includes(own)) continue;
    const winner = committed.has(declaration.package)
      ? "framework.yaml"
      : local.has(declaration.package)
        ? "framework.local.yaml"
        : null;
    if (winner) {
      problems.push({
        package: declaration.package,
        message: `user plugin "${declaration.package}" skipped: ${winner} declares it in this companion.`,
      });
      continue;
    }
    entries.push({ entry: declaration, origin: USER_PLUGIN_ORIGIN });
  }
  return { entries, problems };
}

/**
 * {@link readLoadableEntries}, then the user plugins this companion may load;
 * `userProblems` are those of the user file and its entries.
 */
export async function readLoadableEntriesWithUser(
  companionPath: string,
  framework: unknown,
  audience: string | null,
): Promise<{
  entries: OriginPluginEntry[];
  problems: LocalPluginProblem[];
  userProblems: LocalPluginProblem[];
}> {
  const loadable = await readLoadableEntries(companionPath, framework, audience);
  const localPackages = loadable.entries.flatMap(({ entry, origin }) =>
    origin.kind === "local" ? [(entry as PluginDeclaration).package] : [],
  );
  const user = await readUserLoadableEntries(companionPath, framework, localPackages);
  return {
    entries: [...loadable.entries, ...user.entries],
    problems: loadable.problems,
    userProblems: user.problems,
  };
}

/** Adds or updates one entry, keeping the file's comments. Refuses an invalid file. */
export async function declareUserPlugin(
  packageName: string,
  version: string,
): Promise<LocalPluginProblem[]> {
  const read = await readUserPlugins();
  if (read.problems.length > 0) return read.problems;
  await upsertPluginEntry(userPluginsFilePath(), packageName, version);
  return [];
}

export type UserPluginInstallOutcome =
  | { status: "busy"; message: string }
  | { status: "refused"; problems: LocalPluginProblem[] }
  | { status: "done"; results: PluginInstallResult[] };

const USER_PLUGINS_LOCK = "user-plugins";
const LOCKFILE = "package-lock.json";

async function copyIfPresent(from: string, to: string): Promise<void> {
  await fs.copyFile(from, to).catch((error: unknown) => {
    if (errnoCode(error) !== "ENOENT") throw error;
  });
}

async function restoreTreeAndClearLeftovers(workspace: string): Promise<void> {
  const parent = path.dirname(workspace);
  const base = path.basename(workspace);
  const leftovers = (await fs.readdir(parent).catch(() => [] as string[])).filter(
    (name) => name.startsWith(`${base}.next-`) || name.startsWith(`${base}.old-`),
  );
  const hasTree = await fs.stat(workspace).then(
    () => true,
    () => false,
  );
  const old = leftovers.find((name) => name.startsWith(`${base}.old-`));
  if (!hasTree && old) await fs.rename(path.join(parent, old), workspace);
  await Promise.all(
    leftovers
      .filter((name) => hasTree || name !== old)
      .map((name) => fs.rm(path.join(parent, name), { recursive: true, force: true })),
  );
}

async function installStaged(
  declarations: PluginDeclaration[],
  deps: PluginInstallDeps,
): Promise<PluginInstallResult[]> {
  const workspace = userPluginsWorkspaceRoot();
  const stage = `${workspace}.next-${process.pid}`;
  const old = `${workspace}.old-${process.pid}`;
  await restoreTreeAndClearLeftovers(workspace);
  await fs.mkdir(stage, { recursive: true });
  try {
    await copyIfPresent(path.join(workspace, "package.json"), path.join(stage, "package.json"));
    await copyIfPresent(path.join(workspace, LOCKFILE), path.join(stage, LOCKFILE));
    await dropStaleTarballInstall(stage, declarations);
    const results = await installDeclaredPlugins(stage, declarations, deps);
    if (results.some((result) => result.status === "failed")) return results;

    const hadTree = await fs
      .rename(workspace, old)
      .then(() => true)
      .catch((error: unknown) => {
        if (errnoCode(error) === "ENOENT") return false;
        throw error;
      });
    try {
      await fs.rename(stage, workspace);
    } catch (error) {
      if (hadTree) await fs.rename(old, workspace);
      throw error;
    }
    if (hadTree) await fs.rm(old, { recursive: true, force: true });
    return results;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

/**
 * `mate plugin install --user`: under the user workspace's lock, declares `spec` when
 * given, then installs the declared set into a staged tree that replaces
 * `~/.mate/user-plugins/` only when npm succeeds. A removed entry is pruned.
 */
export async function installUserPlugins(
  spec: { package: string; version: string } | null,
  deps: PluginInstallDeps = {},
): Promise<UserPluginInstallOutcome> {
  const workspace = userPluginsWorkspaceRoot();
  const locked = await withPathLock(
    USER_PLUGINS_LOCK,
    mateHome(),
    { timeoutMs: 1_000 },
    async (): Promise<UserPluginInstallOutcome> => {
      if (spec) {
        const problems = await declareUserPlugin(spec.package, spec.version);
        if (problems.length > 0) return { status: "refused", problems };
      }
      const read = await readUserPlugins();
      if (read.problems.length > 0) return { status: "refused", problems: read.problems };
      const declarations = read.entries.map((entry) => entry.declaration);
      return { status: "done", results: await installStaged(declarations, deps) };
    },
  );
  if (!locked.acquired) {
    return {
      status: "busy",
      message: `another \`${FRAMEWORK_NAME} plugin install --user\` holds the lock on ${workspace}; run it again once that one finishes.`,
    };
  }
  return locked.value;
}
