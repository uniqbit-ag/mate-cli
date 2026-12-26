import { spawn } from "node:child_process";
import { accessSync } from "node:fs";

import { print } from "../../print";
import { accentText, colorEnabled } from "../../../brand/terminal";
import { getActiveDistribution } from "../../../distribution";
import { FRAMEWORK_NAME } from "../../../framework";
import { CompanionUnavailableError } from "../../../lib/orchestrator/companion-unavailable";
import { resolveFrameworkContext } from "../../../lib/orchestrator/framework-context";
import { findRepoLocalLinkedRepository } from "../../../lib/orchestrator/repository-link";
import { ensureUnambiguousCompanion } from "../launch/shared";
import { commandShell, withoutCurrentFolderGuard } from "../../../runtime/windows-programs";

export function renderBanner(
  repoPath: string,
  companionPath: string,
  options: { color?: boolean } = {},
): string {
  const { version } = getActiveDistribution().config;
  const name = FRAMEWORK_NAME;
  const color = options.color ?? colorEnabled(process.stdout.isTTY === true, process.env);
  const rows: [string, string][] = [
    ["repo", repoPath],
    [name, companionPath],
  ];
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  return [
    `${color ? accentText(name) : name} v${version}`,
    ...rows.map(([label, value]) => `  ${label.padEnd(labelWidth)}  ${value}`),
  ].join("\n");
}

export function resolveShell(): string {
  const shell = process.env.SHELL;
  if (shell) {
    try {
      accessSync(shell);
      return shell;
    } catch {}
  }
  return process.platform === "win32" ? commandShell() : "/bin/sh";
}

export async function resolveCompanionPath(
  cwd: string = process.cwd(),
): Promise<string | undefined> {
  const envCompanionPath = process.env.MATE_ARTIFACT_PATH;
  if (envCompanionPath) return envCompanionPath;

  try {
    const repositoryPath = process.env.MATE_REPO_PATH ?? cwd;
    return (await resolveFrameworkContext(repositoryPath)).companionPath;
  } catch (error) {
    if (error instanceof CompanionUnavailableError) throw error;
    return undefined;
  }
}

export async function resolveRepoPath(cwd: string = process.cwd()): Promise<string> {
  const repository = await findRepoLocalLinkedRepository(cwd);
  return repository?.path ?? cwd;
}

export async function runCompanionTuiCommand(): Promise<void> {
  if (!process.stdin.isTTY) {
    print.error("companion tui requires an interactive terminal. Re-run in a TTY.");
    process.exitCode = 1;
    return;
  }

  const unresolved = await ensureUnambiguousCompanion(process.cwd(), { reselect: true });
  if (unresolved) {
    print.error(unresolved);
    process.exitCode = 1;
    return;
  }

  const companionPath = await resolveCompanionPath();

  if (!companionPath) {
    print.error("could not resolve companion path.");
    process.exitCode = 1;
    return;
  }

  const repoPath = await resolveRepoPath(process.cwd());
  const repository = await findRepoLocalLinkedRepository(repoPath);

  process.env.MATE_ARTIFACT_PATH = companionPath;
  process.env.MATE_VERSION = getActiveDistribution().config.version;
  if (repository) {
    process.env.MATE_REPO_PATH = repository.path;
    process.env.MATE_REPO_ID = repository.id;
  }

  print.info(renderBanner(repoPath, companionPath));
  print.info();
  print.info("Type `exit` to return to your previous shell.");
  print.info();

  const shell = resolveShell();
  const child = spawn(shell, [], {
    cwd: companionPath,
    stdio: "inherit",
    env: withoutCurrentFolderGuard(process.env),
  });

  child.on("error", (error) => {
    print.error(`failed to spawn shell: ${error.message}`);
    process.exitCode = 1;
  });

  child.on("close", (code) => {
    process.exitCode = code ?? 0;
  });
}
