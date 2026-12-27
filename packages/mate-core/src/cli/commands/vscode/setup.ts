import { spawnSync, type SpawnSyncReturns } from "node:child_process";

import { usageHint } from "../../usage";
import { readOptions } from "../../options";
import { version as coreVersion } from "../../../../package.json";
import { resolveEditorBinary } from "../../../lib/orchestrator/editor";
import { errorMessage } from "../../../runtime/error-message";
import { launcherInvocation } from "../../../runtime/session-prepare-runner";
import { facts, success } from "../../output";
import { print } from "../../print";
import { runSubcommand } from "../shared/subcommands";
import releaseVsix from "./release-vsix.json";
import { resolveVsix, VsixError, vsixResolverDeps, type VsixResolverDeps } from "./vsix";

const EDITORS = ["code", "cursor"] as const;
type Editor = (typeof EDITORS)[number];

const EDITOR_NAMES: Record<Editor, string> = { code: "VS Code", cursor: "Cursor" };
const EDITOR_NAME_WIDTH = Math.max(...Object.values(EDITOR_NAMES).map((name) => name.length));

function reportEditor(editor: Editor, outcome: string): void {
  print.info(facts([[EDITOR_NAMES[editor].padEnd(EDITOR_NAME_WIDTH), outcome]]));
}

const EXTENSION_ID = "uniqbit.mate";

interface VscodeSetupArgs {
  editor?: Editor;
  vsix?: string;
  ifInstalled?: boolean;
}

function vscodeSetupArgs(argv: string[]): VscodeSetupArgs | { error: string } {
  const options = readOptions("vscode setup", argv);
  const editor = options.value("--editor");
  if (editor !== undefined && !(EDITORS as readonly string[]).includes(editor)) {
    return { error: `unknown editor: ${editor} (expected ${EDITORS.join(" or ")})` };
  }
  return {
    editor: editor as Editor | undefined,
    vsix: options.value("--vsix"),
    ifInstalled: options.has("--if-installed"),
  };
}

export interface InstalledExtension {
  id: string;
  version?: string;
}

function parseExtensionLine(line: string): InstalledExtension {
  const at = line.lastIndexOf("@");
  return at > 0 ? { id: line.slice(0, at), version: line.slice(at + 1) } : { id: line };
}

function findMate(extensions: InstalledExtension[] | null): InstalledExtension | undefined {
  return extensions?.find(({ id }) => id.toLowerCase() === EXTENSION_ID);
}

export interface VscodeSetupDeps {
  resolveEditor: (cli: Editor) => string | null;
  install: (binary: string, vsix: string) => { ok: boolean; output: string };
  /** null when the editor cannot list its extensions. */
  installedExtensions: (binary: string) => InstalledExtension[] | null;
  vsix: VsixResolverDeps;
  version: string;
  /** Written at release preparation; applies only when it names `version`. */
  releaseVsix: { version: string | null; sha512: string | null };
}

function runEditor(binary: string, args: string[], timeout?: number): SpawnSyncReturns<string> {
  let invocation: ReturnType<typeof launcherInvocation>;
  try {
    invocation = launcherInvocation(binary, args);
  } catch (error) {
    const message = errorMessage(error);
    return {
      pid: 0,
      output: [],
      stdout: "",
      stderr: message,
      status: null,
      signal: null,
      error: error as Error,
    };
  }
  return spawnSync(invocation.command, invocation.args, {
    encoding: "utf8",
    windowsVerbatimArguments: invocation.verbatim,
    timeout,
  });
}

export const vscodeSetupDeps: VscodeSetupDeps = {
  resolveEditor: resolveEditorBinary,
  install: (binary, vsix) => {
    const result = runEditor(binary, ["--install-extension", vsix, "--force"]);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`;
    return { ok: result.status === 0, output: output.trim() };
  },
  installedExtensions: (binary) => {
    const result = runEditor(binary, ["--list-extensions", "--show-versions"], 30_000);
    if (result.status !== 0) return null;
    return result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map(parseExtensionLine);
  },
  vsix: vsixResolverDeps,
  version: coreVersion,
  releaseVsix,
};

function fail(message: string, usage = false): void {
  print.error(message, usage ? usageHint("vscode setup") : undefined);
  process.exitCode = 1;
}

/**
 * `mate vscode setup`: installs the Mate extension into every resolved VS Code
 * and Cursor CLI; with `--if-installed`, only into those that already have it.
 */
export async function runVscodeSetupCommand(
  argv: string[],
  deps: VscodeSetupDeps = vscodeSetupDeps,
): Promise<void> {
  const parsed = vscodeSetupArgs(argv);
  if ("error" in parsed) return fail(parsed.error, true);

  const resolved = (parsed.editor ? [parsed.editor] : [...EDITORS]).map((editor) => ({
    editor,
    binary: deps.resolveEditor(editor),
  }));
  const found = resolved.filter(
    (entry): entry is { editor: Editor; binary: string } => entry.binary !== null,
  );
  if (parsed.ifInstalled) {
    const editors = found.filter(({ binary }) => findMate(deps.installedExtensions(binary)));
    if (editors.length === 0) return;
    return installInto(editors, parsed.vsix, deps);
  }
  if (found.length === 0) {
    const wanted = parsed.editor ? `\`${parsed.editor}\`` : "`code` or `cursor`";
    return fail(
      `no editor CLI found: ${wanted} is not on PATH. In the editor, run "Shell Command: Install '${parsed.editor ?? "code"}' command in PATH", then retry.`,
    );
  }

  for (const { editor, binary } of resolved) {
    if (binary === null) reportEditor(editor, `not found (\`${editor}\` is not on PATH)`);
  }
  return installInto(found, parsed.vsix, deps);
}

async function installInto(
  editors: Array<{ editor: Editor; binary: string }>,
  vsixArg: string | undefined,
  deps: VscodeSetupDeps,
): Promise<void> {
  const expectedDigest = deps.releaseVsix.version === deps.version ? deps.releaseVsix.sha512 : null;
  let vsix: string;
  try {
    vsix = await resolveVsix({ vsix: vsixArg, version: deps.version, expectedDigest }, deps.vsix);
    if (!expectedDigest && !vsixArg) {
      print.warning(
        `VSIX not verified: this mate build has no release digest for ${deps.version}.`,
      );
    }
  } catch (error) {
    if (error instanceof VsixError) return fail(error.message);
    throw error;
  }

  const installed: Array<{ name: string; version: string }> = [];
  let failedBeforeAnySuccess = false;
  for (const { editor, binary } of editors) {
    const name = EDITOR_NAMES[editor];
    const result = deps.install(binary, vsix);
    if (result.ok) {
      const version = findMate(deps.installedExtensions(binary))?.version ?? deps.version;
      const firstSuccessAfterFailure = failedBeforeAnySuccess && installed.length === 0;
      if (firstSuccessAfterFailure) print.info(`  Continuing with ${name}.`);
      installed.push({ name, version });
      reportEditor(editor, `installed v${version}`);
    } else {
      reportEditor(editor, `failed${result.output ? ` — ${result.output}` : ""}`);
      if (installed.length > 0) {
        print.info(`  Continuing with ${joinNames(installed.map((entry) => entry.name))}.`);
      } else {
        failedBeforeAnySuccess = true;
      }
    }
  }
  if (installed.length === 0) return fail("the extension could not be installed into any editor");
  print.info(success(closingLine(installed)));
  print.info("\nReload open editor windows to load the mate sidebar.");
}

function joinNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function closingLine(installed: Array<{ name: string; version: string }>): string {
  const versions = new Set(installed.map((entry) => entry.version));
  if (versions.size === 1) {
    return `mate extension v${installed[0]!.version} installed in ${joinNames(installed.map((entry) => entry.name))}.`;
  }
  return `mate extension installed in ${joinNames(installed.map((entry) => `${entry.name} (v${entry.version})`))}.`;
}

export async function runVscodeCommand(subcommand: string | undefined, rest: string[]) {
  await runSubcommand("vscode", subcommand, { setup: () => runVscodeSetupCommand(rest) });
}
