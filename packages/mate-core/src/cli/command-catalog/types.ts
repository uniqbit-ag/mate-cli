/** A command, argument or option, and what it does. Commands are written without the `mate` prefix. */
export type HelpRow = readonly [name: string, text: string];

export interface CommandHelp {
  /** The words after `mate`, such as `companion link`. */
  path: string;
  /** Text in the list of the command's group; `description` without its full stop by default. */
  summary?: string;
  syntax: readonly string[];
  description: string;
  /** Has subcommands: its help lists the entries below it instead of options. */
  group?: boolean;
  args?: readonly HelpRow[];
  options?: readonly HelpRow[];
  details?: { title: string; rows: readonly HelpRow[] };
  notes?: readonly string[];
}
