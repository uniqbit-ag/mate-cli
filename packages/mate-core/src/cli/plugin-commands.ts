import { getActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import { resolveInstallContext } from "../lib/install";
import type { FrameworkConfig } from "../lib/orchestrator/types";
import type { Plugin, PluginCliCommand } from "../tools/setup/plugin";
import type { HelpRow } from "./command-catalog";
import { descriptions, failure, heading, outputStyle } from "./output";

function namespaceOf(plugin: Plugin): string {
  return plugin.cliNamespace ?? plugin.id;
}

function pluginForNamespace(namespace: string): Plugin | undefined {
  return getActiveDistribution()
    .registry.getAll()
    .find((candidate) => namespaceOf(candidate) === namespace);
}

/**
 * Dispatch `<distribution> cap <namespace> <name>` to a plugin-declared CLI
 * command. Returns true when the namespace belongs to a plugin that declares
 * CLI commands (the invocation is then fully handled here, including
 * `--help`/`-h` and unknown-subcommand errors); false when no plugin claims the namespace so
 * the caller can report an unknown command. Framework `cap` subcommands are
 * dispatched before this is consulted, so they can never be shadowed.
 *
 * Commands are mounted independently of plugin selection: the MCP descriptors
 * written during setup must stay launchable even when enablement is evaluated
 * lazily. Commands guard their own preconditions.
 */
export async function runPluginCliCommand(
  namespace: string,
  commandName: string | undefined,
  argv: string[],
): Promise<boolean> {
  const plugin = pluginForNamespace(namespace);
  const commands = plugin?.cliCommands;
  if (!plugin || !commands || commands.length === 0) return false;

  if (commandName === "--help" || commandName === "-h") {
    console.log(usageFor(plugin));
    return true;
  }

  const command = findPluginCliCommand(namespace, commandName);
  if (!command) {
    console.error(
      failure(
        commandName
          ? `Unknown command: cap ${namespace} ${commandName}`
          : `Missing subcommand for: cap ${namespace}`,
      ),
    );
    console.error(usageFor(plugin, process.stderr));
    process.exitCode = 1;
    return true;
  }

  await command.run(argv);
  return true;
}

/**
 * Look up a plugin-declared CLI command without running it. Used by `main` to
 * detect plugin-owned invocations early — plugin commands own their stdout
 * (e.g. an MCP server speaking JSON-RPC), so the CLI must not print banners
 * before dispatching to one.
 */
export function findPluginCliCommand(
  namespace: string | undefined,
  commandName: string | undefined,
): PluginCliCommand | undefined {
  if (!namespace || !commandName) return undefined;
  return pluginForNamespace(namespace)?.cliCommands?.find(
    (candidate) => candidate.name === commandName,
  );
}

export interface EnsureCapabilityEnabledDeps {
  loadConfig?: () => Promise<FrameworkConfig>;
}

/**
 * Guard for plugin CLI commands: verifies the owning plugin's capability is
 * enabled in the resolved companion configuration. On failure it prints a
 * message naming the capability and how to enable it, sets a non-zero exit
 * code, and returns false so the command can bail out without side effects.
 */
export async function ensureCapabilityEnabled(
  pluginId: string,
  deps: EnsureCapabilityEnabledDeps = {},
): Promise<boolean> {
  const distribution = getActiveDistribution();
  const plugin = distribution.registry.getAll().find((candidate) => candidate.id === pluginId);
  const loadConfig = deps.loadConfig ?? (async () => (await resolveInstallContext()).config);
  if (plugin?.isEnabled(await loadConfig())) return true;

  const name = FRAMEWORK_NAME;
  console.error(
    failure(
      `${name}: the "${pluginId}" capability is not enabled for this companion. ` +
        `Enable it via \`${name} companion setup\`.`,
    ),
  );
  process.exitCode = 1;
  return false;
}

function commandRows(plugin: Plugin): HelpRow[] {
  return (plugin.cliCommands ?? []).map((command) => [
    `${FRAMEWORK_NAME} cap ${namespaceOf(plugin)} ${command.name}`,
    command.description,
  ]);
}

function usageFor(plugin: Plugin, stream: { isTTY?: boolean } = process.stdout): string {
  const style = outputStyle(stream);
  return [heading("Commands", style), descriptions(commandRows(plugin), style)].join("\n");
}

/** The `cap` commands of every registered plugin, compiled in or declared by the companion. */
export function pluginCommandRows(): HelpRow[] {
  return getActiveDistribution().registry.getAll().flatMap(commandRows);
}
