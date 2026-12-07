import { runSubcommand } from "../shared/subcommands";
import { runWorkingCleanupCommand } from "./cleanup";
import { runWorkingLinkCommand } from "./link";
import { runWorkingWorktreeCommand } from "./worktree";

export async function runWorkingCommand(
  subcommand: string | undefined,
  argv: string[],
): Promise<void> {
  await runSubcommand("working", subcommand, {
    link: () => runWorkingLinkCommand(argv),
    cleanup: () => runWorkingCleanupCommand(argv),
    worktree: () => runWorkingWorktreeCommand(argv),
  });
}
