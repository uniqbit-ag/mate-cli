import { spawnSync } from "node:child_process";

import { mateEntrypoint } from "../../runtime/mate-entrypoint";
import { readOptions } from "../options";
import { FRAMEWORK_NAME } from "../../framework";
import { installPublicPackageSync, isPackageInstalledAtNpmGlobalRoot } from "../../lib/public-npm";
import {
  fetchLatestVersion,
  getCurrentVersion,
  getUpdateConfig,
  isNewer,
} from "../../lib/update-checker";
import { confirmPrompt } from "../../lib/components/confirm-prompt";
import { createStartupProgress } from "../../lib/components/startup-progress";
import { releaseTerminal } from "../../lib/live-progress";
import { resolvePackageRoot } from "../../lib/package-root";
import { success, suggestions, facts } from "../output";
import { print } from "../print";
import { errnoCode } from "../../runtime/errno";

type InstallResult = ReturnType<typeof installPublicPackageSync>;

function writeNpmOnlyRecoveryMessage(): void {
  const { packageName, registry } = getUpdateConfig();
  print.error("self-update is only supported for npm-installed mate.");
  if (packageName.startsWith("@uniqbit/")) {
    print.note(
      "If you previously configured the legacy GitLab registry override, remove it first:",
    );
    print.note("  npm config delete @uniqbit:registry --global");
  }
  print.note(`Then reinstall with: npm install -g ${packageName} --registry ${registry}`);
}

function runNewEntrypoint(command: string[]): InstallResult {
  const entrypoint = mateEntrypoint();
  if (!entrypoint) {
    return { status: 0, error: undefined } as InstallResult;
  }
  return updateCommandDeps.spawnPostInstall(process.execPath, [entrypoint, ...command]);
}

export const updateCommandDeps = {
  fetchLatestVersion,
  getCurrentVersion,
  isNewer,
  confirmPrompt,
  createProgress: createStartupProgress,
  isNpmManagedInstall: () => {
    const packageName = getUpdateConfig().packageName;
    const packageRoot = resolvePackageRoot(process.argv[1], packageName);
    return packageRoot !== undefined && isPackageInstalledAtNpmGlobalRoot(packageRoot, packageName);
  },
  installLatest: (latest: string): InstallResult => {
    const { packageName, registry } = getUpdateConfig();
    return installPublicPackageSync(`${packageName}@${latest}`, registry);
  },
  saveUpdateState: async (latest: string) => {
    const { UpdateStateStore } = await import("../../lib/update-checker");
    const store = new UpdateStateStore();
    await store.save({
      lastChecked: new Date().toISOString(),
      latestVersion: latest,
    });
  },
  runPostInstall: (skipConfirm: boolean): InstallResult =>
    runNewEntrypoint(["install", ...(skipConfirm ? ["--yes"] : [])]),
  updateEditorExtension: (): InstallResult =>
    runNewEntrypoint(["vscode", "setup", "--if-installed"]),
  spawnPostInstall: (executable: string, args: string[]): InstallResult =>
    spawnSync(executable, args, { stdio: "inherit" }) as InstallResult,
};

/**
 * @command mate update
 * @description Checks the public npm registry for a newer mate-cli release and
 * self-upgrades only when Mate is running from the npm global installation.
 * Then re-runs `mate install` and updates the Mate extension in each editor
 * (VS Code, Cursor) that has it installed.
 * @flags
 * - `--check` — only report whether an update is available (exit code 1 if so);
 *   does not install anything.
 * - `--yes` — skip the upgrade confirmation prompt.
 * @remarks Exits with code 1 if the registry is unreachable, npm is
 * unavailable, or the current Mate install is not npm-managed.
 */
export async function runUpdateCommand(argv: string[]): Promise<void> {
  const progress = updateCommandDeps.createProgress("Checking for updates");
  try {
    await runUpdate(argv, progress);
  } finally {
    progress.stop();
  }
}

async function runUpdate(
  argv: string[],
  progress: ReturnType<typeof createStartupProgress>,
): Promise<void> {
  const options = readOptions("update", argv);
  const checkOnly = options.has("--check");
  const skipConfirm = options.has("--yes");
  const current = updateCommandDeps.getCurrentVersion();

  let latest: string;
  try {
    latest = await progress.step("registry", "Checking registry", () =>
      updateCommandDeps.fetchLatestVersion(),
    );
  } catch {
    progress.stop();
    print.error("could not reach registry to check for updates");
    process.exitCode = 1;
    return;
  }
  await updateCommandDeps.saveUpdateState(latest).catch(() => {});
  releaseTerminal();

  if (checkOnly) {
    if (updateCommandDeps.isNewer(latest, current)) {
      print.info(`${FRAMEWORK_NAME}: update available (${current} → ${latest})`);
      process.exitCode = 1;
    } else {
      print.info(success("Up to date."));
    }
    return;
  }

  if (!updateCommandDeps.isNewer(latest, current)) {
    print.info(success("Already up to date."));
    return;
  }

  print.info(
    facts([
      ["Current version", current],
      ["Latest version", latest],
    ]),
  );
  print.info();

  if (!skipConfirm) {
    const ok = await updateCommandDeps.confirmPrompt(`Upgrade ${latest}?`, { defaultYes: true });
    if (!ok) {
      print.note(
        `Update declined. Run \`${FRAMEWORK_NAME} update --yes\` to upgrade without the prompt.`,
      );
      return;
    }
  }

  let isNpmManagedInstall: boolean;
  try {
    isNpmManagedInstall = updateCommandDeps.isNpmManagedInstall();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      print.error("npm is required for self-update but was not found on PATH");
    } else {
      print.error("could not verify the npm installation used for self-update");
    }
    writeNpmOnlyRecoveryMessage();
    process.exitCode = 1;
    return;
  }

  if (!isNpmManagedInstall) {
    writeNpmOnlyRecoveryMessage();
    process.exitCode = 1;
    return;
  }

  progress.handOver("upgrade", `Upgrading to ${latest}`);
  const result = updateCommandDeps.installLatest(latest);
  if (result.status !== 0 || result.error) {
    progress.fail("upgrade");
    print.error(`upgrade command exited with status ${result.status ?? 1}`);
    process.exitCode = 1;
    return;
  }
  progress.succeed("upgrade");
  progress.stop();

  await updateCommandDeps.saveUpdateState(latest);

  const postInstall = updateCommandDeps.runPostInstall(skipConfirm);
  if (postInstall.status !== 0 || postInstall.error) {
    print.note("");
    print.error(
      `Upgraded to ${latest}, but installation is incomplete. Run \`${FRAMEWORK_NAME} install\`.`,
    );
    process.exitCode = 1;
    return;
  }

  print.info(`\n${success(`Updated to ${latest}; installation complete.`)}`);
  const extension = updateCommandDeps.updateEditorExtension();
  if (extension.status !== 0 || extension.error) {
    print.warning(
      `the mate editor extension was not updated; run \`${FRAMEWORK_NAME} vscode setup\`.`,
    );
  }
  print.info(
    `\n${suggestions([
      ["opencode service restart", "load the new plugin into a running OpenCode service"],
    ])}`,
  );
}
