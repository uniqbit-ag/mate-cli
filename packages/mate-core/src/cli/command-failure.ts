import { print } from "./print";

/**
 * Ends a command with exit code 1: `main` prints `message`, then `hint`, as an error. Throw it
 * instead of calling `process.exit`, which cuts off output still on its way to a pipe.
 */
export class CommandFailure extends Error {
  override name = "CommandFailure";
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** Prints a {@link CommandFailure} and sets exit code 1; false, printing nothing, for any other error. */
export function reportCommandFailure(error: unknown): boolean {
  if (!(error instanceof CommandFailure)) return false;
  print.error(error.message, error.hint);
  process.exitCode = 1;
  return true;
}
