import { typeOfChange, type DeliveryRefusal } from "../../../../lib/delivery/record-delivery";
import type { dropSubmitted, DropResult } from "../../../../lib/delivery/staging/submit";
import {
  dropChanges,
  submitChanges,
  type SubmitChangeDeps,
  type SubmitResult,
} from "../../../../lib/delivery/submit-change";
import { readOptions } from "../../../options";
import {
  branchFlagsFrom,
  canonicalRepository,
  deliveryEditFrom,
  DIRECT_NEEDS_BRANCH,
  repositoryFlag,
  repeatedOptionError,
} from "./branch-flags";
import {
  reportNoWorkflow,
  resolveDeliveryEnvironment,
  type DeliveryEnvironmentDeps,
} from "./environment";
import {
  commandOutput,
  renderDelivery,
  renderOutcome,
  refusalWithHints,
  sharedRefusalMessage,
  unscopedDeliveryWarning,
} from "./output";

export interface SubmitCommandDeps
  extends DeliveryEnvironmentDeps, Omit<SubmitChangeDeps, "onWarnings"> {
  dropSubmitted?: typeof dropSubmitted;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function refusalMessage(refusal: DeliveryRefusal): string {
  if (refusal.reason === "unknown-change") {
    return `mate: no active change named "${refusal.change}" to submit.`;
  }
  return sharedRefusalMessage(refusal);
}

/** Warnings are not repeated here: they go to stderr before anything is pushed. */
function renderDetails(result: SubmitResult): string[] {
  return [
    ...result.record.deliveries.map(renderDelivery),
    ...result.outcomes.flatMap(renderOutcome),
    `  delivery: ${result.settlement.status}`,
    ...(result.secretFindings ?? []).map(
      (finding) => `  secret: ${finding.path}:${finding.line} (${finding.ruleId})`,
    ),
  ];
}

/**
 * @command mate artifact submit <change>...
 * @description Submits finished changes, each with its whole Workset, for publication before
 * their delivery is merged. Per named change: records and refreshes the delivery as
 * `artifact link` would, writes overlap, dependency, incomplete-planning and Delivery Group
 * warnings to stderr, and runs the artifact type's check (`openspec validate <change>
 * --strict`). The other active changes of its Delivery Group (`<repository>/<delivery-branch>`,
 * or `change/<change>` without a branch) in this checkout join when all their tasks are
 * checked, and its `submitted` members edited since this checkout submitted or took them go
 * through the same steps and get a result entry. The group is then pushed whole, in one
 * secret-scanned commit that sets `state: submitted` in each `delivery.yaml` and carries a
 * `Mate-Transaction` trailer, to the pending branch, the inbox `mate/inbox`. While a member has
 * open tasks or fails its check the group answers `waiting`, naming it, and nothing is pushed or
 * changed. The commit is built in a
 * temporary worktree, pushed without force and rebuilt up to three times; the checkout is not
 * touched.
 * Nothing is archived and no canonical spec is written; publication does that after the merge.
 * @flags
 * - `--drop` — instead drop each named change: set `state: dropped` in a local copy and remove
 *   its folder from the pending branch, from any machine.
 * - `--repository <org/repo>` — the delivery `--branch` or `--not-applicable` records; defaults
 *   to the Working Repository.
 * - `--branch <branch>` / `--direct` — record the delivery branch first, as `artifact link`.
 * - `--not-applicable <reason>` — record that no branch delivers this change.
 * - `--skip-branch` — submit with an unlinked record when the user skips the question, so
 *   publication asks again.
 * - `--fetch` — fetch the default and delivery branches before the merge check even when the
 *   companion's Git mode is not `auto`.
 * - `--json` — emit an array of {@link SubmitResult} (with `--drop`, of drop results), one per
 *   change.
 * @remarks `needs-branch` and `waiting` are answers, not refusals (exit 0). A change whose plan
 * leaves a required stage before `submit` open (unchecked tasks, or no tasks) is submitted with a
 * warning of kind `stage-open` naming the stage, what is open and the skill to run. Submitting
 * counts every other step before `mate-submit-change` that was not reported with
 * `mate workflow done`, named in a warning of kind `step-counted`. Like every warning neither
 * blocks. A failed check
 * or push exits non-zero and changes no state; running submit again retries, and an unchanged
 * resubmit adds no commit. A change is `submitted` only once it is on the pending branch.
 * Refused, with nothing recorded, when Git would settle a named change's delivery as merged
 * while a work tree that has its branch checked out holds modified tracked files.
 */
export async function runArtifactSubmitCommand(
  argv: string[],
  deps: SubmitCommandDeps = {},
  mode: { holdPush?: boolean } = {},
): Promise<void> {
  const { emitOut, emitErr, warn, error } = commandOutput(deps);
  const options = readOptions("artifact submit", argv);
  const flagError = repeatedOptionError(options, ["--repository", "--branch", "--not-applicable"]);
  if (flagError) {
    error(flagError);
    process.exitCode = 1;
    return;
  }
  const json = options.has("--json");
  const changes = options.args;
  const branchFlags = branchFlagsFrom(options);
  const { branch, notApplicable } = branchFlags;
  const skip = options.has("--skip-branch");

  if (changes.length === 0) {
    error("mate: artifact submit requires a change name.");
    process.exitCode = 1;
    return;
  }
  if (options.has("--drop")) {
    const environment = await resolveDeliveryEnvironment(deps);
    if ("error" in environment) {
      error(environment.error);
      process.exitCode = 1;
      return;
    }
    if ("none" in environment) return reportNoWorkflow(json, emitOut);
    const dropped: DropResult[] = [];
    for (const change of changes) {
      const artifactType = await typeOfChange(environment, change);
      dropped.push(
        ...(await dropChanges(environment.companionPath, [change], {
          ...deps,
          ...(artifactType ? { artifactType } : {}),
        })),
      );
    }
    for (const result of dropped) {
      if (result.status === "refused") {
        error(result.message);
        process.exitCode = 1;
      } else if (!json) emitOut(result.message);
    }
    if (json) emitOut(JSON.stringify(dropped));
    return;
  }
  if ([branch !== undefined, notApplicable !== undefined, skip].filter(Boolean).length > 1) {
    error("mate: pass only one of --branch, --not-applicable, or --skip-branch.");
    process.exitCode = 1;
    return;
  }
  if (branchFlags.direct && branch === undefined) {
    error(DIRECT_NEEDS_BRANCH);
    process.exitCode = 1;
    return;
  }
  const requested = repositoryFlag(options);
  if ("error" in requested) {
    error(requested.error);
    process.exitCode = 1;
    return;
  }
  if (requested.repository !== undefined && branch === undefined && notApplicable === undefined) {
    error("mate: --repository names the delivery --branch or --not-applicable records.");
    process.exitCode = 1;
    return;
  }

  const environment = await resolveDeliveryEnvironment(deps);
  if ("error" in environment) {
    error(environment.error);
    process.exitCode = 1;
    return;
  }
  if ("none" in environment) return reportNoWorkflow(json, emitOut);
  const repository = canonicalRepository(environment, requested.repository);
  const delivery = deliveryEditFrom(branchFlags);
  const outcome = await submitChanges(
    environment,
    {
      changes,
      ...(repository ? { repository } : {}),
      ...(delivery ? { delivery } : {}),
      skipBranch: skip,
      fetch: options.has("--fetch"),
      ...(mode.holdPush ? { holdPush: true } : {}),
    },
    {
      ...deps,
      onWarnings: (change, warnings, unscoped) => {
        for (const warning of warnings) warn(warning.message);
        for (const entry of unscoped) warn(unscopedDeliveryWarning(change, entry));
      },
    },
  );
  if ("refusal" in outcome) {
    const { refusal } = outcome;
    error(await refusalWithHints(refusalMessage(refusal), refusal, environment.companionPath));
    process.exitCode = 1;
    return;
  }

  const { results } = outcome;
  for (const result of results) {
    for (const diagnostic of result.diagnostics) warn(diagnostic);
  }
  for (const result of results) {
    const failed = result.status === "failed";
    if (failed) {
      error(result.message);
      process.exitCode = 1;
    } else if (!json) emitOut(result.message);
    if (!json) for (const line of renderDetails(result)) (failed ? emitErr : emitOut)(line);
  }
  if (json) emitOut(JSON.stringify(results));
}
