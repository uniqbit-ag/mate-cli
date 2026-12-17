import { FRAMEWORK_NAME } from "../../framework";
import type { Candidate, CompletionEntry } from "./model";
import { candidateLines, commandPaths, filePaths, valueLines } from "./render";

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** `_describe` splits `name:text` at the first colon. */
const offer = (path: string, candidates: readonly Candidate[]): string => {
  const described = candidates.map(({ name, text }) => quote(text ? `${name}:${text}` : name));
  return `        ${quote(path)}) offered=(${described.join(" ")}) ;;`;
};

/** The zsh script. A plain `.zshrc` starts no completion system, so it does when nothing else did. */
export function zshScript(entries: readonly CompletionEntry[]): string {
  return `# Tab completion of ${FRAMEWORK_NAME} for zsh.
_${FRAMEWORK_NAME}_completion() {
  local current="\${words[CURRENT]}" word="" found="" value="" separator="" files=""
  local -a offered
  local -i index=2 result=1
  while (( index < CURRENT )); do
    word="\${(Q)words[index]}"
    index=$(( index + 1 ))
    if [[ -n "$separator" ]]; then continue; fi
    if [[ -n "$value" ]]; then value=""; continue; fi
    if [[ "$word" == "--" ]]; then separator=1; continue; fi
    case "$found:$word" in
${valueLines(entries, (key, value) => `      ${quote(key)}) value=${quote(value)} ;;`).join("\n")}
    esac
    case "\${found:+$found }$word" in
${commandPaths(entries)
  .map((path) => `      ${quote(path)}) found=${quote(path)} ;;`)
  .join("\n")}
    esac
  done
  if [[ -n "$value" ]]; then
    case "$value" in
      ':path') files=1 ;;
      ':other') ;;
      *) offered=(\${(s: :)value}) ;;
    esac
  elif [[ -n "$separator" ]]; then
    case "$found" in
${candidateLines(entries, "afterSeparator", offer).join("\n")}
    esac
  elif [[ "$current" == -* ]]; then
    case "$found" in
${candidateLines(entries, "options", offer).join("\n")}
    esac
  else
    case "$found" in
${candidateLines(entries, "words", offer).join("\n")}
    esac
    case "$found" in
      ${filePaths(entries).map(quote).join("|")}) files=1 ;;
    esac
  fi
  if (( \${#offered} )); then _describe -t commands ${FRAMEWORK_NAME} offered && result=0; fi
  if [[ -n "$files" ]]; then _files && result=0; fi
  return result
}
if (( ! \${+functions[compdef]} )); then
  autoload -Uz compinit
  compinit -i
fi
compdef _${FRAMEWORK_NAME}_completion ${FRAMEWORK_NAME}
`;
}
