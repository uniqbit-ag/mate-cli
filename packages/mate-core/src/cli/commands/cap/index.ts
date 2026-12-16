import { runOpenspecCapCommand } from "./openspec";
import { failure, outputStyle } from "../../output";
import { runPluginCliCommand } from "../../plugin-commands";
import { subcommandList } from "../../usage";

const RETIRED_CAP_COMMANDS = new Set(["graphify", "tokensave", "index", "sync"]);

/**
 * @command mate cap <capability> [...args]
 * @description Dispatches to a capability-scoped subcommand: `openspec`
 * (forwards `[...args]` to the bundled OpenSpec CLI, scoped to the resolved
 * companion/working repo), or plugin-declared CLI commands as
 * `mate cap <namespace> <command>`. Prints usage and sets a non-zero exit code
 * when no capability name or an unknown one is given.
 */
export async function runCapCommand(
  capabilityName: string | undefined,
  args: string[],
): Promise<void> {
  if (!capabilityName) {
    process.stderr.write(
      `${failure("mate: capability name required. Use `mate cap openspec [...args]`.")}\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (capabilityName === "openspec") {
    await runOpenspecCapCommand(args);
    return;
  }

  if (await runPluginCliCommand(capabilityName, args[0], args.slice(1))) return;
  const retired = RETIRED_CAP_COMMANDS.has(capabilityName);
  const error = retired
    ? `mate: \`mate cap ${capabilityName}\` was removed because the TokenSave and Graphify capabilities are no longer supported.`
    : `mate: unknown capability command: ${capabilityName}`;
  process.stderr.write(`${failure(error)}\n`);
  if (!retired) process.stderr.write(`\n${subcommandList("cap", outputStyle(process.stderr))}\n`);
  process.exitCode = 1;
}
