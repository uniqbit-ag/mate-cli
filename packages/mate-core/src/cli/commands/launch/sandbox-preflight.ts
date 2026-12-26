import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { openSpecConfigDir, openSpecDataDir } from "../../../lib/orchestrator/openspec-store";
import { mateHome, runtimeMateBin } from "../../../runtime/runtime-directory";
import { errnoCode } from "../../../runtime/errno";
import { slashPath } from "../../../runtime/slash-path";

export type AccessFn = (target: string, mode: number) => Promise<void>;

/**
 * A path as the nono profile spells it: `$HOME/...` when the value sits under the
 * home folder, the absolute path otherwise (an XDG dir may live anywhere).
 */
function profileEntry(target: string, homedir: string): string {
  const home = homedir.endsWith(path.sep) ? homedir : `${homedir}${path.sep}`;
  return target.startsWith(home) ? `$HOME/${slashPath(target.slice(home.length))}` : target;
}

/**
 * A sandboxed pi (nono) without a grant on `~/.mate` cannot run the `mate` shim, so
 * every workflow step fails with "Operation not permitted". Warns with the profile
 * entries that fix it; a missing path is not a sandbox block.
 */
export async function sandboxAccessWarning(
  options: { home?: string; access?: AccessFn; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
  const access = options.access ?? fs.access;
  const env = options.env ?? process.env;
  const homedir = options.home || process.env.HOME || os.homedir();
  const dataDir = openSpecDataDir(env, process.platform, homedir);
  const configDir = openSpecConfigDir(env, process.platform, homedir);
  const checks: [string, number][] = [
    [runtimeMateBin(options.home), constants.X_OK],
    [mateHome(options.home), constants.W_OK],
    [dataDir, constants.R_OK],
    [configDir, constants.R_OK],
  ];
  const results = await Promise.all(
    checks.map(async ([target, mode]) => {
      try {
        await access(target, mode);
        return undefined;
      } catch (error) {
        const code = errnoCode(error);
        return code === "EPERM" || code === "EACCES" ? target : undefined;
      }
    }),
  );
  const blocked = results.filter((target): target is string => target !== undefined);
  if (blocked.length === 0) return undefined;

  const readEntries = [
    "$HOME/.mate",
    profileEntry(dataDir, homedir),
    profileEntry(configDir, homedir),
  ];
  return [
    `mate: the sandbox blocks ${blocked.join(", ")}; \`mate\` calls inside pi will fail with "Operation not permitted".`,
    "Add these entries to the nono profile pi runs with (e.g. ~/.config/nono/pi-local.json), then restart pi:",
    '"filesystem": {',
    `  "read": [${readEntries.map((entry) => JSON.stringify(entry)).join(", ")}],`,
    '  "allow": ["$HOME/.mate"]',
    "}",
  ].join("\n");
}
