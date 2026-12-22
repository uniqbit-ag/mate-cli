import { getActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import {
  findServiceCommand,
  serviceCommandForms,
  type ServiceCommandForm,
} from "../tools/setup/service-registry";
import {
  COMMAND_CATALOG,
  commandInputs,
  findCommandHelp,
  leadingCommand,
  OVERVIEW,
  OVERVIEW_OPTIONS,
  type CommandHelp,
  type HelpRow,
  type OptionRow,
} from "./command-catalog";
import { descriptions, heading, PLAIN_STYLE, type OutputStyle } from "./output";
import { pluginCommandRows } from "./plugin-commands";

const typed = ([name, text]: HelpRow): HelpRow => [`${FRAMEWORK_NAME} ${name}`, text];

function section(title: string, rows: readonly HelpRow[], style: OutputStyle): string {
  return `${heading(title, style)}\n${descriptions(rows, style)}`;
}

function serviceUsage(forms: readonly ServiceCommandForm[], style: OutputStyle): string {
  return forms
    .flatMap(({ syntax, details }) => [
      heading(`${FRAMEWORK_NAME} ${syntax}`, style),
      ...details.map((line) => descriptions([[line, ""]], style)),
    ])
    .join("\n");
}

/** `mate help`: every command in named groups. */
export function usage(style: OutputStyle = PLAIN_STYLE): string {
  const packageName =
    getActiveDistribution().config.update?.packageName ?? `@uniqbit/${FRAMEWORK_NAME}`;
  const groups = OVERVIEW.map(({ title, paths }, index) => {
    const last = index === OVERVIEW.length - 1;
    const all = [...paths.map(overviewRow).map(typed), ...(last ? pluginCommandRows() : [])];
    return { title, rows: all, services: last ? serviceCommandForms() : [] };
  });
  const nameWidth = Math.max(
    ...groups.flatMap(({ rows }) => rows.map(([name]) => [...name].length)),
  );
  return [
    heading(`${FRAMEWORK_NAME} CLI (${packageName})`, style),
    ...groups.map(({ title, rows, services }) =>
      [
        section(
          title,
          rows.map(([name, text]): HelpRow => [name.padEnd(nameWidth), text]),
          style,
        ),
        ...services.map(({ syntax }) => descriptions([typed([syntax, ""])], style)),
      ].join("\n"),
    ),
    `Run ${FRAMEWORK_NAME} help <command> for options, or ${FRAMEWORK_NAME} help all for every page.`,
  ].join("\n\n");
}

const summaryOf = (entry: CommandHelp): string =>
  entry.summary ?? entry.description.replace(/\.$/, "");

function overviewRow(path: string): HelpRow {
  const text = summaryOf(findCommandHelp(path)!);
  const options = OVERVIEW_OPTIONS[path];
  return [path, options ? `${text} ${options}` : text];
}

/** The subcommands of `group` with a pointer to their options. */
export function subcommandList(group: string, style: OutputStyle): string {
  const rows = COMMAND_CATALOG.filter((entry) => entry.path.startsWith(`${group} `)).map((entry) =>
    typed([group === "cap" ? entry.syntax[0]! : entry.path, summaryOf(entry)]),
  );
  const notes = findCommandHelp(group)?.notes ?? [
    `Run ${FRAMEWORK_NAME} ${group} <command> --help for options.`,
  ];
  return [
    section("Commands", [...rows, ...(group === "cap" ? pluginCommandRows() : [])], style),
    notes.join("\n"),
  ].join("\n\n");
}

/**
 * The syntax of a built-in command for an error. With one form, every option is written out;
 * several forms keep `[options]`, because not every option fits each form.
 */
export function syntaxLines(path: string): string[] {
  const entry = findCommandHelp(path)!;
  const { syntax } = entry;
  const { options = [] } = commandInputs(entry);
  const lines = syntax.map((line) => `${FRAMEWORK_NAME} ${line}`);
  if (lines.length > 1) return lines;
  const [form = ""] = lines;
  const words = form.split(" ");
  const missing = options
    .filter(([name]) => !words.includes(name.split(" ")[0]!))
    .map(([name]) => `[${name}]`);
  return [[form.replace(" [options]", ""), ...missing].join(" ")];
}

/** The usage block an argument error prints for the commands at `paths`. */
export function usageHint(...paths: string[]): string {
  return `Usage: ${paths.flatMap(syntaxLines).join("\n       ")}`;
}

const optionRows = (options: readonly OptionRow[]): HelpRow[] =>
  options.map(([name, text, kind]) => [name, kind === "repeatable" ? `${text}; repeatable` : text]);

function commandPage(entry: CommandHelp, style: OutputStyle): string {
  const syntax = entry.syntax.map((line) => heading(`${FRAMEWORK_NAME} ${line}`, style)).join("\n");
  if (entry.group) {
    return [syntax, entry.description, subcommandList(entry.path, style)].join("\n\n");
  }
  const { args, options } = commandInputs(entry);
  return [
    syntax,
    entry.description,
    ...(args ? [section("Arguments", args, style)] : []),
    ...(options ? [section("Options", optionRows(options), style)] : []),
    ...(entry.details ? [section(entry.details.title, entry.details.rows, style)] : []),
    ...(entry.notes ? [entry.notes.join("\n")] : []),
  ].join("\n\n");
}

/** A help page, written once the stream it goes to is known. */
export type HelpPage = (style: OutputStyle) => string;

const startsWith = (words: readonly string[], start: readonly string[]): boolean =>
  start.every((word, index) => words[index] === word);

/** The command words of a syntax line, up to its first argument or option. */
function commandWordsOf(syntax: string): string[] {
  const words = syntax.split(" ");
  const end = words.findIndex((word) => /^[<[-]/.test(word));
  return end === -1 ? words : words.slice(0, end);
}

/**
 * The items that `words` name: those they start, else the one command they start with, so that
 * words after a plugin or service command are its arguments, as after a built-in command.
 */
function named<T>(
  items: readonly T[],
  wordsOf: (item: T) => string[],
  words: readonly string[],
): T[] {
  const started = items.filter((item) => startsWith(wordsOf(item), words));
  if (started.length > 0) return started;
  return items.filter((item) => {
    const command = wordsOf(item);
    return command.length < words.length && startsWith(words, command);
  });
}

function pluginPage(words: readonly string[]): HelpPage | undefined {
  const rows = named(pluginCommandRows(), ([name]) => name.split(" ").slice(1), words);
  return rows.length > 0 ? (style) => section("Commands", rows, style) : undefined;
}

function servicePage(words: readonly string[]): HelpPage | undefined {
  const service = findServiceCommand(words[0]);
  if (!service) return undefined;
  const forms = named(
    serviceCommandForms([service]),
    ({ syntax }) => commandWordsOf(syntax),
    words,
  );
  return forms.length > 0 ? (style) => serviceUsage(forms, style) : undefined;
}

/**
 * The help of the command `words` name: every command the overview lists, built in, of a plugin
 * or of a service. Words after a command without subcommands are its arguments and change nothing.
 */
export function commandHelp(words: readonly string[]): HelpPage | undefined {
  const command = leadingCommand(words);
  if (!command) return servicePage(words);
  const { entry, rest } = command;
  if (entry.group && rest.length > 0) return pluginPage(words);
  return (style) => commandPage(entry, style);
}

/** The help of the longest command that `words` starts with, such as `artifact` for `artifact foo`. */
export function closestCommandHelp(words: readonly string[]): HelpPage | undefined {
  for (let length = words.length; length > 0; length -= 1) {
    const help = commandHelp(words.slice(0, length));
    if (help) return help;
  }
  return undefined;
}

/** `mate help all`: the help of every command, each page as `mate help <command>` prints it. */
export function allCommandUsage(style: OutputStyle): string {
  const services = serviceCommandForms();
  return [
    ...COMMAND_CATALOG.map((entry) => commandPage(entry, style)),
    ...(services.length > 0 ? [serviceUsage(services, style)] : []),
  ].join("\n\n\n");
}

/**
 * The Levenshtein distance, computed with the Wagner-Fischer algorithm: the fewest single-letter
 * edits. Two swapped neighbours count as one edit (optimal string alignment).
 */
function levenshteinDistance(left: string, right: string): number {
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
      if (left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        current[column] = Math.min(current[column]!, beforePrevious[column - 2]! + 1);
      }
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[right.length]!;
}

const maxEdits = (word: string): number => (word.length <= 4 ? 1 : 2);

/** The one name close to `word`; a tie suggests nothing. */
export function closest(word: string, names: readonly string[]): string | undefined {
  const near = names
    .map((name) => ({ name, edits: levenshteinDistance(word, name) }))
    .filter(({ edits }) => edits <= maxEdits(word))
    .toSorted((left, right) => left.edits - right.edits);
  return near[0] && near[0].edits !== near[1]?.edits ? near[0].name : undefined;
}

/** The built-in command close to `word`: a top-level one, or the full path of one in `group`. */
export function suggestCommand(word: string, group?: string): string | undefined {
  const prefix = group ? `${group} ` : "";
  const name = closest(
    word,
    COMMAND_CATALOG.filter(({ path }) => path.startsWith(prefix))
      .map(({ path }) => path.slice(prefix.length))
      .filter((path) => !path.includes(" ")),
  );
  return name && `${prefix}${name}`;
}

/** The lines after `Unknown <group> command`: the close subcommand, if any, then the group's list. */
export function unknownSubcommandHelp(
  word: string,
  group: string,
  list: HelpPage = (style) => subcommandList(group, style),
): HelpPage {
  const suggestion = suggestCommand(word, group);
  const lead = suggestion ? `Did you mean \`${FRAMEWORK_NAME} ${suggestion}\`?\n` : "";
  return (style) => `${lead}\n${list(style)}`;
}

export function unknownCommandLines(word: string): string[] {
  const suggestion = suggestCommand(word);
  return [
    `Unknown command: ${word}`,
    ...(suggestion ? [`Did you mean \`${FRAMEWORK_NAME} ${suggestion}\`?`] : []),
    `Run \`${FRAMEWORK_NAME} help\` for all commands.`,
  ];
}
