import { commandError, warning } from "./output";

/**
 * Where printed text goes, each call as whole lines. `out` is `console.log`, because Bun cuts off a
 * pending `process.stdout.write` to a pipe when the process exits; `err` is not `console.error`,
 * because Bun paints that red.
 */
export const channels = {
  out: (text: string): void => console.log(text),
  err: (text: string): void => void process.stderr.write(`${text}\n`),
};

/**
 * Everything a command prints for people. It only prints: the command formats its text with
 * `./output` and sets its own exit code.
 */
export const print = {
  /** Printed on stderr, and only when `MATE_DEBUG` is set. */
  debug: (text: string): void => {
    if (process.env.MATE_DEBUG) channels.err(text);
  },
  /** A result, on stdout. */
  info: (text = ""): void => channels.out(text),
  /** Unstyled text on stderr, which keeps stdout clean for `--json`. */
  note: (text: string): void => channels.err(text),
  warning: (message: string): void => channels.err(warning(message)),
  /** `detail` follows the error unstyled, such as a hint or the usage. */
  error: (message: string, detail?: string): void =>
    channels.err(detail ? `${commandError(message)}\n${detail}` : commandError(message)),
};
