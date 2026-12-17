import { isManagedRuntime } from "../../runtime/agent-runtimes";
import { COMMAND_CATALOG, commandInputs, type CommandHelp } from "../command-catalog";
import { declaredOptions } from "../options";

/** A word to offer, and the help text of it; empty for a plain value. */
export interface Candidate {
  name: string;
  text: string;
}

/** What an option or argument takes: one of some words, a file name, or anything else. */
export type CompletionValue = readonly string[] | "path" | "other";

/** What to offer once the words before the cursor name the command at `path`. */
export interface CompletionEntry {
  /** The words after `mate`; empty before the first one. */
  path: string;
  /** For a word that does not start with `-`. */
  words: readonly Candidate[];
  /** File names fit the same place as `words`. */
  files: boolean;
  /** For a word that starts with `-`. */
  options: readonly Candidate[];
  /** For any word after `--`. */
  afterSeparator: readonly Candidate[];
  /** The options that take the next word as their value. */
  values: readonly { option: string; value: CompletionValue }[];
}

const PATH_PLACEHOLDERS = new Set(["path", "dir", "folder", "bundle", "file", "source"]);
const WORD = /^[a-z][a-z0-9-]*$/;

/** Reads a placeholder of the help, such as `<code|cursor>`, `[<path>...]` or `openspec`. */
export function placeholderValue(placeholder: string): CompletionValue {
  if (WORD.test(placeholder)) return [placeholder];
  const inner = /^[<[]+([^<>[\]]+?)(?:\.\.\.)?[>\]]+(?:\.\.\.\]?)?$/.exec(placeholder)?.[1];
  if (inner === undefined) return "other";
  const parts = inner.split("|");
  if (parts.some((part) => PATH_PLACEHOLDERS.has(part))) return "path";
  return parts.length > 1 && parts.every((part) => WORD.test(part)) ? parts : "other";
}

const HELP: Candidate = { name: "--help", text: "Show the help of this command" };

const textOf = ({ summary, description }: CommandHelp): string =>
  summary ?? description.replace(/\.$/, "");

const plain = (name: string): Candidate => ({ name, text: "" });

/** The commands one word below `path`. */
function commandsBelow(catalog: readonly CommandHelp[], path: string): Candidate[] {
  const prefix = path ? `${path} ` : "";
  return catalog
    .filter((entry) => entry.path.startsWith(prefix))
    .map((entry) => ({ name: entry.path.slice(prefix.length), text: textOf(entry) }))
    .filter(({ name }) => !name.includes(" "));
}

function commandEntry(catalog: readonly CommandHelp[], command: CommandHelp): CompletionEntry {
  const declared = [...declaredOptions(command)];
  const options = declared.map(([name, { row }]): Candidate => ({ name, text: row[1] }));
  if (isManagedRuntime(command.path)) {
    return {
      path: command.path,
      words: [],
      files: true,
      options: [],
      afterSeparator: options,
      values: [],
    };
  }
  const below = commandsBelow(catalog, command.path);
  const args = (commandInputs(command).args ?? []).map(([name]) => placeholderValue(name));
  const choices = args.flatMap((value) => (typeof value === "string" ? [] : value.map(plain)));
  const answersHelp = command.path !== "cap openspec";
  const offered = answersHelp ? [...options, HELP] : options;
  const takesOnlyOptions = below.length === 0 && args.length === 0;
  return {
    path: command.path,
    words: takesOnlyOptions ? offered : [...below, ...choices],
    files: args.includes("path"),
    options: offered,
    afterSeparator: [],
    values: declared
      .filter(([, { takesValue }]) => takesValue)
      .map(([option, { row }]) => ({
        option,
        value: placeholderValue(row[0].slice(option.length + 1)),
      })),
  };
}

const helpEntry = (path: string, words: Candidate[]): CompletionEntry => ({
  path,
  words,
  files: false,
  options: [],
  afterSeparator: [],
  values: [],
});

/** `mate help` takes the words of every command. */
function helpEntries(catalog: readonly CommandHelp[]): CompletionEntry[] {
  return [
    helpEntry("help", [
      { name: "all", text: "Show the help of every command" },
      ...commandsBelow(catalog, ""),
    ]),
    ...catalog.map(({ path }) => helpEntry(`help ${path}`, commandsBelow(catalog, path))),
  ];
}

/** Everything the completion scripts offer, the place before the first command first. */
export function completionEntries(
  catalog: readonly CommandHelp[] = COMMAND_CATALOG,
): CompletionEntry[] {
  return [
    {
      path: "",
      words: [...commandsBelow(catalog, ""), { name: "help", text: "Show the help of a command" }],
      files: false,
      options: [
        { name: "--help", text: "Show all commands" },
        { name: "--version", text: "Show the version" },
      ],
      afterSeparator: [],
      values: [],
    },
    ...catalog.map((command) => commandEntry(catalog, command)),
    ...helpEntries(catalog),
  ];
}
