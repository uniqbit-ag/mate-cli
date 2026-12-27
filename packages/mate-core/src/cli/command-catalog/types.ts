/** A command or argument, and what it does. Commands are written without the `mate` prefix. */
export type HelpRow = readonly [name: string, text: string];

/**
 * An option as `--name`, or `--name <value>` when it takes one, and what it does. This is also what
 * `readOptions` reads the command line by. A `free-text` value may be empty or start with `--`.
 */
export type OptionRow = readonly [name: string, text: string, kind?: "repeatable" | "free-text"];

export interface CommandHelp {
  /** The words after `mate`, such as `companion link`. */
  path: string;
  /** Text in `mate help` and its group's list; `description` without its full stop by default. */
  summary?: string;
  syntax: readonly string[];
  description: string;
  /** Has subcommands: its help lists the entries below it instead of options. */
  group?: boolean;
  /** The arguments, one row each; more are refused unless a row's name holds `...`. */
  args?: readonly HelpRow[];
  /** An argument may start with a single dash, such as a session id. */
  dashArgs?: boolean;
  /** Refuses too many arguments itself, as JSON. */
  refusesExtraArgs?: boolean;
  options?: readonly OptionRow[];
  /** Options still accepted without effect; the help does not list them. */
  retiredOptions?: readonly OptionRow[];
  /** The path of the command whose options and arguments this one takes. */
  optionsOf?: string;
  /** For an option this command does not have: what to run instead. */
  insteadOf?: Readonly<Record<string, string>>;
  /** Passes its options on to another program, or answers a wrong one itself as JSON. */
  readsOwnOptions?: boolean;
  details?: { title: string; rows: readonly HelpRow[] };
  notes?: readonly string[];
}
