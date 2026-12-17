import { confirmPrompt } from "../lib/components/confirm-prompt";
import { releaseTerminal } from "../lib/live-progress";

export function confirm(
  prompt: string,
  options: { defaultYes?: boolean } = {},
  ask: typeof confirmPrompt = confirmPrompt,
): Promise<boolean> {
  releaseTerminal();
  return ask(prompt, options);
}
