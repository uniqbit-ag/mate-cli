import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { readFrameworkKind } from "../../runtime/framework";
import { GlobalConfigStore } from "./global-config-store";

export type CompanionRegistrationResult =
  | { ok: true; companionPath: string; alreadyRegistered: boolean }
  | { ok: false; companionPath: string; reason: string };

export interface RegisterConfiguredCompanionDeps {
  globalConfigStore?: Pick<GlobalConfigStore, "list" | "register">;
  readFile?: typeof fs.readFile;
}

/**
 * Registration for a Companion Repository that already carries its own
 * configuration: never presents a selection, never reads stdin, and never
 * writes the companion's configuration — only the global registry entry.
 */
export async function registerConfiguredCompanion(
  rawCompanionPath: string,
  deps: RegisterConfiguredCompanionDeps = {},
): Promise<CompanionRegistrationResult> {
  const companionPath = path.resolve(rawCompanionPath);
  const readFile = deps.readFile ?? fs.readFile;
  const store = deps.globalConfigStore ?? new GlobalConfigStore();

  const declared = await readFrameworkKind(companionPath, (target) => readFile(target, "utf8"));
  if (declared.kind === "absent") {
    return {
      ok: false,
      companionPath,
      reason: `${companionPath} carries no companion configuration (${path.join(`.${FRAMEWORK_NAME}`, "config", "framework.yaml")} is missing); there is nothing to register.`,
    };
  }

  if (declared.kind === "unreadable") {
    return {
      ok: false,
      companionPath,
      reason: `${companionPath} carries an unreadable companion configuration; there is nothing to register.`,
    };
  }

  if (declared.type !== "companion") {
    return {
      ok: false,
      companionPath,
      reason: `${companionPath} is a "${declared.type}" framework, not a companion; there is nothing to register.`,
    };
  }

  const alreadyRegistered = (await store.list()).some(
    (entry) => path.resolve(entry) === companionPath,
  );
  await store.register(companionPath);

  return { ok: true, companionPath, alreadyRegistered };
}
