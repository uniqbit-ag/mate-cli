import { getActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import { serviceCommandLines } from "../tools/setup/service-registry";
import { commandTree, type CommandTree, type TreeEntry } from "./command-tree";
import { pluginCliCommandLines } from "./plugin-commands";

function entryLines(entry: TreeEntry): string[] {
  if (entry.kind === "placeholder") {
    return entry.source === "services" ? serviceCommandLines() : pluginCliCommandLines();
  }
  return [
    ...entry.usage,
    ...(entry.subcommands ?? []).flatMap(entryLines),
    ...(entry.trailer ?? []),
  ];
}

function renderCommandLines(tree: CommandTree): string[] {
  return tree.commands.flatMap(entryLines);
}

export function usage(): string {
  const n = FRAMEWORK_NAME;
  const packageName =
    getActiveDistribution().config.update?.packageName ?? `@uniqbit/${FRAMEWORK_NAME}`;
  return [
    `Mate CLI (${packageName})`,
    "",
    "Commands:",
    ...renderCommandLines(commandTree(n)),
    "",
    "Working repository state:",
    " linked repositories locally exclude root .claude/, .opencode/, and .agents/ directories",
    ` ${n} working cleanup removes Mate-owned local integration without resetting product work`,
    " tracked files and capability data remain untouched; link or launch recreates required state",
    "",
    "Wrapped repositories:",
    ` ${n} wrap configures the repository so sessions you start yourself load the companion`,
    ` ${n} claude does not run while a repository is wrapped for Claude`,
    ` ${n} opencode wraps the repository for OpenCode itself, then starts plain \`opencode\``,
    ` ${n} unwrap withdraws the wrap and restores managed launches; the link is kept`,
    "",
    "Doctor states:",
    " linked-working-repository — cwd is inside a registered working repository",
    " companion-repository — cwd is the companion repository itself",
    " not-linked — cwd is not linked to any companion",
    "",
  ].join("\n");
}
