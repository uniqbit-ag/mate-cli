import type { PluginInstallDeps } from "../src/tools/setup/dynamic-plugins/install";

export function fakePluginInstallDeps(overrides: PluginInstallDeps): Required<PluginInstallDeps> {
  return {
    runNpmInstall: overrides.runNpmInstall ?? (async () => ({ ok: true })),
    runNpmUpdate: overrides.runNpmUpdate ?? (async () => ({ ok: true })),
  };
}
