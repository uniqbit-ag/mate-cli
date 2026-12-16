import os from "node:os";
import path from "node:path";

import { isCommandOnPath, runCommand, runShellCommand } from "../utils";
import type { Plugin } from "../plugin";

/** Where Bun's own installer puts the binary: $BUN_INSTALL/bin, else ~/.bun/bin. */
function bunInstallBin(): string {
  return path.join(process.env.BUN_INSTALL || path.join(os.homedir(), ".bun"), "bin");
}

/** PATH plus Bun's own install folder. */
function bunPath(): string {
  return [process.env.PATH ?? "", bunInstallBin()].filter(Boolean).join(path.delimiter);
}

function bunInstallPlan(): { command: string; install: () => Promise<void>; installDir?: string } {
  const pathValue = bunPath();
  if (process.platform === "darwin" && isCommandOnPath("brew", pathValue)) {
    return {
      command: "brew install oven-sh/bun/bun",
      install: () => runCommand("brew", ["install", "oven-sh/bun/bun"]),
    };
  }
  if (process.platform === "win32") {
    const command = 'powershell -ExecutionPolicy Bypass -c "irm bun.sh/install.ps1 | iex"';
    return {
      installDir: bunInstallBin(),
      command,
      install: () =>
        runCommand("powershell", [
          "-ExecutionPolicy",
          "Bypass",
          "-c",
          "irm bun.sh/install.ps1 | iex",
        ]),
    };
  }
  const command = "curl -fsSL https://bun.sh/install | bash";
  return { command, install: () => runShellCommand(command), installDir: bunInstallBin() };
}

export function createBunPlugin(): Plugin {
  return {
    id: "bun",
    kind: "packageManager",
    label: "bun",
    description: "Framework runtime package manager for Node.js workflows.",
    defaultSelected: true,
    isEnabled: (config) => (config.packageManagers ?? ["bun"]).includes("bun"),
    async apply() {},
    async teardown() {},
    getInstallRequirements: () => {
      const plan = bunInstallPlan();
      return [
        {
          id: "core:bun",
          label: "Bun runtime",
          group: "core",
          source: "mate runtime",
          command: plan.command,
          ...(plan.installDir ? { installDir: plan.installDir } : {}),
          fingerprint: `bun:${process.platform}:${plan.command}`,
          detect: () =>
            isCommandOnPath(process.platform === "win32" ? "bun.exe" : "bun", bunPath()),
          install: plan.install,
          verify: () =>
            isCommandOnPath(process.platform === "win32" ? "bun.exe" : "bun", bunPath()),
        },
      ];
    },
  };
}
