import fs from "node:fs/promises";

import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import {
  pluginInstallCommand,
  readAudienceSelection,
  readEffectiveEntries,
  readFrameworkRawOrNull,
} from "./audiences";
import { validateDeclaration } from "./declarations";
import { readLoadableEntriesWithUser } from "./user";
import { loadDynamicPlugin, type DynamicPluginLoadDeps } from "./loader";
import { pluginPackageRoot, type PluginOrigin } from "./paths";

export interface PluginVerificationFailure {
  package: string;
  reason: string;
}

export interface PluginInspection {
  failures: PluginVerificationFailure[];
  /** User plugins are optional: their problems warn instead of failing. */
  warnings: PluginVerificationFailure[];
  capabilities: string[];
}

export interface PluginInspectionDeps extends DynamicPluginLoadDeps {
  includeLocal?: boolean;
}

/**
 * Strict, installation-free check of every effective plugin (base plus the
 * active `MATE_AUDIENCE`; inactive audiences are not checked): installed
 * and loadable with the effective environment. Unlike hydration it fails
 * closed on the first-class problems ordinary commands only warn about.
 */
export async function verifyDeclaredPlugins(
  companionPath: string,
  deps: DynamicPluginLoadDeps = {},
): Promise<PluginVerificationFailure[]> {
  return (await inspectDeclaredPlugins(companionPath, deps)).failures;
}

function notInstalledReason(origin: PluginOrigin): string {
  if (origin.kind === "user") {
    return `not installed; run \`${pluginInstallCommand(origin)}\` to install it`;
  }
  const install =
    origin.kind === "local"
      ? pluginInstallCommand(origin)
      : `${pluginInstallCommand(origin)} --yes --frozen-plugins`;
  return `not installed; run setup (\`${install}\`) to install it`;
}

export async function inspectDeclaredPlugins(
  companionPath: string,
  deps: PluginInspectionDeps = {},
): Promise<PluginInspection> {
  const env = deps.env ?? process.env;
  const audience = readAudienceSelection(env);
  const { entries, problems, userProblems } = deps.includeLocal
    ? await readLoadableEntriesWithUser(
        companionPath,
        await readFrameworkRawOrNull(companionPath),
        audience,
      )
    : {
        entries: await readEffectiveEntries(companionPath, audience),
        problems: [],
        userProblems: [],
      };

  const failures: PluginVerificationFailure[] = problems.map((problem) => ({
    package: problem.package ?? "(local plugins)",
    reason: problem.message,
  }));
  const warnings: PluginVerificationFailure[] = userProblems.map((problem) => ({
    package: problem.package ?? "(user plugins)",
    reason: problem.message,
  }));
  const capabilities: string[] = [];
  const declarations: Array<{ declaration: PluginDeclaration; origin: PluginOrigin }> = [];
  for (const { entry, origin } of entries) {
    const { declaration, error } = validateDeclaration(entry);
    if (declaration) declarations.push({ declaration, origin });
    else failures.push({ package: "(malformed entry)", reason: error ?? "invalid plugins entry" });
  }

  for (const { declaration, origin } of declarations) {
    const name = declaration.package;
    const problemsOf = origin.kind === "user" ? warnings : failures;
    const installed = await fs
      .access(pluginPackageRoot(companionPath, name, origin))
      .then(() => true)
      .catch(() => false);
    if (!installed) {
      problemsOf.push({ package: name, reason: notInstalledReason(origin) });
      continue;
    }
    const result = await loadDynamicPlugin(companionPath, declaration, { ...deps, env }, origin);
    if (!result.ok) problemsOf.push({ package: name, reason: result.warning });
    else if (result.plugin.kind === "capability") capabilities.push(result.plugin.id);
  }
  return { failures, warnings, capabilities };
}
