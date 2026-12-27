import path from "node:path";
import { describe, expect, test } from "bun:test";

import {
  audienceOrigin,
  audienceWorkspacesRoot,
  dynamicPluginsWorkspaceRoot,
  pluginLocalOverridesPath,
  pluginPackageRoot,
  USER_PLUGIN_ORIGIN,
  userPluginsFilePath,
  PLUGIN_AUDIENCE_NPMRC_GITIGNORE_ENTRY,
  PLUGIN_LOCAL_OVERRIDES_GITIGNORE_ENTRY,
  PLUGIN_WORKSPACE_NPMRC_GITIGNORE_ENTRY,
} from "./paths";

describe("plugin paths", () => {
  test("the shared workspace lives under .mate/plugins", () => {
    expect(dynamicPluginsWorkspaceRoot("/companion")).toBe(
      path.normalize("/companion/.mate/plugins"),
    );
  });

  test("package roots resolve into the shared workspace's node_modules", () => {
    expect(pluginPackageRoot("/companion", "@acme/custom-plugin")).toBe(
      path.normalize("/companion/.mate/plugins/node_modules/@acme/custom-plugin"),
    );
    expect(pluginPackageRoot("/companion", "plain-plugin")).toBe(
      path.normalize("/companion/.mate/plugins/node_modules/plain-plugin"),
    );
  });

  test("an audience workspace lives under .mate/plugins/audiences/<name>", () => {
    expect(dynamicPluginsWorkspaceRoot("/companion", audienceOrigin(null))).toBe(
      path.normalize("/companion/.mate/plugins"),
    );
    expect(dynamicPluginsWorkspaceRoot("/companion", audienceOrigin("ba"))).toBe(
      path.normalize("/companion/.mate/plugins/audiences/ba"),
    );
    expect(audienceWorkspacesRoot("/companion")).toBe(
      path.normalize("/companion/.mate/plugins/audiences"),
    );
  });

  test("an audience plugin's package root resolves into its audience workspace", () => {
    expect(pluginPackageRoot("/companion", "@acme/reader", audienceOrigin("ba"))).toBe(
      path.normalize("/companion/.mate/plugins/audiences/ba/node_modules/@acme/reader"),
    );
  });

  test("the user workspace and file follow HOME, whatever the companion", () => {
    const home = process.env.HOME;
    process.env.HOME = "/tmp/acme-home";
    try {
      expect(dynamicPluginsWorkspaceRoot("/companion", USER_PLUGIN_ORIGIN)).toBe(
        path.normalize("/tmp/acme-home/.mate/user-plugins"),
      );
      expect(pluginPackageRoot("/other", "@acme/notes", USER_PLUGIN_ORIGIN)).toBe(
        path.normalize("/tmp/acme-home/.mate/user-plugins/node_modules/@acme/notes"),
      );
      expect(userPluginsFilePath()).toBe(
        path.normalize("/tmp/acme-home/.mate/config/plugins.yaml"),
      );
    } finally {
      process.env.HOME = home;
    }
  });

  test("local overrides live in .mate/config/plugins.local.yaml", () => {
    expect(pluginLocalOverridesPath("/companion")).toBe(
      path.normalize("/companion/.mate/config/plugins.local.yaml"),
    );
  });

  test("gitignore entry constants match the local override and local npmrc paths", () => {
    expect(PLUGIN_LOCAL_OVERRIDES_GITIGNORE_ENTRY).toBe(".mate/config/plugins.local.yaml");
    expect(PLUGIN_WORKSPACE_NPMRC_GITIGNORE_ENTRY).toBe(".mate/plugins/.npmrc");
    expect(PLUGIN_AUDIENCE_NPMRC_GITIGNORE_ENTRY).toBe(".mate/plugins/audiences/*/.npmrc");
  });
});
