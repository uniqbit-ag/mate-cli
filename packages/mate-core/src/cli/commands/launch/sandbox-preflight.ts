import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";

import { openSpecConfigDir, openSpecDataDir } from "../../../lib/orchestrator/openspec-store";
import { mateHome, runtimeMateBin } from "../../../runtime/runtime-directory";

export type AccessFn = (target: string, mode: number) => Promise<void>;

/**
 * A sandboxed pi (nono) without a grant on `~/.mate` cannot run the `mate` shim, so
 * every workflow step fails with "Operation not permitted". Warns with the profile
 * entries that fix it; a missing path is not a sandbox block, and the profile stays
 * the user's to edit.
 */
export async function sandboxAccessWarning(
  options: { home?: string; access?: AccessFn; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
  const access = options.access ?? fs.access;
  const env = options.env ?? process.env;
  const homedir = options.home || process.env.HOME || os.homedir();
  const checks: [string, number][] = [
    [runtimeMateBin(options.home), constants.X_OK],
    [mateHome(options.home), constants.W_OK],
    [openSpecDataDir(env, process.platform, homedir), constants.R_OK],
    [openSpecConfigDir(env, process.platform, homedir), constants.R_OK],
  ];
  const results = await Promise.all(
    checks.map(async ([target, mode]) => {
      try {
        await access(target, mode);
        return undefined;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "EPERM" || code === "EACCES" ? target : undefined;
      }
    }),
  );
  const blocked = results.filter((target): target is string => target !== undefined);
  if (blocked.length === 0) return undefined;

  return [
    `mate: the sandbox blocks ${blocked.join(", ")}; \`mate\` calls inside pi will fail with "Operation not permitted".`,
    "Add these entries to the nono profile pi runs with (e.g. ~/.config/nono/pi-local.json), then restart pi:",
    '"filesystem": {',
    '  "read": ["$HOME/.mate", "$HOME/.local/share/openspec", "$HOME/.config/openspec"],',
    '  "allow": ["$HOME/.mate"]',
    "}",
  ].join("\n");
}
