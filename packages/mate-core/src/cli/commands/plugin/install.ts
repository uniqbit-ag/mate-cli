import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { resolveInstallContext } from "../../../lib/install";
import { backfillHubAllowedAgents } from "../../../lib/orchestrator/companion-hub";
import { ConfigStore } from "../../../lib/orchestrator/config-store";
import type { FrameworkConfig, PluginDeclaration } from "../../../lib/orchestrator/types";
import { applySetupCompatibilities, syncCompanionFiles } from "../../../tools/setup";
import {
  describeUnknownAudience,
  readAudienceSelection,
  resolveAudience,
} from "../../../tools/setup/dynamic-plugins/audiences";
import { hydrateDynamicPlugins } from "../../../tools/setup/dynamic-plugins/hydrate";
import type { PluginInstallDeps } from "../../../tools/setup/dynamic-plugins/install";
import {
  committedDeclarationProblems,
  declareLocalPlugin,
} from "../../../tools/setup/dynamic-plugins/local";
import { readUserPluginFollowUp } from "../../../tools/setup/dynamic-plugins/loader";
import { userPluginsFilePath } from "../../../tools/setup/dynamic-plugins/paths";
import {
  installUserPlugins,
  isRegisteredCompanion,
} from "../../../tools/setup/dynamic-plugins/user";
import { installPluginWorkspaces } from "../../../tools/setup/dynamic-plugins/workspaces";
import { readOptions } from "../../options";
import { usageHint } from "../../usage";
import { success } from "../../output";
import { print } from "../../print";
import { reportPluginInstallResults, reportPluginWorkspaces } from "../install";
import { frameworkConfigPath } from "../../../runtime/framework";

export function parsePackageSpec(spec: string): { package: string; version: string } {
  const atIndex = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
  if (atIndex === -1) return { package: spec, version: "latest" };
  return { package: spec.slice(0, atIndex), version: spec.slice(atIndex + 1) };
}

function withDeclaration(
  declarations: PluginDeclaration[],
  packageName: string,
  version: string,
): PluginDeclaration[] {
  const existing = declarations.find((declaration) => declaration.package === packageName);
  if (existing?.version === version) return declarations;
  if (!existing) return [...declarations, { package: packageName, version }];
  return declarations.map((declaration) =>
    declaration.package === packageName ? { ...declaration, version } : declaration,
  );
}

function absoluteFileSpec(version: string, cwd: string): string {
  if (!version.startsWith("file:") || version.startsWith("file://")) return version;
  const target = version.slice("file:".length);
  if (target.startsWith("~/") || path.isAbsolute(target)) return version;
  return `file:${path.resolve(cwd, target)}`;
}

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const MAX_FOLLOW_UP_LENGTH = 200;

/** The first line of a plugin's `mate.followUp`, without escape sequences or control characters. */
export function sanitizeFollowUp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const [firstLine = ""] = value.split(/\r\n|\r|\n|\u2028|\u2029/);
  const line = stripVTControlCharacters(firstLine).replace(CONTROL_CHARACTERS, "").trim();
  const cut = Array.from(line).slice(0, MAX_FOLLOW_UP_LENGTH).join("").trim();
  return cut.length > 0 ? cut : null;
}

export interface PluginInstallCommandDeps {
  cwd?: string;
  installDeps?: PluginInstallDeps;
  setupHub?: (companionPath: string, config: FrameworkConfig) => Promise<void>;
  syncCompanion?: (companionPath: string, config: FrameworkConfig) => Promise<unknown>;
}

/**
 * @command mate plugin install [--local | --user] <package>[@version]
 * @description Declares `<package>` in the companion's (or hub's) `framework.yaml`
 * `plugins:` list (adding it, or updating its version if already declared)
 * and installs it immediately into the shared workspace, the same way
 * `mate install` would on its next run: with the selected audience's
 * plugins, and without any other audience's. A successful install in a
 * companion then syncs the companion's agent runtime settings, as
 * `mate install` does.
 * @flags
 * - `--local` — declare the package in the untracked `.mate/config/framework.local.yaml` and install it into the ignored `.mate/local-plugins/`, for this machine only. No tracked file names it. A relative `file:` path is resolved from the current directory and written as an absolute path. Refused in a hub and for a package `framework.yaml` declares.
 * - `--user` — declare the package in `~/.mate/config/plugins.yaml` and install the declared set into `~/.mate/user-plugins/`, for every registered companion on this machine. Runs from any folder; without a package it installs the declared set and prunes removed entries. Prints the plugin's `mate.followUp` last and never runs it.
 */
export async function runPluginInstallCommand(
  argv: string[],
  deps: PluginInstallCommandDeps = {},
): Promise<boolean> {
  const options = readOptions("plugin install", argv);
  const local = options.has("--local");
  const user = options.has("--user");
  const [spec] = options.args;
  if (local && user) {
    print.error("--local and --user cannot be combined.", usageHint("plugin install"));
    process.exitCode = 1;
    return false;
  }
  if (user) return runUserPluginInstall(spec, deps);
  if (!spec) {
    print.error("plugin install needs a package.", usageHint("plugin install"));
    process.exitCode = 1;
    return false;
  }
  const cwd = deps.cwd ?? process.cwd();
  const parsed = parsePackageSpec(spec);
  const packageName = parsed.package;
  const version = local ? absoluteFileSpec(parsed.version, cwd) : parsed.version;

  const context = await resolveInstallContext(cwd);
  if (context.kind === "ambiguous") {
    print.error(context.message ?? "several companions match this directory.");
    process.exitCode = 1;
    return false;
  }
  if ((context.kind !== "companion" && context.kind !== "hub") || !context.companionPath) {
    print.error(
      "`plugin install` requires a companion or hub context; run it from inside a linked working repository or a hub root.",
    );
    process.exitCode = 1;
    return false;
  }

  let audience: string | null = null;
  if (context.kind === "companion") {
    const resolved = resolveAudience(context.config, readAudienceSelection(process.env));
    if (!resolved.ok) {
      print.error(describeUnknownAudience(resolved));
      process.exitCode = 1;
      return false;
    }
    audience = resolved.active;
  }

  let nextConfig = context.config;
  if (local) {
    const problems = await declareLocalPlugin(
      context.companionPath,
      context.config,
      packageName,
      version,
    );
    if (problems.length > 0) {
      print.error(problems.map((problem) => problem.message).join("\n"));
      process.exitCode = 1;
      return false;
    }
  } else {
    const problems = await committedDeclarationProblems(
      context.companionPath,
      context.config,
      packageName,
    );
    if (problems.length > 0) {
      print.error(problems.map((problem) => problem.message).join("\n"));
      process.exitCode = 1;
      return false;
    }
    const configPath = frameworkConfigPath(context.companionPath);
    const store = new ConfigStore(configPath);
    const nextPlugins = withDeclaration(context.config.plugins ?? [], packageName, version);
    nextConfig = { ...context.config, plugins: nextPlugins };
    const agentsBackfilled = context.kind === "hub" && backfillHubAllowedAgents(nextConfig);
    if (nextPlugins !== context.config.plugins || agentsBackfilled) {
      await store.save(nextConfig);
    }
  }

  const outcome = await installPluginWorkspaces(context.companionPath, nextConfig, audience, {
    installDeps: deps.installDeps,
  });
  const { results } = outcome;
  reportPluginWorkspaces(outcome);
  reportPluginInstallResults(results, (plugin) => success(`Installed plugin ${plugin}`));
  const succeeded =
    results.find((result) => result.package === packageName)?.status !== "failed" &&
    !results.some((result) => result.refused);
  await hydrateDynamicPlugins({ companionPath: context.companionPath });
  if (context.kind === "hub") {
    await (
      deps.setupHub ??
      ((companionPath, config) =>
        applySetupCompatibilities(companionPath, config, "sync", undefined, undefined, "hub"))
    )(context.companionPath, nextConfig);
  }
  if (context.kind === "companion" && succeeded) {
    await (deps.syncCompanion ?? syncCompanionFiles)(context.companionPath, nextConfig);
  }

  return succeeded;
}

async function runUserPluginInstall(
  spec: string | undefined,
  deps: PluginInstallCommandDeps,
): Promise<boolean> {
  const cwd = deps.cwd ?? process.cwd();
  const parsed = spec ? parsePackageSpec(spec) : null;
  const outcome = await installUserPlugins(
    parsed && { package: parsed.package, version: absoluteFileSpec(parsed.version, cwd) },
    deps.installDeps,
  );
  if (outcome.status === "busy") {
    print.error(outcome.message);
    process.exitCode = 1;
    return false;
  }
  if (outcome.status === "refused") {
    print.error(outcome.problems.map((problem) => problem.message).join("\n"));
    process.exitCode = 1;
    return false;
  }
  reportPluginInstallResults(outcome.results, (plugin) => success(`Installed plugin ${plugin}`));
  if (outcome.results.length === 0)
    print.info(`No user plugins declared in ${userPluginsFilePath()}.`);
  if (outcome.results.some((result) => result.status === "failed")) {
    process.exitCode = 1;
    return false;
  }

  const context = await resolveInstallContext(cwd).catch(() => null);
  if (
    context?.kind === "companion" &&
    context.companionPath &&
    (await isRegisteredCompanion(context.companionPath))
  ) {
    await hydrateDynamicPlugins({ companionPath: context.companionPath });
    await (deps.syncCompanion ?? syncCompanionFiles)(context.companionPath, context.config);
  }

  const followUp = parsed && sanitizeFollowUp(await readUserPluginFollowUp(parsed.package));
  if (followUp) print.info(followUp);
  return true;
}
