import { logger } from "../../logger";
import { runArtifactApplyContextCommand } from "./apply-context";
import { runArtifactArchiveCommand } from "./delivery/archive";
import { runArtifactLinkCommand } from "./delivery/link";
import { runArtifactResolveCommand } from "./delivery/resolve";
import { runArtifactSubmitCommand } from "./delivery/submit";
import { runArtifactTakeCommand } from "./delivery/take";
import { runArtifactPublishCommand } from "./finish";
import { runArtifactPendingCommand } from "./pending";
import { runArtifactProjectCommand } from "./project/command";
import { runSubcommand } from "../shared/subcommands";

/**
 * Pre-rename spelling of `publish`. Kept so companions whose materialized skills were
 * written before the rename keep working until they re-sync.
 */
const DEPRECATED_PUBLISH_ALIAS = "finish";

/**
 * @command mate artifact <subcommand>
 * @description Dispatches to the supported `artifact` subcommands. Prints usage
 * and sets a non-zero exit code for a missing or unrecognized subcommand.
 */
export async function runArtifactCommand(
  subcommand: string | undefined,
  argv: string[],
): Promise<void> {
  if (subcommand === DEPRECATED_PUBLISH_ALIAS) {
    logger.note(
      "mate: `artifact finish` is deprecated and will be removed; use `artifact publish`.",
    );
    await runArtifactPublishCommand(argv);
    return;
  }
  await runSubcommand("artifact", subcommand, {
    publish: () => runArtifactPublishCommand(argv),
    pending: () => runArtifactPendingCommand(argv),
    link: () => runArtifactLinkCommand(argv),
    submit: () => runArtifactSubmitCommand(argv),
    archive: () => runArtifactArchiveCommand(argv),
    take: () => runArtifactTakeCommand(argv),
    resolve: () => runArtifactResolveCommand(argv),
    project: () => runArtifactProjectCommand(argv),
    "apply-context": () => runArtifactApplyContextCommand(argv),
  });
}
