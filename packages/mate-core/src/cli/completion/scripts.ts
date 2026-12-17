import { bashScript } from "./bash";
import { fishScript } from "./fish";
import { completionEntries, type CompletionEntry } from "./model";
import { powershellScript } from "./powershell";
import { COMPLETION_SHELLS, type CompletionShell } from "./shells";
import { zshScript } from "./zsh";

const RENDERERS: Record<CompletionShell, (entries: readonly CompletionEntry[]) => string> = {
  bash: bashScript,
  zsh: zshScript,
  fish: fishScript,
  powershell: powershellScript,
};

/** The completion script of `shell`. */
export function completionScript(
  shell: CompletionShell,
  entries: readonly CompletionEntry[] = completionEntries(),
): string {
  return RENDERERS[shell](entries);
}

/** The script of every shell, from one reading of the catalog. */
export function completionScripts(): { shell: CompletionShell; content: string }[] {
  const entries = completionEntries();
  return COMPLETION_SHELLS.map((shell) => ({ shell, content: completionScript(shell, entries) }));
}
