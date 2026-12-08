import { runSubcommand } from "../shared/subcommands";
import { type PluginInstallCommandDeps, runPluginInstallCommand } from "./install";

export async function runPluginCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: PluginInstallCommandDeps = {},
): Promise<void> {
  await runSubcommand(
    "plugin",
    subcommand,
    {
      install: async () => {
        if (!(await runPluginInstallCommand(argv, deps))) process.exitCode = 1;
      },
    },
    { synopsis: "install <package>" },
  );
}
