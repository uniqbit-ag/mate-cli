import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { mateHome, runtimeMateBin } from "../../../runtime/runtime-directory";

export type AccessFn = (target: string, mode: number) => Promise<void>;

/**
 * A sandboxed pi (nono) without a grant on `~/.mate` cannot run the `mate` shim, so
 * every workflow step fails with "Operation not permitted". Warns with the profile
 * entries that fix it; a missing path is not a sandbox block, and the profile stays
 * the user's to edit.
 */
export async function sandboxAccessWarning(
  options: { home?: string; access?: AccessFn } = {},
): Promise<string | undefined> {
  const access = options.access ?? fs.access;
  const checks: [string, number][] = [
    [runtimeMateBin(options.home), constants.X_OK],
    [mateHome(options.home), constants.W_OK],
    [
      path.join(options.home || process.env.HOME || "", ".local", "share", "openspec"),
      constants.R_OK,
    ],
  ];
  const blocked: string[] = [];
  for (const [target, mode] of checks) {
    try {
      await access(target, mode);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") blocked.push(target);
    }
  }
  if (blocked.length === 0) return undefined;

  return [
    `mate: the sandbox blocks ${blocked.join(", ")}; \`mate\` calls inside pi will fail with "Operation not permitted".`,
    "Add these entries to the nono profile pi runs with (e.g. ~/.config/nono/pi-local.json), then restart pi:",
    '"filesystem": {',
    '  "read": ["$HOME/.mate", "$HOME/.local/share/openspec"],',
    '  "allow": ["$HOME/.mate"]',
    "}",
  ].join("\n");
}
