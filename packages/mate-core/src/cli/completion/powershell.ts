import { FRAMEWORK_NAME } from "../../framework";
import type { Candidate, CompletionEntry } from "./model";
import { candidateLines, commandPaths, filePaths, valueLines } from "./render";

const quote = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** Names and texts in turn. */
const offer = (path: string, candidates: readonly Candidate[]): string => {
  const described = candidates.map(({ name, text }) => `${quote(name)}, ${quote(text)}`);
  return `            ${quote(path)} { $offered = @(${described.join(", ")}) }`;
};

/** npm installs `mate.ps1` and `mate.cmd` on Windows; each name needs its own registration. */
const COMMAND_NAMES = [FRAMEWORK_NAME, `${FRAMEWORK_NAME}.ps1`, `${FRAMEWORK_NAME}.cmd`];

/** The PowerShell script, within the syntax of Windows PowerShell 5.1. */
export function powershellScript(entries: readonly CompletionEntry[]): string {
  return `# Tab completion of ${FRAMEWORK_NAME} for PowerShell.
Register-ArgumentCompleter -Native -CommandName ${COMMAND_NAMES.map(quote).join(", ")} -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)
    $current = [string]$wordToComplete
    $found = ''
    $value = ''
    $separator = $false
    $files = $false
    $offered = @()
    $before = @($commandAst.CommandElements | Select-Object -Skip 1 |
        Where-Object { $_.Extent.EndOffset -lt $cursorPosition })
    foreach ($element in $before) {
        $word = $element.Extent.Text.Trim([char]34, [char]39)
        if ($separator) { continue }
        if ($value) { $value = ''; continue }
        if ($word -ceq '--') { $separator = $true; continue }
        switch -Exact -CaseSensitive ("\${found}:$word") {
${valueLines(entries, (key, value) => `            ${quote(key)} { $value = ${quote(value)} }`).join("\n")}
        }
        switch -Exact -CaseSensitive ("$found $word".Trim()) {
${commandPaths(entries)
  .map((path) => `            ${quote(path)} { $found = ${quote(path)} }`)
  .join("\n")}
        }
    }
    if ($value) {
        if ($value -ceq ':path') { $files = $true }
        elseif ($value -cne ':other') {
            $offered = @($value.Split(' ') | ForEach-Object { $_; '' })
        }
    } elseif ($separator) {
        switch -Exact -CaseSensitive ($found) {
${candidateLines(entries, "afterSeparator", offer).join("\n")}
        }
    } elseif ($current.StartsWith('-')) {
        switch -Exact -CaseSensitive ($found) {
${candidateLines(entries, "options", offer).join("\n")}
        }
    } else {
        switch -Exact -CaseSensitive ($found) {
${candidateLines(entries, "words", offer).join("\n")}
        }
        $files = @(${filePaths(entries).map(quote).join(", ")}) -ccontains $found
    }
    for ($index = 0; $index -lt $offered.Count; $index += 2) {
        $name = $offered[$index]
        if (-not $name.StartsWith($current, [StringComparison]::OrdinalIgnoreCase)) { continue }
        $text = $offered[$index + 1]
        if (-not $text) { $text = $name }
        $kind = if ($name.StartsWith('-')) { 'ParameterName' } else { 'ParameterValue' }
        [System.Management.Automation.CompletionResult]::new($name, $name, $kind, $text)
    }
    if ($files) { [System.Management.Automation.CompletionCompleters]::CompleteFilename($current) }
}
`;
}
