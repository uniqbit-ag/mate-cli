import {
  commandError,
  type Fact,
  facts,
  failure,
  heading,
  success,
  suggestions,
  warning,
} from "./output";

/**
 * Where printed text goes, each call as whole lines. `out` is `console.log`, because Bun cuts off a
 * pending `process.stdout.write` to a pipe when the process exits; `err` is not `console.error`,
 * because Bun paints that red.
 */
export const channels = {
  out: (text: string): void => console.log(text),
  err: (text: string): void => void process.stderr.write(`${text}\n`),
};

/** Everything a command prints for people: results on stdout, notes and problems on stderr. */
export const logger = {
  info: (text = ""): void => channels.out(text),
  heading: (text: string): void => channels.out(heading(text)),
  success: (message: string): void => channels.out(success(message)),
  facts: (rows: readonly Fact[]): void => channels.out(facts(rows)),
  suggestions: (rows: readonly Fact[]): void => channels.out(suggestions(rows)),
  /** Unstyled text on stderr. */
  note: (text: string): void => channels.err(text),
  warning: (message: string): void => channels.err(warning(message)),
  /** An error whose text already names its source. */
  failure: (message: string): void => channels.err(failure(message)),
  error: (message: string): void => channels.err(commandError(message)),
  /** An error that also makes the command fail. */
  fail: (message: string): void => {
    channels.err(commandError(message));
    process.exitCode = 1;
  },
};
