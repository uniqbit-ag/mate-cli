import { boldCommands, commandError, outputStyle, warning, type OutputStyle } from "./output";

/**
 * Where printed text goes, each call as whole lines. `out` is `console.log`, because Bun cuts off a
 * pending `process.stdout.write` to a pipe when the process exits; `err` is not `console.error`,
 * because Bun paints that red.
 */
export const channels = {
  out: (text: string): void => console.log(text),
  err: (text: string): void => void process.stderr.write(`${text}\n`),
};

/** Text, or how to write it in the style of the stream it is printed on. */
export type Printed = string | ((style: OutputStyle) => string);

/** `text` as it reads on `stream`, for output that does not go through {@link print}. */
export function textFor(text: Printed, stream: { isTTY?: boolean }): string {
  return typeof text === "string" ? text : text(outputStyle(stream));
}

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
  info: (text: Printed = ""): void => channels.out(textFor(text, process.stdout)),
  /** Unstyled text on stderr, which keeps stdout clean for `--json`. */
  note: (text: string): void => channels.err(text),
  warning: (message: string): void => channels.err(warning(message)),
  /** `detail` follows the error without a mark, such as a hint or the usage. */
  error: (message: string, detail?: Printed): void =>
    channels.err(
      detail
        ? `${commandError(message)}\n${boldCommands(textFor(detail, process.stderr))}`
        : commandError(message),
    ),
};
