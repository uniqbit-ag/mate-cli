import fs from "node:fs/promises";

import { isChangeName } from "../../../../lib/change-layout";
import { typeOfChange } from "../../../../lib/delivery/record-delivery";
import {
  resolveSubmitted,
  type PartResolution,
  type ResolveResult,
} from "../../../../lib/delivery/staging/resolve";
import { readOptions } from "../../../options";
import {
  reportNoWorkflow,
  resolveDeliveryEnvironment,
  type DeliveryEnvironmentDeps,
} from "./environment";
import { commandOutput } from "./output";

export interface ResolveCommandDeps extends DeliveryEnvironmentDeps {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  resolve?: typeof resolveSubmitted;
}

/**
 * @command mate artifact resolve <change>
 * @description Resolves a publication conflict on requirements changed on the default branch
 * since the submitted change's delta was written: rewrites each requirement's `MODIFIED` body
 * in the change's folder on the pending branch to the text in its `--file`, from any machine.
 * The commit sets the change's `specBase` to the fetched default tip and clears its `blocked`
 * entry, so publishing its Delivery Group again applies the resolved text. Pushed without force,
 * rebuilt up to three times; the checkout is not touched.
 * @flags
 * - `--capability <capability>` — the capability whose delta names the requirement.
 * - `--requirement <name>` — the requirement, as `conflict.requirement` in the publish result
 *   names it.
 * - `--file <path>` — the requirement's body as it should read, without its heading.
 * - `--json` — emit a {@link ResolveResult}.
 * @remarks The three value flags form one triple and repeat together, in order, once per
 * requirement. Refused, naming them in `unresolved`, while another requirement of the change
 * changed since its delta was written and is not resolved in the same call, and when a named
 * requirement changed again after the conflict was reported: publish again first. A requirement
 * removed on the default branch, or one the delta removes or only renames, is refused: the delta is
 * fixed and submitted again. Exits non-zero when nothing was resolved.
 */
export async function runArtifactResolveCommand(
  argv: string[],
  deps: ResolveCommandDeps = {},
): Promise<void> {
  const { emitOut, error } = commandOutput(deps);
  const options = readOptions("artifact resolve", argv);
  const capabilities = options.values("--capability");
  const requirements = options.values("--requirement");
  const files = options.values("--file");
  const [change, ...extra] = options.args;
  if (!change || extra.length > 0 || !isChangeName(change)) {
    error("mate: artifact resolve requires one submitted change name.");
    process.exitCode = 1;
    return;
  }
  if (
    capabilities.length === 0 ||
    capabilities.length !== requirements.length ||
    capabilities.length !== files.length
  ) {
    error(
      "mate: artifact resolve requires --capability, --requirement and --file, once per requirement.",
    );
    process.exitCode = 1;
    return;
  }
  const parts: PartResolution[] = [];
  for (const [index, file] of files.entries()) {
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text === null || text.trim().length === 0) {
      error(`mate: ${file} cannot be read or is empty.`);
      process.exitCode = 1;
      return;
    }
    parts.push({
      part: { capability: capabilities[index]!, requirement: requirements[index]! },
      text,
    });
  }

  const environment = await resolveDeliveryEnvironment(deps);
  if ("error" in environment) {
    error(environment.error);
    process.exitCode = 1;
    return;
  }
  if ("none" in environment) return reportNoWorkflow(options.has("--json"), emitOut);
  const resolve = deps.resolve ?? resolveSubmitted;
  const { companionPath } = environment;
  const artifactType = await typeOfChange(environment, change);
  const result: ResolveResult = await (artifactType
    ? resolve(companionPath, change, parts, { artifactType })
    : resolve(companionPath, change, parts));
  if (result.status === "refused") {
    error(result.message);
    process.exitCode = 1;
  }
  if (options.has("--json")) emitOut(JSON.stringify(result));
  else if (result.status !== "refused") emitOut(result.message);
}
