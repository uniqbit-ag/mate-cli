import { FRAMEWORK_NAME } from "../framework";
import { CommandFailure } from "./command-failure";
import {
  commandInputs,
  findCommandHelp,
  leadingCommand,
  type CommandHelp,
  type OptionRow,
} from "./command-catalog";
import { closest, usageHint } from "./usage";

/** An option or argument the command does not take. `hint` is the help that follows the message. */
export class OptionError extends CommandFailure {
  override name = "OptionError";
  constructor(
    message: string,
    override readonly hint: string,
  ) {
    super(message, hint);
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
  /** Every value of `names` with its option, in the order they were given. */
  inOrder<Name extends string>(...names: Name[]): [name: Name, value: string][];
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

/** The options the command at `entry` accepts, by name, without those it refuses with a pointer. */
export function declaredOptions(entry: CommandHelp): Map<string, Declared> {
  const declared = new Map<string, Declared>();
  for (const row of commandInputs(entry).options ?? []) {
    const [name = "", value] = row[0].split(" ");
    declared.set(name, { row, takesValue: value !== undefined && !value.startsWith("[") });
  }
  return declared;
}

function mostArguments(entry: CommandHelp): number {
  const { args = [] } = commandInputs(entry);
  return args.some(([name]) => name.includes("...")) ? Infinity : args.length;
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
  const given: [name: string, value: string][] = [];
  const switches = new Map<string, boolean>();
  const args: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      args.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-" || (entry.dashArgs && !arg.startsWith("--"))) {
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
    given.push([name, value!]);
  }

  const extra = args[mostArguments(entry)];
  if (extra !== undefined && !entry.refusesExtraArgs) {
    throw new OptionError(`Unexpected argument: ${extra}`, usageHint(path));
  }

  const listed = (name: string): string => {
    if (!declared.has(name)) throw new Error(`the help of "${path}" lists no option ${name}`);
    return name;
  };
  const inOrder = <Name extends string>(...names: Name[]): [Name, string][] => {
    names.forEach(listed);
    return given.filter((pair): pair is [Name, string] => names.includes(pair[0] as Name));
  };
  const values = (name: string): string[] => inOrder(name).map(([, value]) => value);
  return {
    args,
    has: (name) => switches.get(listed(name)) ?? values(name).length > 0,
    value: (name) => values(name).at(-1),
    values,
    inOrder,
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

/** The command and arguments a line names, without its options and their values. */
export function commandWords(words: readonly string[]): string[] {
  const command = leadingCommand(words);
  if (!command) return words.filter((word) => !word.startsWith("-"));
  const declared = declaredOptions(command.entry);
  const args: string[] = [];
  for (let index = 0; index < command.rest.length; index += 1) {
    const word = command.rest[index]!;
    if (!word.startsWith("-")) args.push(word);
    else if (declared.get(word)?.takesValue) index += 1;
  }
  return [...command.entry.path.split(" "), ...args];
}
