import type { ToolKind } from "./friction-fingerprint";
import { DEFAULT_SECRET_DENY_PATTERNS } from "./secret-patterns";

/**
 * The closed lists a secret Friction Event may draw from. They are the privacy
 * boundary: the recorder drops any value not listed here, so no word of a tool
 * call reaches the log.
 */

export const SECRET_CAUSES = [
  "file-name",
  "brace-limit",
  "policy-write",
  "scan-failure",
  "content-finding",
] as const;

export type SecretCause = (typeof SECRET_CAUSES)[number];

export const SECRET_PATTERN_NAMES: readonly string[] = [...DEFAULT_SECRET_DENY_PATTERNS, "custom"];

export const SECRET_SHELL_PROGRAMS: readonly string[] = [
  "jq",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "rg",
  "sed",
  "awk",
  "ls",
  "test",
  "[",
  "stat",
  "file",
  "wc",
  "find",
  "cp",
  "mv",
  "rm",
  "ln",
  "touch",
  "chmod",
  "echo",
  "printf",
  "tee",
  "source",
  ".",
  "export",
  "env",
  "xargs",
  "diff",
  "base64",
  "openssl",
  "git",
  "gh",
  "glab",
  "bun",
  "bunx",
  "node",
  "npx",
  "npm",
  "pnpm",
  "yarn",
  "deno",
  "python",
  "python3",
  "bash",
  "sh",
  "zsh",
  "curl",
  "docker",
  "other",
];

export const SECRET_GIT_SUBCOMMANDS: readonly string[] = [
  "add",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "checkout",
  "commit",
  "diff",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "mv",
  "restore",
  "rm",
  "show",
  "stash",
  "status",
  "update-index",
  "other",
];

export type SecretCauseField = "pattern" | "program" | "gitSubcommand" | "quoted" | "assignment";

const SHELL_FILE_NAME_FIELDS: readonly SecretCauseField[] = [
  "pattern",
  "program",
  "gitSubcommand",
  "quoted",
  "assignment",
];
const FILE_NAME_FIELDS: readonly SecretCauseField[] = ["pattern"];

/** The fields beyond `cause` an event may hold for this cause and tool kind. */
export function secretCauseFields(
  cause: SecretCause,
  toolKind: ToolKind,
): readonly SecretCauseField[] {
  if (cause !== "file-name") return [];
  return toolKind === "shell" ? SHELL_FILE_NAME_FIELDS : FILE_NAME_FIELDS;
}

export interface SecretRefusalCause {
  cause: SecretCause;
  /** A default deny pattern or `custom`. */
  pattern?: string;
  program?: string;
  gitSubcommand?: string;
  quoted?: boolean;
  assignment?: boolean;
}

/** `value` when the list holds it, else `other`. */
export function listedOr(list: readonly string[], value: string): string {
  return list.includes(value) ? value : "other";
}
