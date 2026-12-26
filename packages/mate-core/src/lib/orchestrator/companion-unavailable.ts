import { existsSync } from "node:fs";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { frameworkConfigPath } from "../../runtime/framework";
import { isDirectory } from "../../runtime/git-layout";
import { ConfigError } from "./types";

/** A linked companion's folder, or its `framework.yaml`, is missing; the message names the remedies. */
export class CompanionUnavailableError extends ConfigError {}

export function missingFoldersError(folders: readonly string[]): CompanionUnavailableError {
  const [first, ...others] = folders;
  const named =
    others.length === 0
      ? `companion folder not found: ${first}`
      : ["companion folders not found:", ...folders.map((folder) => `  - ${folder}`)].join("\n");
  return new CompanionUnavailableError(
    `${named}\nMake it available again, for example by connecting its drive, or run \`${FRAMEWORK_NAME} companion link\` in the working repository to replace the link.`,
  );
}

export function missingSettingsError(configPath: string): CompanionUnavailableError {
  const companionPath = path.resolve(path.dirname(configPath), "..", "..");
  if (!isDirectory(companionPath)) return missingFoldersError([companionPath]);
  return new CompanionUnavailableError(
    `${configPath} is missing.\nRestore it from the companion's Git history, or run \`${FRAMEWORK_NAME} companion setup\` in ${companionPath} to set it up again.`,
  );
}

/** Throws `missingSettingsError` when the companion has no `framework.yaml`. */
export function requireSettings(companionPath: string): void {
  const configPath = frameworkConfigPath(companionPath);
  if (!existsSync(configPath)) throw missingSettingsError(configPath);
}
