import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import { mateHome } from "../../../runtime/runtime-directory";

export type PluginOrigin =
  | { kind: "base" }
  | { kind: "audience"; name: string }
  | { kind: "local" }
  | { kind: "user" };

export const BASE_PLUGIN_ORIGIN: PluginOrigin = { kind: "base" };
export const LOCAL_PLUGIN_ORIGIN: PluginOrigin = { kind: "local" };
export const USER_PLUGIN_ORIGIN: PluginOrigin = { kind: "user" };

/** The origin of an audience selection; `null` selects the base plugins. */
export function audienceOrigin(audience: string | null): PluginOrigin {
  return audience === null ? BASE_PLUGIN_ORIGIN : { kind: "audience", name: audience };
}

/**
 * A plugin workspace (package.json, lockfile, node_modules): the shared one
 * for base plugins, `audiences/<name>/` below it for one audience's, the
 * ignored `.mate/local-plugins/` for this machine's, or `~/.mate/user-plugins/`,
 * whatever the companion, for the user's.
 */
export function dynamicPluginsWorkspaceRoot(
  companionPath: string,
  origin: PluginOrigin = BASE_PLUGIN_ORIGIN,
): string {
  if (origin.kind === "user") return userPluginsWorkspaceRoot();
  const frameworkRoot = path.join(companionPath, `.${FRAMEWORK_NAME}`);
  if (origin.kind === "local") return path.join(frameworkRoot, "local-plugins");
  const shared = path.join(frameworkRoot, "plugins");
  return origin.kind === "base" ? shared : path.join(shared, "audiences", origin.name);
}

export function userPluginsWorkspaceRoot(): string {
  return path.join(mateHome(), "user-plugins");
}

export function userPluginsFilePath(): string {
  return path.join(mateHome(), "config", "plugins.yaml");
}

export function audienceWorkspacesRoot(companionPath: string): string {
  return path.join(dynamicPluginsWorkspaceRoot(companionPath), "audiences");
}

/** Root of one installed package inside a workspace's node_modules. */
export function workspacePackageRoot(workspaceRoot: string, packageName: string): string {
  return path.join(workspaceRoot, "node_modules", ...packageName.split("/"));
}

export function pluginPackageRoot(
  companionPath: string,
  packageName: string,
  origin: PluginOrigin = BASE_PLUGIN_ORIGIN,
): string {
  return workspacePackageRoot(dynamicPluginsWorkspaceRoot(companionPath, origin), packageName);
}

export function pluginLocalOverridesPath(companionPath: string): string {
  return path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "plugins.local.yaml");
}

export function localPluginsFilePath(companionPath: string): string {
  return path.join(companionPath, LOCAL_PLUGINS_FILE_GITIGNORE_ENTRY);
}

export const PLUGIN_LOCAL_OVERRIDES_GITIGNORE_ENTRY = `.${FRAMEWORK_NAME}/config/plugins.local.yaml`;

export const PLUGIN_WORKSPACE_NPMRC_GITIGNORE_ENTRY = `.${FRAMEWORK_NAME}/plugins/.npmrc`;

export const PLUGIN_AUDIENCE_NPMRC_GITIGNORE_ENTRY = `.${FRAMEWORK_NAME}/plugins/audiences/*/.npmrc`;

export const LOCAL_PLUGINS_FILE_GITIGNORE_ENTRY = `.${FRAMEWORK_NAME}/config/framework.local.yaml`;

export const LOCAL_PLUGINS_WORKSPACE_GITIGNORE_ENTRY = `.${FRAMEWORK_NAME}/local-plugins/`;
