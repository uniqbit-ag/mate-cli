import { FRAMEWORK_NAME } from "../../framework";
import type { Candidate, CompletionEntry } from "./model";
import { candidateLines, commandPaths, filePaths, valueLines } from "./render";

const quote = (text: string): string => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** fish reads a description after a tab. */
const offer = (path: string, candidates: readonly Candidate[]): string => {
  const described = candidates.map(({ name, text }) => `${quote(name)} ${quote(text)}`);
  return `            case ${quote(path)}
                printf '%s\\t%s\\n' ${described.join(" ")}`;
};

/** The fish script. fish itself filters the candidates by the word at the cursor. */
export function fishScript(entries: readonly CompletionEntry[]): string {
  return `# Tab completion of ${FRAMEWORK_NAME} for fish.
function __${FRAMEWORK_NAME}_completion
    set -l tokens (commandline -opc)
    set -l current (commandline -ct)
    set -l found ''
    set -l value ''
    set -l separator ''
    for word in $tokens[2..-1]
        if test -n "$separator"
            continue
        end
        if test -n "$value"
            set value ''
            continue
        end
        if test "$word" = --
            set separator 1
            continue
        end
        switch "$found:$word"
${valueLines(
  entries,
  (key, value) => `            case ${quote(key)}
                set value ${quote(value)}`,
).join("\n")}
        end
        switch (string trim -- "$found $word")
${commandPaths(entries)
  .map(
    (path) => `            case ${quote(path)}
                set found ${quote(path)}`,
  )
  .join("\n")}
        end
    end
    if test -n "$value"
        switch "$value"
            case ':path'
                __fish_complete_path "$current"
            case ':other'
            case '*'
                string split ' ' -- "$value"
        end
    else if test -n "$separator"
        switch "$found"
${candidateLines(entries, "afterSeparator", offer).join("\n")}
        end
    else if string match -q -- '-*' "$current"
        switch "$found"
${candidateLines(entries, "options", offer).join("\n")}
        end
    else
        switch "$found"
${candidateLines(entries, "words", offer).join("\n")}
        end
        switch "$found"
            case ${filePaths(entries).map(quote).join(" ")}
                __fish_complete_path "$current"
        end
    end
end
complete -c ${FRAMEWORK_NAME} -f -a '(__${FRAMEWORK_NAME}_completion)'
`;
}
