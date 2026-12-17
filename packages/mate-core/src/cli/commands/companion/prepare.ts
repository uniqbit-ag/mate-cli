import path from "node:path";

import { readOptions } from "../../options";
import { preparePrebuiltWorkspace } from "../../../lib/prebuilt-workspace-prepare";
import { success } from "../../output";
import { print } from "../../print";

const companionPrepareCommandDeps = {
  preparePrebuiltWorkspace,
};

/**
 * @command mate companion prepare --from <bundle> [companion-path]
 * @description Prepares the companion's machine-local dependency workspace by
 * validating and copying a fully installed prebuilt bundle. Runs no package
 * manager, no dependency resolution, and no installation script; presents no
 * selection and changes none.
 * @flags
 * - `--from PATH` — the prebuilt, fully installed workspace to copy.
 */
export async function runCompanionPrepareCommand(argv: string[] = []): Promise<void> {
  const options = readOptions("companion prepare", argv);
  const [folder, ...extra] = options.args;
  const bundle = options.value("--from");
  if (extra.length > 0 || bundle === undefined) {
    print.error(
      bundle === undefined
        ? "`companion prepare` requires `--from <bundle>`."
        : "`companion prepare` accepts at most one path.",
    );
    process.exitCode = 1;
    return;
  }

  const companionPath = path.resolve(folder ?? process.cwd());
  const result = await companionPrepareCommandDeps.preparePrebuiltWorkspace(
    companionPath,
    path.resolve(bundle),
  );

  if (!result.ok) {
    print.error(
      [
        "cannot prepare local dependencies:",
        ...result.failures.map((reason) => `  ${reason}`),
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  print.info(
    success(
      `${result.reused ? "Reused" : "Prepared"} local dependencies at ${result.workspacePath}`,
    ),
  );
}
