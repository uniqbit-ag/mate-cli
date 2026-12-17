import { FRAMEWORK_NAME } from "../../framework";
import { commandTree } from "../command-tree";
import { isCompletionShell } from "../../lib/shell-completion-install";
import { renderCompletionScript } from "../completion/render";

export async function runCompletionCommand(args: readonly string[]): Promise<void> {
  const [shell, ...extra] = args;
  if (!isCompletionShell(shell) || extra.length > 0) {
    console.error(`Usage: ${FRAMEWORK_NAME} completion <zsh|bash|powershell>`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(renderCompletionScript(shell, commandTree(), FRAMEWORK_NAME));
}
