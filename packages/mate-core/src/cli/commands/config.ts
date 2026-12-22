import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { once } from "node:events";

import { readOptions } from "../options";
import { FRAMEWORK_NAME } from "../../framework";
import { windowsProgram } from "../../runtime/windows-programs";

const getGlobalConfigDir = () => path.join(os.homedir(), `.${FRAMEWORK_NAME}`);

/**
 * @command mate config
 * @description Opens the global mate config directory (`~/.<frameworkName>`) in the
 * OS's default file manager (Finder/Explorer/xdg-open), or in VS Code when `--vscode`
 * is passed.
 * @flags
 * - `--vscode` — open the directory in VS Code instead of the OS file manager.
 */
export async function runConfigCommand(argv: string[]): Promise<void> {
  const vscode = readOptions("config", argv).has("--vscode");

  if (vscode) {
    execSync(`code "${getGlobalConfigDir()}"`, { stdio: "inherit" });
  } else {
    const platform = process.platform;
    if (platform === "darwin") {
      execSync(`open "${getGlobalConfigDir()}"`, { stdio: "inherit" });
    } else if (platform === "win32") {
      // Explorer exits 1 even when it opened the folder.
      const explorer = spawn(windowsProgram("explorer.exe"), [getGlobalConfigDir()], {
        detached: true,
        stdio: "ignore",
      });
      await once(explorer, "spawn");
      explorer.unref();
    } else {
      execSync(`xdg-open "${getGlobalConfigDir()}"`, { stdio: "inherit" });
    }
  }
}
