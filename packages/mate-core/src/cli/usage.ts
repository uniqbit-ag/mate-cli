import { getActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import {
  findServiceCommand,
  serviceCommandForms,
  type ServiceCommandForm,
} from "../tools/setup/service-registry";
import { COMMAND_CATALOG, OVERVIEW, type CommandHelp, type HelpRow } from "./command-catalog";
import { descriptions, heading, outputStyle, type OutputStyle } from "./output";
import { pluginCommandRows } from "./plugin-commands";

const stdoutStyle = () => outputStyle(process.stdout);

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

/** `mate help`: every command in named groups, without options. */
export function usage(style: OutputStyle = stdoutStyle()): string {
  const packageName =
    getActiveDistribution().config.update?.packageName ?? `@uniqbit/${FRAMEWORK_NAME}`;
  const groups = OVERVIEW.map(({ title, rows }, index) => {
    const last = index === OVERVIEW.length - 1;
    const all = [...rows.map(typed), ...(last ? pluginCommandRows() : [])];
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

export function findCommandHelp(path: string): CommandHelp | undefined {
  return COMMAND_CATALOG.find((entry) => entry.path === path);
}

/** The subcommands of `group` with a pointer to their options. */
export function subcommandList(group: string, style: OutputStyle = stdoutStyle()): string {
  const rows = COMMAND_CATALOG.filter((entry) => entry.path.startsWith(`${group} `)).map((entry) =>
    typed([
      group === "cap" ? entry.syntax[0]! : entry.path,
      entry.summary ?? entry.description.replace(/\.$/, ""),
    ]),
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
  const { syntax, options = [] } = findCommandHelp(path)!;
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

/**
 * The help of one built-in command, subcommand or service command, such as `companion link`.
 * `undefined` when no command has that path.
 */
export function commandUsage(path: string, style: OutputStyle = stdoutStyle()): string | undefined {
  const entry = findCommandHelp(path);
  if (!entry) {
    const service = findServiceCommand(path);
    return service ? serviceUsage(serviceCommandForms([service]), style) : undefined;
  }
  const syntax = entry.syntax.map((line) => heading(`${FRAMEWORK_NAME} ${line}`, style)).join("\n");
  if (entry.group) return [syntax, entry.description, subcommandList(path, style)].join("\n\n");
  return [
    syntax,
    entry.description,
    ...(entry.args ? [section("Arguments", entry.args, style)] : []),
    ...(entry.options ? [section("Options", entry.options, style)] : []),
    ...(entry.details ? [section(entry.details.title, entry.details.rows, style)] : []),
    ...(entry.notes ? [entry.notes.join("\n")] : []),
  ].join("\n\n");
}

/** `mate help all`: the help of every command, each page as `mate help <command>` prints it. */
export function allCommandUsage(style: OutputStyle = stdoutStyle()): string {
  const services = serviceCommandForms();
  return [
    ...COMMAND_CATALOG.map(({ path }) => commandUsage(path, style)!),
    ...(services.length > 0 ? [serviceUsage(services, style)] : []),
  ].join("\n\n\n");
}

/** The help for the longest command that `words` starts with, such as `artifact submit acme-login`. */
export function closestCommandUsage(
  words: readonly string[],
  style: OutputStyle = stdoutStyle(),
): string | undefined {
  for (let length = words.length; length > 0; length -= 1) {
    const help = commandUsage(words.slice(0, length).join(" "), style);
    if (help !== undefined) return help;
  }
  return undefined;
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

const MAX_EDITS = 2;

/** The one built-in top-level command at most two edits from `word`; a tie suggests nothing. */
export function suggestCommand(word: string): string | undefined {
  const near = COMMAND_CATALOG.filter(({ path }) => !path.includes(" "))
    .map(({ path }) => ({ path, edits: editDistance(word, path) }))
    .filter(({ edits }) => edits <= MAX_EDITS)
    .toSorted((left, right) => left.edits - right.edits);
  return near[0] && near[0].edits !== near[1]?.edits ? near[0].path : undefined;
}

export function unknownCommandLines(word: string): string[] {
  const suggestion = suggestCommand(word);
  return [
    `Unknown command: ${word}`,
    ...(suggestion ? [`Did you mean \`${FRAMEWORK_NAME} ${suggestion}\`?`] : []),
    `Run \`${FRAMEWORK_NAME} help\` for all commands.`,
  ];
}
