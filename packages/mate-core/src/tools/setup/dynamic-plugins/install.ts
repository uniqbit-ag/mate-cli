import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import { workspacePackageRoot } from "./paths";

export type NpmInstallRunner = (
  workspaceRoot: string,
) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };

export type NpmUpdateRunner = (
  workspaceRoot: string,
  packages: string[],
) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };

export interface PluginInstallDeps {
  runNpmInstall?: NpmInstallRunner;
  runNpmUpdate?: NpmUpdateRunner;
}

export interface PluginInstallResult {
  package: string;
  status: "installed" | "unchanged" | "failed";
  resolvedVersion?: string;
  error?: string;
  /** Mate refused before npm ran, so registry advice does not apply. */
  refused?: boolean;
}

/**
 * Runs `npm <command>` in a plugin workspace, honoring the user's ambient
 * registry/auth config. `--loglevel=error` keeps npm's own error in stderr for the report.
 * Asynchronous so a live progress row keeps rendering while npm runs.
 */
function runNpm(
  workspaceRoot: string,
  command: string,
  args: string[] = [],
): Promise<{ ok: boolean; detail?: string }> {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    const finish = (outcome: { ok: boolean; detail?: string }) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const child = spawn("npm", [command, "--no-audit", "--no-fund", "--loglevel=error", ...args], {
      cwd: workspaceRoot,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish({ ok: false, detail: error.message }));
    child.on("close", (status) => {
      if (status === 0) finish({ ok: true });
      else finish({ ok: false, detail: stderr.trim() || `npm ${command} exited with ${status}` });
    });
  });
}

/** Runs `npm install` for one plugin workspace. */
const defaultNpmInstall: NpmInstallRunner = (workspaceRoot) => runNpm(workspaceRoot, "install");

/** Version literals treated as moving targets: re-resolved via `npm update` on every run. */
const MOVING_VERSION_TAGS = new Set(["latest", "canary"]);

/** Runs `npm update <pkg...>` to force re-resolution of moving-tag-declared plugins every run. */
const defaultNpmUpdate: NpmUpdateRunner = (workspaceRoot, packages) =>
  runNpm(workspaceRoot, "update", packages);

async function readInstalledVersion(packageRoot: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as { version?: string };
    return manifest.version ?? null;
  } catch {
    return null;
  }
}

/** The `dependencies` map a workspace manifest records; empty when there is no manifest. */
export async function readWorkspaceDependencies(
  workspaceRoot: string,
): Promise<Record<string, string>> {
  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(workspaceRoot, "package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    return manifest.dependencies ?? {};
  } catch {
    return {};
  }
}

async function writeWorkspaceManifest(
  workspaceRoot: string,
  dependencies: Record<string, string>,
): Promise<void> {
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.writeFile(
    path.join(workspaceRoot, "package.json"),
    JSON.stringify({ private: true, dependencies }, null, 2) + "\n",
    "utf8",
  );
}

/**
 * Installs the declared plugins of one workspace: the shared one at
 * `.mate/plugins/` or an audience's below it. Builds a single `dependencies`
 * map (package → declared version, sorted by name) and diffs it against the
 * workspace's current `package.json` plus each package's actual installed
 * presence; an identical, fully-installed map with no moving-tag declaration
 * (`latest` or `canary`) skips the install entirely, so an empty list writes
 * nothing unless the manifest still lists dependencies to prune. Otherwise
 * the map is written and `npm install` runs once for the whole workspace.
 * Moving-tag-declared plugins additionally get an `npm update` every run,
 * regardless of whether the map changed, so they re-resolve on every run. The
 * workspace's committed `package-lock.json` is the sole reproducibility
 * record; nothing else pins versions. Private registries are never Mate's
 * concern: installs run through the operator's own ambient npm config, or a
 * project-local, gitignored `.npmrc` in the shared workspace.
 */
export async function installDeclaredPlugins(
  workspaceRoot: string,
  declarations: PluginDeclaration[],
  deps: PluginInstallDeps = {},
): Promise<PluginInstallResult[]> {
  const runNpmInstall = deps.runNpmInstall ?? defaultNpmInstall;
  const runNpmUpdate = deps.runNpmUpdate ?? defaultNpmUpdate;

  const sorted = declarations.toSorted((a, b) => a.package.localeCompare(b.package));
  const desired: Record<string, string> = {};
  for (const declaration of sorted) desired[declaration.package] = declaration.version;

  const [current, installedBefore] = await Promise.all([
    readWorkspaceDependencies(workspaceRoot),
    Promise.all(
      sorted.map((declaration) =>
        readInstalledVersion(workspacePackageRoot(workspaceRoot, declaration.package)),
      ),
    ),
  ]);

  const movingPackages = sorted
    .filter((declaration) => MOVING_VERSION_TAGS.has(declaration.version))
    .map((declaration) => declaration.package);
  const manifestMatches = JSON.stringify(desired) === JSON.stringify(current);
  const allInstalled = installedBefore.every((version) => version !== null);
  const unchanged = movingPackages.length === 0 && manifestMatches && allInstalled;

  if (unchanged) {
    return sorted.map((declaration, index) => ({
      package: declaration.package,
      status: "unchanged",
      resolvedVersion: installedBefore[index] ?? undefined,
    }));
  }

  await writeWorkspaceManifest(workspaceRoot, desired);
  const installOutcome = await runNpmInstall(workspaceRoot);
  // Failure is decided from `ok`, so an empty detail can never read as success.
  const installFailure = installOutcome.ok
    ? undefined
    : installOutcome.detail || "npm install failed";

  let updateFailure: string | undefined;
  if (movingPackages.length > 0) {
    const updateOutcome = await runNpmUpdate(workspaceRoot, movingPackages);
    updateFailure = updateOutcome.ok ? undefined : updateOutcome.detail || "npm update failed";
  }

  const resolvedVersions = await Promise.all(
    sorted.map((declaration) =>
      readInstalledVersion(workspacePackageRoot(workspaceRoot, declaration.package)),
    ),
  );

  return sorted.map((declaration, index) => {
    const isMoving = MOVING_VERSION_TAGS.has(declaration.version);
    const failure = installFailure ?? (isMoving ? updateFailure : undefined);
    if (failure !== undefined) {
      return { package: declaration.package, status: "failed", error: failure };
    }
    const resolvedVersion = resolvedVersions[index];
    if (!resolvedVersion) {
      return {
        package: declaration.package,
        status: "failed",
        error: `installed tree is missing ${declaration.package}/package.json`,
      };
    }
    // A moving tag reinstalls every run; the same version as before is no change.
    const status: PluginInstallResult["status"] =
      installedBefore[index] === resolvedVersion ? "unchanged" : "installed";
    return { package: declaration.package, status, resolvedVersion };
  });
}
