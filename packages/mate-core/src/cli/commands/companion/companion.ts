import { runSubcommand } from "../shared/subcommands";
import { runCompanionLinkCommand } from "./link";
import { runCompanionRegisterCommand } from "./register";
import { runCompanionPrepareCommand } from "./prepare";
import { runSetupCommand } from "../setup";
import { runCompanionListCommand } from "./list";
import { runCompanionSyncCommand } from "./sync";
import { runCompanionUpdateCommand } from "./update";
import { runWorkspaceOpenCommand } from "./open";
import { runCompanionTuiCommand } from "./tui";

export async function runCompanionCommand(
  subcommand: string | undefined,
  argv: string[],
): Promise<void> {
  await runSubcommand("companion", subcommand, {
    link: () => runCompanionLinkCommand(argv),
    register: () => runCompanionRegisterCommand(argv),
    prepare: () => runCompanionPrepareCommand(argv),
    setup: () => runSetupCommand(argv),
    list: () => runCompanionListCommand(argv),
    sync: () => runCompanionSyncCommand(),
    update: () => runCompanionUpdateCommand(argv),
    open: () => runWorkspaceOpenCommand(argv),
    tui: () => runCompanionTuiCommand(),
  });
}
