import type { Candidate, CompletionEntry, CompletionValue } from "./model";

type CandidateList = "words" | "options" | "afterSeparator";

/** One line per entry that has candidates in `list`. */
export function candidateLines(
  entries: readonly CompletionEntry[],
  list: CandidateList,
  line: (path: string, candidates: readonly Candidate[]) => string,
): string[] {
  return entries
    .filter((entry) => entry[list].length > 0)
    .map((entry) => line(entry.path, entry[list]));
}

/** One line per option that takes a value, keyed by `<path>:<option>`. */
export function valueLines(
  entries: readonly CompletionEntry[],
  line: (key: string, value: string) => string,
): string[] {
  return entries.flatMap(({ path, values }) =>
    values.map(({ option, value }) => line(`${path}:${option}`, encodedValue(value))),
  );
}

/** The fixed words joined by spaces, or `:path` and `:other`, which no word can equal. */
function encodedValue(value: CompletionValue): string {
  return typeof value === "string" ? `:${value}` : value.join(" ");
}

/** The path of every command, without the place before the first one. */
export const commandPaths = (entries: readonly CompletionEntry[]): string[] =>
  entries.map(({ path }) => path).filter(Boolean);

/** The paths of the commands that take a file name. */
export const filePaths = (entries: readonly CompletionEntry[]): string[] =>
  entries.filter(({ files }) => files).map(({ path }) => path);
