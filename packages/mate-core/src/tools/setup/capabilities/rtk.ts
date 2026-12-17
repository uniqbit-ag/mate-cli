import os from "node:os";
import path from "node:path";

import type { CapabilityPlugin, RuntimeContributionsByRuntime, SetupContext } from "../plugin";
import type { InstallRequirement } from "../install-contract";
import { hasRtkCapability } from "../../../runtime/companion-guidance";
import {
  installedVersionOutput,
  isCommandOnPath,
  resolveCommandOnPath,
  runCommand,
  runShellCommand,
  runShellCommandSilently,
} from "../utils";
import { confirm } from "../../../cli/confirm";
import { isDeclinedByMember, type ReadMemberChoices } from "../../../lib/member-choices";
import { toolArtifact, toolVersion, warnOnVersionDrift } from "../../../lib/tool-manifest";

const RTK_VERSION = toolVersion("rtk");

/** How to install the pinned RTK: `command` is what the member reads, and may paste. */
export interface RtkInstallPlan {
  command: string;
  /** Run without a shell; absent means `command` runs through the shell. */
  program?: { file: string; args: string[] };
}

function quotePowerShell(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

/**
 * Downloads the pinned zip, refuses it on a SHA-256 mismatch and copies `rtk.exe` to `installDir`.
 * Holds no `$`, `"`, backtick, `!` or `%`, so pasted as the `-Command` argument it reaches
 * PowerShell unchanged from bash, cmd.exe and PowerShell alike.
 */
function windowsInstallScript(installDir: string): string {
  const artifact = toolArtifact("rtk", "win32-x64");
  const zip = quotePowerShell(artifact.file);
  const unpacked = quotePowerShell(`rtk-${RTK_VERSION}`);
  const target = quotePowerShell(installDir.replaceAll("\\", "/"));
  return [
    "Set-Variable ErrorActionPreference Stop",
    "Set-Variable ProgressPreference SilentlyContinue",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072",
    "Set-Location -LiteralPath ([IO.Path]::GetTempPath())",
    `Invoke-WebRequest -UseBasicParsing -Uri ${quotePowerShell(artifact.url)} -OutFile ${zip}`,
    `if ((Get-FileHash -Algorithm SHA256 -LiteralPath ${zip}).Hash -ne ${quotePowerShell(artifact.sha256)}) ` +
      `{ Remove-Item -LiteralPath ${zip}; throw ${quotePowerShell(`SHA-256 mismatch: ${artifact.file} is not the pinned RTK ${RTK_VERSION}`)} }`,
    `Expand-Archive -LiteralPath ${zip} -DestinationPath ${unpacked} -Force`,
    `New-Item -ItemType Directory -Force -Path ${target} | Out-Null`,
    `Copy-Item -LiteralPath ${quotePowerShell(`rtk-${RTK_VERSION}/rtk.exe`)} -Destination ${target} -Force`,
    `Remove-Item -LiteralPath ${zip},${unpacked} -Recurse -Force`,
  ].join("; ");
}

export function rtkInstallPlan(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
): RtkInstallPlan {
  if (platform === "win32") {
    // install.sh supports only Linux and macOS.
    const args = ["-NoProfile", "-Command", windowsInstallScript(installDir)];
    return {
      command: `powershell -NoProfile -Command "${args[2]}"`,
      program: { file: "powershell", args },
    };
  }
  // The release's installer with RTK_VERSION installs that release and checks its checksum;
  // Homebrew would install the latest formula instead.
  return {
    command: `curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/v${RTK_VERSION}/install.sh | RTK_VERSION=v${RTK_VERSION} sh`,
  };
}

const RTK_INIT_COMMANDS: Record<string, string> = {
  claude: "rtk init -g --auto-patch",
  opencode: "rtk init -g --opencode --auto-patch",
};

const RTK_UNINSTALL_COMMANDS: Record<string, string> = {
  claude: "rtk init -g --uninstall",
  opencode: "rtk init -g --uninstall --opencode",
};

/** Where the pinned install puts `rtk`; it never edits PATH, so a fresh install may be off PATH. */
function rtkInstallDir(): string {
  return process.env.RTK_INSTALL_DIR || path.join(os.homedir(), ".local", "bin");
}

/**
 * True when `rtk` is on PATH or in its install directory; the latter is appended to this
 * process's PATH, last, so its other binaries never shadow the member's.
 */
function locateRtk(installDir: string): boolean {
  if (isCommandOnPath("rtk", process.env.PATH ?? "")) return true;
  if (!isCommandOnPath("rtk", installDir)) return false;
  process.env.PATH = [process.env.PATH, installDir].filter(Boolean).join(path.delimiter);
  return true;
}

/** The first `rtk` on PATH, as PATH names it. */
function defaultRtkBinaryPath(): string | null {
  return resolveCommandOnPath("rtk", process.env.PATH ?? "") ?? null;
}

export type RtkDeps = {
  confirm?: typeof confirm;
  isRtkOnPath?: () => boolean;
  /** Probed when `rtk` is not on PATH; defaults to the installer's target. */
  installDir?: string;
  runRtkInstallCmd?: (cmd: string) => Promise<void>;
  /** Runs a plan's `program`; defaults to `runCommand`. */
  runRtkProgram?: (file: string, args: string[]) => Promise<void>;
  platform?: NodeJS.Platform;
  runRtkCommandSilently?: (cmd: string) => Promise<void>;
  readMemberChoices?: ReadMemberChoices;
  rtkBinaryPath?: () => string | null;
  installedRtkVersion?: (binary: string) => Promise<string | null>;
};

/**
 * Whether this setup run ends the provider's RTK use. The uninstall edits the member's
 * global agent config, which other companions rely on, so only such a transition may run it.
 */
function endsRtkUse(providerId: string, ctx: SetupContext): boolean {
  const previous = ctx.previousSetup;
  if (!previous || !hasRtkCapability(previous.config.capabilities)) return false;
  if (!previous.activeProviders.includes(providerId)) return false;
  const otherProviderStays =
    hasRtkCapability(ctx.config.capabilities) &&
    Object.keys(RTK_INIT_COMMANDS).some(
      (id) => id !== providerId && ctx.activeProviders.includes(id),
    );
  return !otherProviderStays;
}

export function createRtkPlugin(deps: RtkDeps = {}): CapabilityPlugin {
  const askConfirm = deps.confirm ?? confirm;
  const checkRtkPath = deps.isRtkOnPath ?? (() => locateRtk(deps.installDir ?? rtkInstallDir()));
  const runRtkInstall = deps.runRtkInstallCmd ?? runShellCommand;
  const runSilently = deps.runRtkCommandSilently ?? runShellCommandSilently;
  const plan = (): RtkInstallPlan =>
    rtkInstallPlan(deps.installDir ?? rtkInstallDir(), deps.platform);
  const install = ({ command, program }: RtkInstallPlan): Promise<void> =>
    program
      ? (deps.runRtkProgram ?? ((file, args) => runCommand(file, args)))(program.file, program.args)
      : runRtkInstall(command);
  const checkRtkVersion = async (): Promise<void> => {
    const binary = (deps.rtkBinaryPath ?? defaultRtkBinaryPath)();
    if (!binary) return;
    const installed = await (deps.installedRtkVersion ?? installedVersionOutput)(binary);
    warnOnVersionDrift("rtk", installed, plan().command, binary);
  };

  return {
    id: "rtk",
    kind: "capability",
    label: "RTK",
    description: "Patch supported agent providers with RTK when selected.",
    defaultSelected: false,
    isEnabled: (config) => hasRtkCapability(config.capabilities),
    getRuntimeContributions(): RuntimeContributionsByRuntime {
      return { claude: { permissionEntries: ["Bash(rtk:*)"] } };
    },
    getInstallRequirements: (): InstallRequirement[] => {
      const current = plan();
      const command = current.command;
      return [
        {
          id: "capability:rtk",
          label: "RTK CLI",
          group: "companion",
          source: "RTK capability",
          recommendedBy: ["rtk"],
          command,
          installDir: deps.installDir ?? rtkInstallDir(),
          fingerprint: `rtk:${command}`,
          detect: checkRtkPath,
          install: () => install(current),
          verify: checkRtkPath,
          update: checkRtkVersion,
        },
      ];
    },
    async apply(ctx) {
      if (checkRtkPath() || ctx.mode !== "setup") return;
      if (await isDeclinedByMember(ctx.companionPath, ["rtk"], deps.readMemberChoices)) return;

      const current = plan();
      process.stdout.write(`rtk binary not found. To install:\n  ${current.command}\n`);
      if (await askConfirm("Run this install command now?")) {
        await install(current);
      }
    },
    async teardown(_ctx) {},
    forProvider: {
      claude: {
        async apply(ctx: SetupContext) {
          if (!checkRtkPath()) return;
          const run = ctx.mode === "sync" ? runSilently : runRtkInstall;
          await run(RTK_INIT_COMMANDS.claude);
        },
        async teardown(ctx: SetupContext) {
          if (endsRtkUse("claude", ctx) && checkRtkPath()) {
            await runRtkInstall(RTK_UNINSTALL_COMMANDS.claude);
          }
        },
      },
      opencode: {
        async apply(ctx: SetupContext) {
          if (!checkRtkPath()) return;
          const run = ctx.mode === "sync" ? runSilently : runRtkInstall;
          await run(RTK_INIT_COMMANDS.opencode);
        },
        async teardown(ctx: SetupContext) {
          if (endsRtkUse("opencode", ctx) && checkRtkPath()) {
            await runRtkInstall(RTK_UNINSTALL_COMMANDS.opencode);
          }
        },
      },
    },
  };
}
