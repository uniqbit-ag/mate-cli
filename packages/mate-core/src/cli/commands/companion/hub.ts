import path from "node:path";
import readline from "node:readline/promises";

import {
  addHubMember,
  discoverHubSource,
  initializeCompanionHub,
  syncHub,
  updateHubPlugins,
} from "../../../lib/orchestrator/companion-hub";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { writeJsonStdout } from "../../write-json-stdout";
import { success, suggestions } from "../../output";
import { readOptions } from "../../options";
import { print } from "../../print";
import { commandOutput } from "../artifact/delivery/output";
import { runSubcommand } from "../shared/subcommands";

async function selectRegisteredCompanion(): Promise<string> {
  const companions = await new GlobalConfigStore().list();
  if (companions.length === 0) throw new Error("No registered companions are available.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("hub add requires a source path or Git URL outside a TTY.");
  }
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    print.info("Registered companions:");
    companions.forEach((candidate, index) => print.info(`  ${index + 1}. ${candidate}`));
    const answer = await prompt.question("Select a companion: ");
    const selected = companions[Number.parseInt(answer, 10) - 1];
    if (!selected) throw new Error("Invalid companion selection.");
    return selected;
  } finally {
    prompt.close();
  }
}

async function runHubInit(argv: string[]): Promise<void> {
  const folder = readOptions("hub init", argv).args[0] ?? process.cwd();
  const hubPath = await initializeCompanionHub(folder);
  await updateHubPlugins(hubPath);
  print.info(success(`Initialized companion hub: ${hubPath}`));
  // `mate hub add` works on the hub of the current directory only.
  if (path.resolve(hubPath) === path.resolve(process.cwd())) {
    print.info(`\n${suggestions([["mate hub add", "add a companion to the hub"]])}`);
  }
}

async function runHubAdd(argv: string[]): Promise<void> {
  const options = readOptions("hub add", argv);
  const [sourceArg] = options.args;
  const source = await discoverHubSource(sourceArg ?? (await selectRegisteredCompanion()));
  const ref = options.value("--ref");
  if (ref && source.kind === "git") source.ref = ref;
  const member = await addHubMember(process.cwd(), source, {
    id: options.value("--id"),
    memberPath: options.value("--path"),
  });
  print.info(success(`Added hub member ${member.id}: ${member.path}`));
}

async function runHubSync(argv: string[]): Promise<void> {
  const json = readOptions("hub sync", argv).has("--json");
  const results = await syncHub(process.cwd());
  const plugins = await updateHubPlugins(process.cwd());
  if (json) await writeJsonStdout({ companions: results, plugins }, { space: 0 });
  const { emitOut, error, warn } = commandOutput({});
  const report = (failed: boolean, line: string): void => {
    if (failed) {
      error(line);
      process.exitCode = 1;
    } else if (!json) emitOut(success(line));
  };
  for (const result of results) {
    const line = `${result.id}: ${result.status} (${result.message})`;
    const skipped = result.status === "dirty" || result.status === "divergent";
    if (!skipped) report(result.status === "failed", line);
    else if (!json) warn(line);
  }
  for (const plugin of plugins) {
    const detail = plugin.status === "failed" ? `: ${plugin.error ?? "failed"}` : "";
    report(plugin.status === "failed", `hub plugin ${plugin.package}: ${plugin.status}${detail}`);
  }
}

export async function runHubCommand(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  await runSubcommand("hub", subcommand, {
    init: () => runHubInit(rest),
    add: () => runHubAdd(rest),
    sync: () => runHubSync(rest),
  });
}
