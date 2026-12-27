import { FRAMEWORK_NAME } from "../../framework";
import type { Candidate, CompletionEntry } from "./model";
import { candidateLines, commandPaths, valueLines } from "./render";

const offer = (path: string, candidates: readonly Candidate[]): string =>
  `        "${path}") offered="${candidates.map(({ name }) => name).join(" ")}" ;;`;

/**
 * The bash script. It keeps to bash 3.2, which macOS ships: no `compopt`, `mapfile` or associative
 * array. File names come from `-o default`, so readline quotes them.
 */
export function bashScript(entries: readonly CompletionEntry[]): string {
  return `# Tab completion of ${FRAMEWORK_NAME} for bash.
_${FRAMEWORK_NAME}_completion() {
  local IFS=$' \\t\\n'
  local current="\${COMP_WORDS[COMP_CWORD]}"
  local word="" found="" value="" separator="" offered="" index=1
  while [ "$index" -lt "$COMP_CWORD" ]; do
    word="\${COMP_WORDS[index]}"
    index=$((index + 1))
    if [ -n "$separator" ]; then continue; fi
    if [ -n "$value" ]; then value=""; continue; fi
    if [ "$word" = "--" ]; then separator=1; continue; fi
    case "$found:$word" in
${valueLines(entries, (key, value) => `      "${key}") value="${value}" ;;`).join("\n")}
    esac
    case "\${found:+$found }$word" in
${commandPaths(entries)
  .map((path) => `      "${path}") found="${path}" ;;`)
  .join("\n")}
    esac
  done
  if [ -n "$value" ]; then
    case "$value" in
      :*) ;;
      *) offered="$value" ;;
    esac
  elif [ -n "$separator" ]; then
    case "$found" in
${candidateLines(entries, "afterSeparator", offer).join("\n")}
    esac
  else
    case "$current" in
      -*) case "$found" in
${candidateLines(entries, "options", offer).join("\n")}
      esac ;;
      *) case "$found" in
${candidateLines(entries, "words", offer).join("\n")}
      esac ;;
    esac
  fi
  COMPREPLY=($(compgen -W "$offered" -- "$current"))
}
complete -o default -F _${FRAMEWORK_NAME}_completion ${FRAMEWORK_NAME}
`;
}
