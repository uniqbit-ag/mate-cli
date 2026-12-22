import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  COMMAND_CATALOG,
  commandInputs,
} from "../../../packages/mate-core/src/cli/command-catalog/index.ts";
import { managedRuntimes } from "../../../packages/mate-core/src/runtime/agent-runtimes.ts";
import { walk } from "./lib.ts";

const root = join(import.meta.dir, "..");
const contentDir = join(root, "content", "docs");
const referenceFile = join(contentDir, "reference", "commands.mdx");

const unreleased = [
  "companion register",
  "companion prepare",
  "hub init",
  "hub add",
  "hub sync",
  "report",
  "studio",
  "studio serve",
];
const editorPluginCommands = ["session add", "session list", "session remove", "session stop"];
const undocumented = new Set([...unreleased, ...editorPluginCommands]);

interface UsageCommand {
  command: string;
  positional: boolean;
}

const unlisted = new Set(["artifact finish", "help"]);

function pageCommands(source: string): { line: number; words: string }[] {
  const found: { line: number; words: string }[] = [];
  let fence: string | null = null;
  source.split("\n").forEach((line, index) => {
    const opener = /^\s*```(\S*)/.exec(line);
    if (opener) {
      fence = fence === null ? (opener[1] ?? "") : null;
      return;
    }
    if (fence === "text") return;
    const texts = fence !== null ? [line] : [...line.matchAll(/`([^`]+)`/g)].map(([, t = ""]) => t);
    const pattern =
      fence !== null ? /(?<![\w./@-])mate((?: [a-z][a-z-]*)+)/g : /^mate((?: [a-z][a-z-]*)+)/g;
    for (const text of texts) {
      for (const [, words = ""] of text.matchAll(pattern)) {
        found.push({ line: index + 1, words: words.trim() });
      }
    }
  });
  return found;
}

function names(words: string, { command, positional }: UsageCommand): boolean {
  return (
    words === command ||
    command.startsWith(`${words} `) ||
    (positional && words.startsWith(`${command} `))
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const launches = new Set<string>(managedRuntimes());
const usage: UsageCommand[] = COMMAND_CATALOG.filter(({ group }) => !group).map((entry) => ({
  command: entry.path,
  positional: commandInputs(entry).args !== undefined || launches.has(entry.path),
}));
const commands = usage.map(({ command }) => command);
const reference = readFileSync(referenceFile, "utf8");

const known = [...usage, ...[...unlisted].map((command) => ({ command, positional: true }))];
const references = walk(contentDir).flatMap((file) =>
  pageCommands(readFileSync(file, "utf8")).map((ref) => ({ ...ref, page: relative(root, file) })),
);
const unknown = references
  .filter(({ words }) => !known.some((command) => names(words, command)))
  .map(({ page, line, words }) => `  ${page}:${line}: mate ${words}`);
const usedUnlisted = new Set(
  [...unlisted].filter((command) =>
    references.some(({ words }) => names(words, { command, positional: true })),
  ),
);
const staleUnlisted = [...unlisted].filter(
  (command) => commands.includes(command) || !usedUnlisted.has(command),
);

const stale = [...undocumented].filter((command) => !commands.includes(command));
if (stale.length > 0) {
  console.error(
    `check-commands: no longer CLI commands, drop them from the undocumented list: ${stale.join(", ")}`,
  );
  process.exit(1);
}

if (staleUnlisted.length > 0) {
  console.error(
    `check-commands: drop from the unlisted list (now in the help, or named by no page): ${staleUnlisted.join(", ")}`,
  );
  process.exit(1);
}
if (unknown.length > 0) {
  console.error(
    `check-commands: ${unknown.length} docs reference(s) name no CLI command\n${unknown.join("\n")}`,
  );
  process.exit(1);
}

const missing = commands.filter(
  (command) =>
    !undocumented.has(command) &&
    !new RegExp(`(?:\`|^)mate ${escapeRegExp(command)}(?![a-z-])`, "m").test(reference),
);
if (missing.length > 0) {
  console.error(
    `check-commands: ${missing.length} command(s) missing from ${relative(root, referenceFile)}\n${missing.map((command) => `  mate ${command}`).join("\n")}`,
  );
  process.exit(1);
}
console.log(
  `check-commands: all ${commands.length - undocumented.size} documented CLI commands are in the command reference (${unreleased.length} unreleased and ${editorPluginCommands.length} editor plugin commands left out)`,
);
