import { main } from "./cli/main";
import { setActiveDistribution, type DistributionConfig } from "./distribution";
import { FRAMEWORK_NAME } from "./framework";
import { currentSession } from "./lib/session-attribution";
import { runRecordingFailure } from "./runtime/command-friction";
import { createMateSkillsPlugin } from "./tools/setup/capabilities/mate-skills";
import { createMcpManagerPlugin } from "./tools/setup/capabilities/mcp-manager";
import { createBunPlugin } from "./tools/setup/package-managers/bun";
import { createUvPlugin } from "./tools/setup/package-managers/uv";
import type { PluginRegistration } from "./tools/setup/plugin";
import { createGitignorePlugin } from "./tools/setup/plugins/gitignore";
import { PluginRegistry } from "./tools/setup/registry";

export interface CreateMateOptions {
  config: DistributionConfig;
  plugins: PluginRegistration[];
  /** Optional entry-point override for embedders that need to control CLI execution. */
  main?: typeof main;
}

export interface MateCli {
  config: DistributionConfig;
  registry: PluginRegistry;
  run(argv?: string[]): Promise<void>;
}

/**
 * Assemble a distribution from an identity config and plugin registration
 * entries. Distributions choose their plugin set; the framework always adds
 * bun as the required runtime substrate, uv for the capabilities that install
 * through it (enabled only by them, e.g. Graphify), the `mcp-manager`
 * Capability (enabled by a `mcpManager` section), plus gitignore management
 * named after the framework identity (built last since it reads the full
 * plugin set). Returns the runnable CLI.
 */
export function createMate({ config, plugins, main: runMain = main }: CreateMateOptions): MateCli {
  const registry = new PluginRegistry([
    ...plugins,
    // Mate's general skills: always enabled, never selected, never saved.
    { plugin: createMateSkillsPlugin(), policy: "default" },
    { plugin: createBunPlugin(), policy: "required" },
    { plugin: createUvPlugin(), policy: "optional" },
    createMcpManagerPlugin(),
    createGitignorePlugin(FRAMEWORK_NAME),
  ]);
  setActiveDistribution({ config, registry });
  return {
    config,
    registry,
    run: async (argv = process.argv) =>
      runRecordingFailure(
        {
          args: argv.slice(2),
          session: currentSession(process.env),
          mateVersion: config.version,
        },
        () => runMain(argv),
      ),
  };
}
