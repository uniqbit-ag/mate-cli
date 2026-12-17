import { FRAMEWORK_NAME } from "../framework";
import {
  findCommandHelp,
  leadingCommand,
  type CommandHelp,
  type OptionRow,
} from "./command-catalog";
import { closest, usageHint } from "./usage";

/** An option or argument the command does not take. `hint` is the help that follows the message. */
export class OptionError extends Error {
  override name = "OptionError";
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

/** What one call of a command was given. Asking for an option its help does not list throws. */
export interface Options {
  /** The arguments that are neither options nor their values, in order. */
  args: string[];
  has(name: string): boolean;
  /** The value of `name`; the last one when it was given more than once. */
  value(name: string): string | undefined;
  /** Every value of `name`, in order. */
  values(name: string): string[];
}

interface Declared {
  row: OptionRow;
  takesValue: boolean;
}

/** `--flag=value` as its flag and value; any other argument alone. */
function splitInlineValue(arg: string): [flag: string, value?: string] {
  const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
  return equals < 0 ? [arg] : [arg.slice(0, equals), arg.slice(equals + 1)];
}

const OPTION_SHAPE = /^--[\w-]+(?:=\S*)?$/;

/** The entry whose options and arguments `entry` takes. */
export const declarer = (entry: CommandHelp): CommandHelp =>
  entry.optionsOf ? findCommandHelp(entry.optionsOf)! : entry;

/** The options the command at `entry` accepts, by name, without those it refuses with a pointer. */
export function declaredOptions(entry: CommandHelp): Map<string, Declared> {
  const declared = new Map<string, Declared>();
  for (const row of declarer(entry).options ?? []) {
    const [name = "", value] = row[0].split(" ");
    if (entry.insteadOf?.[name]) continue;
    declared.set(name, { row, takesValue: value !== undefined && !value.startsWith("[") });
  }
  return declared;
}

function unknownOption(name: string, entry: CommandHelp, names: readonly string[]): OptionError {
  const instead = entry.insteadOf?.[name];
  const suggestion = closest(name, names);
  return new OptionError(
    `Unknown option: ${name}`,
    [
      ...(instead ? [instead] : suggestion ? [`Did you mean \`${suggestion}\`?`] : []),
      `Run \`${FRAMEWORK_NAME} ${entry.path} --help\` for its options.`,
    ].join("\n"),
  );
}

/**
 * Reads the arguments of the command at `path` by the options and arguments its help lists.
 * Throws an {@link OptionError} for anything else, and for an option without its value.
 */
export function readOptions(path: string, argv: readonly string[]): Options {
  const entry = findCommandHelp(path);
  if (!entry) throw new Error(`no command is declared at "${path}"`);
  const declared = declaredOptions(entry);
  const given = new Map<string, string[]>();
  const switches = new Map<string, boolean>();
  const args: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("-") || arg === "-") {
      args.push(arg);
      continue;
    }
    const [name, inline] = splitInlineValue(arg);
    const option = declared.get(name);
    if (!option) throw unknownOption(name, entry, [...declared.keys()]);
    if (!option.takesValue) {
      if (inline !== undefined && inline !== "true" && inline !== "false") {
        throw new OptionError(`${name} takes no value; got "${inline}".`, usageHint(path));
      }
      switches.set(name, inline !== "false");
      continue;
    }
    const freeText = option.row[2] === "free-text";
    const value = inline ?? argv[index + 1];
    const missing = freeText
      ? value === undefined
      : !value || (inline === undefined && OPTION_SHAPE.test(value));
    if (missing) throw new OptionError(`${name} needs a value: ${option.row[0]}`, usageHint(path));
    if (inline === undefined) index += 1;
    given.set(name, [...(given.get(name) ?? []), value!]);
  }

  if (args.length > 0 && !declarer(entry).args) {
    throw new OptionError(`Unexpected argument: ${args[0]}`, usageHint(path));
  }

  const listed = (name: string): string => {
    if (!declared.has(name)) throw new Error(`the help of "${path}" lists no option ${name}`);
    return name;
  };
  return {
    args,
    has: (name) => switches.get(listed(name)) ?? given.has(name),
    value: (name) => given.get(listed(name))?.at(-1),
    values: (name) => given.get(listed(name)) ?? [],
  };
}

/**
 * Checks the options of a command line before the command runs. Skips a command that hands them
 * to another program and one that answers a wrong option itself, as JSON.
 */
export function checkOptions(words: readonly string[]): void {
  const command = leadingCommand(words);
  if (!command || command.entry.group || command.entry.readsOwnOptions) return;
  readOptions(command.entry.path, command.rest);
}
