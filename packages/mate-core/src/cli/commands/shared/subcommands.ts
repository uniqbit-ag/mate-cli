import { FRAMEWORK_NAME } from "../../../framework";
import { usage } from "../../usage";

export type SubcommandHandlers = Readonly<Record<string, () => unknown>>;

export interface SubcommandOutput {
  emitErr?: (line: string) => void;
  usage?: () => string;
  /** Replaces `<a|b>` in the missing-subcommand hint. */
  synopsis?: string;
}

/**
 * Runs `group`'s handler for `subcommand`. A missing subcommand names the
 * group's subcommands; an unknown one names itself and prints the usage.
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
  const emitErr = output.emitErr ?? console.error;
  process.exitCode = 1;
  if (!subcommand) {
    const synopsis = output.synopsis ?? `<${Object.keys(handlers).join("|")}>`;
    emitErr(
      `${FRAMEWORK_NAME}: ${group} command required. Use \`${FRAMEWORK_NAME} ${group} ${synopsis}\`.`,
    );
    return;
  }
  emitErr(`Unknown ${group} command: ${subcommand}`);
  emitErr((output.usage ?? usage)());
}
