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

/** The completion script for `shell`, completing `invocationName` from `tree`. */
export function renderCompletionScript(
  shell: CompletionShell,
  tree: CommandTree,
  invocationName: string,
): string {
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
