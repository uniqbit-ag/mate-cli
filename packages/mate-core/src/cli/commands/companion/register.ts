import path from "node:path";

import { readOptions } from "../../options";
import { registerConfiguredCompanion } from "../../../lib/orchestrator/companion-registration";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { success } from "../../output";
import { print } from "../../print";

export const companionRegisterCommandDeps = {
  registerConfiguredCompanion,
  createGlobalConfigStore: () => new GlobalConfigStore(),
};

/**
 * @command mate companion register [path]
 * @description Registers an already-configured Companion Repository in the
 * global registry. Presents no selection, reads no input, and writes nothing
 * inside the companion — the path a script or container entrypoint calls.
 * @remarks Defaults to the current directory. Exits non-zero when the target
 * carries no companion configuration.
 */
export async function runCompanionRegisterCommand(argv: string[] = []): Promise<void> {
  const [folder, ...extra] = readOptions("companion register", argv).args;
  if (extra.length > 0) {
    print.error("`companion register` accepts at most one path.");
    process.exitCode = 1;
    return;
  }

  const target = path.resolve(folder ?? process.cwd());
  const result = await companionRegisterCommandDeps.registerConfiguredCompanion(target, {
    globalConfigStore: companionRegisterCommandDeps.createGlobalConfigStore(),
  });

  if (!result.ok) {
    print.error(result.reason);
    process.exitCode = 1;
    return;
  }

  print.info(
    success(
      `${result.alreadyRegistered ? "Already registered" : "Registered"} companion: ${result.companionPath}`,
    ),
  );
}
