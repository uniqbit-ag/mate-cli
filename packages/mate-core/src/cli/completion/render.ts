import { type CompletionShell } from "../../lib/shell-completion-install";
import {
  isCommand,
  type CommandNode,
  type CommandTree,
  type FlagSpec,
  type ValueSpec,
} from "../command-tree";

interface FlatNode {
  id: string;
  node: CommandNode;
  flags: readonly FlagSpec[];
}

function flatten(tree: CommandTree): FlatNode[] {
  const out: FlatNode[] = [];
  const walk = (
    entries: CommandTree["commands"],
    parent: string | undefined,
    inherited: readonly FlagSpec[],
  ) => {
    for (const node of entries.filter(isCommand)) {
      const id = parent === undefined ? node.name : `${parent}/${node.name}`;
      const own = node.flags ?? [];
      const flags = [...own, ...inherited.filter((flag) => !own.some((o) => o.name === flag.name))];
      out.push({ id, node, flags });
      walk(node.subcommands ?? [], id, [...inherited, ...own.filter((flag) => flag.inherited)]);
    }
  };
  walk(tree.commands, undefined, []);
  return out;
}

/** `e:<values>` for an enumeration, `s:<slot>` for a slot, undefined for a boolean flag. */
function valueKind(spec: ValueSpec): string | undefined {
  if (spec.values) return `e:${spec.values.join(" ")}`;
  if (spec.slot) return `s:${spec.slot}`;
  return undefined;
}

const caseFunction = (name: string, subject: string, arms: readonly string[]): string[] => [
  `${name}() {`,
  `  case "${subject}" in`,
  ...arms.map((arm) => `    ${arm}`),
  "    *) @H@r= ;;",
  "  esac",
  "}",
];

const arm = (pattern: string, value: string) => `${pattern}) @H@r="${value}" ;;`;

function tables(tree: CommandTree): string[] {
  const nodes = flatten(tree);
  const topLevel = tree.commands.filter(isCommand).map((node) => node.name);
  const children = nodes.flatMap(({ id, node }) =>
    (node.subcommands ?? [])
      .filter(isCommand)
      .map((child) => arm(`"${id}:${child.name}"`, `${id}/${child.name}`)),
  );
  const flagKinds = nodes.flatMap(({ id, flags }) =>
    flags.flatMap((flag) => {
      const kind = valueKind(flag);
      return kind ? [arm(`"${id}:${flag.name}"`, kind)] : [];
    }),
  );
  const argKinds = nodes.flatMap(({ id, node }) =>
    (node.args ?? []).flatMap((arg, index) => {
      const kind = valueKind(arg);
      if (!kind) return [];
      return [arm(arg.variadic ? `"${id}:"*` : `"${id}:${index}"`, kind)];
    }),
  );
  const words = [
    arm('""', topLevel.join(" ")),
    ...nodes.flatMap(({ id, node }) => {
      const names = (node.subcommands ?? []).filter(isCommand).map((child) => child.name);
      return names.length > 0 ? [arm(`"${id}"`, names.join(" "))] : [];
    }),
  ];
  const flagNames = nodes.flatMap(({ id, flags }) =>
    flags.length > 0 ? [arm(`"${id}"`, flags.map((flag) => flag.name).join(" "))] : [],
  );
  return [
    ...caseFunction("@H@child", "$1:$2", [
      ...topLevel.map((name) => arm(`":${name}"`, name)),
      ...children,
    ]),
    ...caseFunction("@H@flag", "$1:$2", flagKinds),
    ...caseFunction("@H@arg", "$1:$2", argKinds),
    ...caseFunction("@H@words", "$1", words),
    ...caseFunction("@H@flags", "$1", flagNames),
  ];
}

/**
 * Sets `@H@kind` to `w` with the candidate words in `@H@r`, to `p` for a path, or to nothing.
 * Arguments: the word being completed, then the words between the command and it.
 */
const RESOLVE = [
  "@H@resolve() {",
  '  local cur="$1" node= pending= pos=0 w',
  "  shift",
  '  for w in "$@"; do',
  '    if [ -n "$pending" ]; then pending=; continue; fi',
  '    case "$w" in',
  "      --) @H@kind=; return ;;",
  "      --*=*) ;;",
  '      -*) @H@flag "$node" "$w"; [ -n "$@H@r" ] && pending="$@H@r" ;;',
  "      *)",
  "        @H@r=",
  '        [ "$pos" -eq 0 ] && @H@child "$node" "$w"',
  '        if [ -n "$@H@r" ]; then node="$@H@r"; else pos=$((pos + 1)); fi',
  "        ;;",
  "    esac",
  "  done",
  "  @H@kind=w",
  "  @H@r=",
  '  if [ -n "$pending" ]; then',
  '    @H@value "$pending" "$cur" "$@"',
  "    return",
  "  fi",
  '  case "$cur" in',
  '    -*) @H@flags "$node"; return ;;',
  "  esac",
  '  if [ "$pos" -eq 0 ]; then',
  '    @H@words "$node"',
  '    [ -n "$@H@r" ] && return',
  "  fi",
  '  @H@arg "$node" "$pos"',
  '  @H@value "$@H@r" "$cur" "$@"',
  "}",
  "",
  "@H@value() {",
  '  local kind="$1" cur="$2"',
  "  shift 2",
  "  @H@kind=w",
  "  @H@r=",
  '  case "$kind" in',
  '    e:*) @H@r="${kind#e:}" ;;',
  "    s:path) @H@kind=p ;;",
  "    s:change|s:submitted-change)",
  '      @H@r="$(command @INVOCATION@ __complete "${kind#s:}" -- "$@" "$cur" 2>/dev/null)" ;;',
  "    *) @H@kind= ;;",
  "  esac",
  "}",
];

const ZSH_GLUE = [
  "@F@() {",
  "  emulate -L zsh",
  '  @H@resolve "${words[CURRENT]}" "${(@)words[2,CURRENT-1]}"',
  '  case "$@H@kind" in',
  "    w) compadd -- ${=@H@r} ;;",
  "    p) _files ;;",
  "  esac",
  "}",
  "",
  "if ! (( $+functions[compdef] )); then",
  "  autoload -Uz compinit && compinit -i",
  "fi",
  "compdef @F@ @INVOCATION@",
];

const BASH_GLUE = [
  "@F@() {",
  '  local cur="${COMP_WORDS[COMP_CWORD]}"',
  "  COMPREPLY=()",
  '  @H@resolve "$cur" "${COMP_WORDS[@]:1:COMP_CWORD-1}"',
  '  case "$@H@kind" in',
  '    w) COMPREPLY=( $(compgen -W "$@H@r" -- "$cur") ) ;;',
  '    p) COMPREPLY=( $(compgen -f -- "$cur") ) ;;',
  "  esac",
  "}",
  "",
  "complete -F @F@ @INVOCATION@",
];

const psString = (value: string) => `'${value.replaceAll("'", "''")}'`;

const psArray = (values: readonly string[]) => `@(${values.map(psString).join(", ")})`;

const assign = (name: string, entries: ReadonlyArray<readonly [string, string]>) => [
  `  $${name} = @{`,
  ...entries.map(([key, value]) => `    ${psString(key)} = ${value}`),
  "  }",
];

function powershellTables(tree: CommandTree): string[] {
  const nodes = flatten(tree);
  const children: Array<readonly [string, string]> = [
    ["", psArray(tree.commands.filter(isCommand).map((node) => node.name))],
    ...nodes.flatMap(({ id, node }) => {
      const names = (node.subcommands ?? []).filter(isCommand).map((child) => child.name);
      return names.length > 0 ? [[id, psArray(names)] as const] : [];
    }),
  ];
  const flags = nodes.flatMap(({ id, flags: all }) =>
    all.length > 0 ? [[id, psArray(all.map((flag) => flag.name))] as const] : [],
  );
  const flagKinds = nodes.flatMap(({ id, flags: all }) =>
    all.flatMap((flag) => {
      const kind = valueKind(flag);
      return kind ? [[`${id}:${flag.name}`, psString(kind)] as const] : [];
    }),
  );
  const argKinds = nodes.flatMap(({ id, node }) =>
    (node.args ?? []).flatMap((arg, index) => {
      const kind = valueKind(arg);
      return kind ? [[`${id}:${arg.variadic ? "*" : index}`, psString(kind)] as const] : [];
    }),
  );
  return [
    ...assign("children", children),
    ...assign("flags", flags),
    ...assign("flagKinds", flagKinds),
    ...assign("argKinds", argKinds),
  ];
}

/** Walks the words before the cursor as the shell scripts do; a path slot returns nothing. */
const POWERSHELL_BODY = [
  "  $elements = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -le $cursorPosition })",
  "  $words = @()",
  "  for ($i = 1; $i -lt $elements.Count; $i++) {",
  "    $element = $elements[$i]",
  "    if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {",
  "      $words += $element.Value",
  "    } else {",
  "      $words += $element.Extent.Text",
  "    }",
  "  }",
  "  if ($wordToComplete -ne '' -and $words.Count -gt 0) {",
  "    $words = @($words | Select-Object -First ($words.Count - 1))",
  "  }",
  "  $node = ''",
  "  $pending = $null",
  "  $pos = 0",
  "  foreach ($word in $words) {",
  "    if ($pending) { $pending = $null; continue }",
  "    if ($word -eq '--') { return }",
  "    if ($word.StartsWith('--') -and $word.Contains('=')) { continue }",
  "    if ($word.StartsWith('-')) {",
  '      $pending = $flagKinds["${node}:$word"]',
  "      continue",
  "    }",
  "    if ($pos -eq 0 -and $children.ContainsKey($node) -and $children[$node] -contains $word) {",
  '      if ($node) { $node = "$node/$word" } else { $node = $word }',
  "    } else {",
  "      $pos++",
  "    }",
  "  }",
  "  $kind = $pending",
  "  $candidates = @()",
  "  if (-not $kind) {",
  "    if ($wordToComplete.StartsWith('-')) {",
  "      if ($flags.ContainsKey($node)) { $candidates = $flags[$node] }",
  "    } elseif ($pos -eq 0 -and $children.ContainsKey($node)) {",
  "      $candidates = $children[$node]",
  "    } else {",
  '      $kind = $argKinds["${node}:$pos"]',
  '      if (-not $kind) { $kind = $argKinds["${node}:*"] }',
  "    }",
  "  }",
  "  if ($kind -and $kind.StartsWith('e:')) {",
  "    $candidates = $kind.Substring(2).Split(' ')",
  "  } elseif ($kind -eq 's:change' -or $kind -eq 's:submitted-change') {",
  "    $command = Get-Command -Name '@INVOCATION@' -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1",
  "    if (-not $command) { return }",
  "    $arguments = @('__complete', $kind.Substring(2), '--')",
  "    if ($wordToComplete) { $arguments += $wordToComplete }",
  "    $candidates = @(& $command @arguments 2>$null)",
  "  }",
  "  foreach ($candidate in $candidates) {",
  "    if ($candidate -and $candidate.StartsWith($wordToComplete, [System.StringComparison]::OrdinalIgnoreCase)) {",
  "      [System.Management.Automation.CompletionResult]::new($candidate, $candidate, 'ParameterValue', $candidate)",
  "    }",
  "  }",
];

function renderPowerShell(tree: CommandTree, invocationName: string): string {
  const lines = [
    `# powershell completion for ${invocationName}; generated by \`${invocationName} completion powershell\`.`,
    "",
    `Register-ArgumentCompleter -Native -CommandName ${psString(invocationName)} -ScriptBlock {`,
    "  param($wordToComplete, $commandAst, $cursorPosition)",
    ...powershellTables(tree),
    ...POWERSHELL_BODY,
    "}",
  ];
  return `${lines.join("\n").replaceAll("@INVOCATION@", invocationName)}\n`;
}

/** The completion script for `shell`, completing `invocationName` from `tree`. */
export function renderCompletionScript(
  shell: CompletionShell,
  tree: CommandTree,
  invocationName: string,
): string {
  if (shell === "powershell") return renderPowerShell(tree, invocationName);
  const prefix = `_${invocationName.replace(/[^A-Za-z0-9_]/g, "_")}`;
  const lines = [
    `# ${shell} completion for ${invocationName}; generated by \`${invocationName} completion ${shell}\`.`,
    "",
    ...tables(tree),
    "",
    ...RESOLVE,
    "",
    ...(shell === "zsh" ? ZSH_GLUE : BASH_GLUE),
  ];
  return `${lines
    .join("\n")
    .replaceAll("@H@", `_${prefix}_`)
    .replaceAll("@F@", prefix)
    .replaceAll("@INVOCATION@", invocationName)}\n`;
}
