import { logger } from "../../logger";
import { FRAMEWORK_NAME } from "../../../framework";
import { commandError, failure, outputStyle } from "../../output";
import { subcommandList } from "../../usage";

type SubcommandHandlers = Readonly<Record<string, () => void | Promise<void>>>;

interface SubcommandOutput {
  emitErr?: (line: string) => void;
  /** Replaces `<a|b>` in the missing-subcommand hint. */
  synopsis?: string;
}

/**
 * Runs `group`'s handler for `subcommand`. A missing subcommand names the
 * group's subcommands; an unknown one names itself and prints the group's list.
 */
export async function runSubcommand(
  group: string,
  subcommand: string | undefined,
  handlers: SubcommandHandlers,
  output: SubcommandOutput = {},
): Promise<void> {
  if (subcommand && Object.hasOwn(handlers, subcommand)) {
    await handlers[subcommand]!();
    return;
  }
  const emitErr = output.emitErr ?? logger.note;
  process.exitCode = 1;
  if (!subcommand) {
    const synopsis = output.synopsis ?? `<${Object.keys(handlers).join("|")}>`;
    emitErr(
      commandError(`${group} command required. Use \`${FRAMEWORK_NAME} ${group} ${synopsis}\`.`),
    );
    return;
  }
  emitErr(failure(`Unknown ${group} command: ${subcommand}`));
  emitErr(`\n${subcommandList(group, outputStyle(process.stderr))}`);
}
