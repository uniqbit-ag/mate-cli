import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { readOptions } from "../../options";
import { usageHint } from "../../usage";
import { FRAMEWORK_NAME } from "../../../framework";
import { writeRepoLocalRegistryEntry } from "../../../lib/orchestrator/repository-link";
import { extractRepoName } from "../artifact/extract-repo-name";
import { success } from "../../output";
import { print } from "../../print";
import { gitEnvironment } from "../../../runtime/companion-git";
import { frameworkConfigPath } from "../../../runtime/framework";

const execFileAsync = promisify(execFile);

export interface WorkingLinkDeps {
  cwd?: string;
  git?: (cwd: string, args: string[]) => Promise<string | null>;
  writeEntry?: typeof writeRepoLocalRegistryEntry;
}

async function gitOutput(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await execFileAsync("git", args, { cwd, env: gitEnvironment() })).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * `mate working link --companion <path> --yes`: the non-interactive Repository Link a
 * machine caller needs, such as a Workset container linking its worktree. It writes
 * the working repository's own, locally excluded link only, never the companion's
 * registry, so it cannot prune another machine's entries from a shared companion.
 */
export async function runWorkingLinkCommand(
  argv: string[],
  deps: WorkingLinkDeps = {},
): Promise<void> {
  const options = readOptions("working link", argv);
  const companion = options.value("--companion");
  if (!companion || !options.has("--yes")) {
    print.error("working link needs --companion and --yes.", usageHint("working link"));
    process.exitCode = 1;
    return;
  }
  const companionPath = path.resolve(companion);
  try {
    await fs.access(frameworkConfigPath(companionPath));
  } catch {
    print.error(`working link: ${companionPath} is not a Companion Repository`);
    process.exitCode = 1;
    return;
  }
  const git = deps.git ?? gitOutput;
  const cwd = deps.cwd ?? process.cwd();
  const repoRoot = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!repoRoot) {
    print.error(
      `working link: ${cwd} is not inside a Git working tree. For a folder that holds several checkouts (an umbrella), run \`${FRAMEWORK_NAME} companion link\` there.`,
    );
    process.exitCode = 1;
    return;
  }
  const remote = await git(repoRoot, ["remote", "get-url", "origin"]);
  const id = (remote ? extractRepoName(remote) : null) ?? path.basename(repoRoot);
  await (deps.writeEntry ?? writeRepoLocalRegistryEntry)(
    repoRoot,
    companionPath,
    { id, path: repoRoot },
    "existing",
  );
  print.info(success(`Linked ${repoRoot} to ${companionPath}`));
}
