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
import { commandError, success, suggestions } from "../../output";
import { print } from "../../print";
import { commandOutput } from "../artifact/delivery/output";
import { runSubcommand } from "../shared/subcommands";

function positionalArgs(argv: string[]): string[] {
  const values: string[] = [];
  const valueFlags = new Set(["id", "path", "url", "companion", "ref"]);
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (!value.startsWith("--")) {
      values.push(value);
      continue;
    }
    if (valueFlags.has(value.slice(2))) index += 1;
  }
  return values;
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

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
  const folder = positionalArgs(argv)[0] ?? process.cwd();
  const hubPath = await initializeCompanionHub(folder);
  await updateHubPlugins(hubPath);
  print.info(success(`Initialized companion hub: ${hubPath}`));
  // `mate hub add` works on the hub of the current directory only.
  if (path.resolve(hubPath) === path.resolve(process.cwd())) {
    print.info(`\n${suggestions([["mate hub add", "add a companion to the hub"]])}`);
  }
}

async function runHubAdd(argv: string[]): Promise<void> {
  const sourceArg =
    positionalArgs(argv)[0] ?? flagValue(argv, "url") ?? flagValue(argv, "companion");
  const source = await discoverHubSource(sourceArg ?? (await selectRegisteredCompanion()));
  const ref = flagValue(argv, "ref");
  if (ref && source.kind === "git") source.ref = ref;
  const member = await addHubMember(process.cwd(), source, {
    id: flagValue(argv, "id"),
    memberPath: flagValue(argv, "path"),
  });
  print.info(success(`Added hub member ${member.id}: ${member.path}`));
}

async function runHubSync(argv: string[]): Promise<void> {
  const results = await syncHub(process.cwd());
  const plugins = await updateHubPlugins(process.cwd());
  const json = argv.includes("--json");
  if (json) await writeJsonStdout({ companions: results, plugins }, { space: 0 });
  const { emitOut, refuse } = commandOutput({});
  const report = (failed: boolean, line: string): void => {
    if (failed) refuse(commandError(line));
    else if (!json) emitOut(success(line));
  };
  for (const result of results) {
    report(result.status === "failed", `${result.id}: ${result.status} (${result.message})`);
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
