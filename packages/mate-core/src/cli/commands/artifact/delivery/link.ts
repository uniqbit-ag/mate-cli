import {
  recordDelivery,
  type DeliveryRefusal,
  type DeliveryResult,
  type RecordDeliveryDeps,
} from "../../../../lib/delivery/record-delivery";
import { applyWarnings, type DependencyWarning } from "../../../../lib/delivery/overlap";
import { isJiraKey, JIRA_KEY_EXAMPLES, normalizeJiraKey } from "../../../../lib/delivery/record";
import { attributeCurrentSession } from "../../../../lib/session-attribution";
import { claudeSessionIsolation } from "../../../../runtime/claude-bg-isolation";
import { readOptions } from "../../../options";
import { normalizeKind } from "../../../../runtime/branch-template";
import {
  branchFlagsFrom,
  canonicalRepository,
  confirmFlag,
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

export interface LinkCommandDeps extends DeliveryEnvironmentDeps, RecordDeliveryDeps {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  attribute?: typeof attributeCurrentSession;
  sessionEnv?: Record<string, string | undefined>;
}

/**
 * `warnings`: declared dependencies not implemented yet; they inform and never block.
 * `session.isolated`: a Claude Code background session outside a linked worktree, where
 * it may not write.
 */
export type LinkResult = DeliveryResult & {
  warnings: DependencyWarning[];
  session: { isolated: boolean };
};

function refusalMessage(refusal: DeliveryRefusal): string {
  if (refusal.reason === "unknown-change") {
    return `mate: no active or archived change named "${refusal.change}".`;
  }
  return sharedRefusalMessage(refusal);
}

function renderHuman(result: LinkResult): string[] {
  const lines = [`${result.change}: ${result.settlement.status}`];
  lines.push(...result.record.deliveries.map(renderDelivery));
  for (const repository of result.settlement.missing) {
    lines.push(`  ${repository}: no delivery recorded (named in the change's scopes)`);
  }
  for (const outcome of result.outcomes) lines.push(...renderOutcome(outcome));
  return lines;
}

/**
 * @command mate artifact link <change>...
 * @description Writes a change's Delivery Record (`delivery.yaml`)
 * for active and archived changes. Records the delivery branch or a
 * not-applicable reason per Working Repository, an informational PR URL, merge results
 * from a checkout linked on this machine (`--refresh`, source `git`), or the user's answer
 * (`--confirm-*`, source `user`).
 * @flags
 * - `--repository <org/repo>` — the delivery to edit; defaults to the Working Repository, or in
 *   an Umbrella Repository to the change's only scoped child.
 * - `--branch <branch>` — record the delivery branch; a protected branch needs `--direct`.
 * - `--direct` — with `--branch`, record a direct delivery, settled only by the user's answer; required for a protected branch.
 * - `--not-applicable <reason>` — no branch delivers this change in the repository.
 * - `--pr <url>` — record the PR URL; kept over one a refresh finds, and its head ref recovers
 *   the head of a deleted branch.
 * - `--ticket <KEY>` — record the Delivery Branch resolved with this Jira key (`ABC-123` or
 *   `ABC_X-123`, any case): a new branch is named by the branch template (default
 *   `workset/<TICKET>-<workset-id>`), while a recorded, inherited,
 *   or existing branch is kept. The key is not stored. Excludes `--branch` and
 *   `--not-applicable`; refused unless the companion's ticket format is `jira`.
 * - `--kind <kind>` — record the Delivery Branch resolved with this kind: a new branch takes it
 *   in the branch template's `{kind}` (e.g. `{kind}/{ticket}-{workset}` → `bugfix/<id>`), and
 *   only branches under it are looked for, while a recorded or inherited branch is kept. The
 *   kind is not stored. Combines with `--ticket`; excludes `--branch` and `--not-applicable`;
 *   refused unless the template has `{kind}` and the workflow's `branch.kinds` lists it.
 * - `--refresh` — check each recorded branch in its checkout linked on this machine: a merge
 *   commit or a default-branch commit containing its head records it merged; anything else is
 *   an outcome needing an answer (`answerReason`: `likely-merged`, `empty-branch`, `not-on-default`,
 *   `branch-deleted`, `no-checkout`, `direct`).
 * - `--fetch` — with `--refresh`, fetch the default and delivery branches and list the
 *   remote's pull refs first even when the companion's Git mode is not `auto`.
 * - `--confirm-merged` / `--confirm-open` / `--confirm-dropped` — the user's answer.
 * - `--spec-base` — record the companion's `HEAD` as the commit the change's delta specs are
 *   written against, unless one is recorded; any first write of the record does too.
 * - `--json` — emit an array of {@link LinkResult}, one per change.
 * @remarks Warns, without blocking, about each `dependsOn` change that is neither archived,
 * submitted nor fully implemented. Without an edit flag or `--refresh` it only reads the record and writes nothing.
 * Every result reports `session.isolated`: true in a Claude Code background session
 * (`CLAUDE_JOB_DIR`) whose isolation (the job's, else its launch `--settings`, else
 * `worktree.bgIsolation` in the Claude settings files) is not `none`, when the Working
 * Repository (else the current folder) lies in a Git checkout that is not a linked
 * worktree. An isolation value other than `worktree` or `none` is ignored with a warning.
 * Network requests go only to a linked checkout's `origin`, through `git fetch` and
 * `git ls-remote` with `--refresh` in Git mode `auto` or with `--fetch`. Only `git` is started;
 * no credential is read, and no repository a record names is inspected unless it is
 * linked on this machine.
 */
export async function runArtifactLinkCommand(
  argv: string[],
  deps: LinkCommandDeps = {},
): Promise<void> {
  const { emitOut, warn, error } = commandOutput(deps);
  const options = readOptions("artifact link", argv);
  const flagError = repeatedOptionError(options, [
    "--repository",
    "--branch",
    "--not-applicable",
    "--pr",
    "--ticket",
    "--kind",
  ]);
  if (flagError) {
    error(flagError);
    process.exitCode = 1;
    return;
  }
  const changes = options.args;
  const branchFlags = branchFlagsFrom(options);
  const { branch, notApplicable } = branchFlags;
  const pr = options.value("--pr");
  const ticket = options.value("--ticket");
  const givenKind = options.value("--kind");
  const kind = givenKind === undefined ? undefined : normalizeKind(givenKind);
  const confirmation = confirmFlag(options);

  if (changes.length === 0) {
    error("mate: artifact link requires a change name.");
    process.exitCode = 1;
    return;
  }
  if (options.has("--fetch") && !options.has("--refresh")) {
    error("mate: --fetch needs --refresh.");
    process.exitCode = 1;
    return;
  }
  if (branch !== undefined && notApplicable !== undefined) {
    error("mate: --branch and --not-applicable exclude each other.");
    process.exitCode = 1;
    return;
  }
  if ("error" in confirmation) {
    error(confirmation.error);
    process.exitCode = 1;
    return;
  }
  if (branchFlags.direct && branch === undefined) {
    error(DIRECT_NEEDS_BRANCH);
    process.exitCode = 1;
    return;
  }
  if (pr !== undefined && !/^https?:\/\/\S+$/.test(pr)) {
    error("mate: --pr expects the PR's URL.");
    process.exitCode = 1;
    return;
  }
  if (ticket !== undefined && !isJiraKey(ticket)) {
    error(`mate: --ticket expects a Jira key such as ${JIRA_KEY_EXAMPLES}.`);
    process.exitCode = 1;
    return;
  }
  if (ticket !== undefined && (branch !== undefined || notApplicable !== undefined)) {
    error("mate: --ticket names the resolved branch; it excludes --branch and --not-applicable.");
    process.exitCode = 1;
    return;
  }
  if (kind !== undefined && (branch !== undefined || notApplicable !== undefined)) {
    error("mate: --kind names the resolved branch; it excludes --branch and --not-applicable.");
    process.exitCode = 1;
    return;
  }
  const requested = repositoryFlag(options);
  if ("error" in requested) {
    error(requested.error);
    process.exitCode = 1;
    return;
  }

  const environment = await resolveDeliveryEnvironment(deps);
  if ("error" in environment) {
    error(environment.error);
    process.exitCode = 1;
    return;
  }
  if ("none" in environment) return reportNoWorkflow(options.has("--json"), emitOut);
  if (environment.ticket?.diagnostic) warn(environment.ticket.diagnostic);
  if (environment.protectionDiagnostic) warn(environment.protectionDiagnostic);
  const repository = canonicalRepository(environment, requested.repository);
  const { confirm } = confirmation;
  const delivery = deliveryEditFrom(branchFlags);
  const outcome = await recordDelivery(
    environment,
    {
      changes,
      ...(repository ? { repository } : {}),
      edit: {
        ...(delivery ? { delivery } : {}),
        ...(pr !== undefined ? { pr } : {}),
        ...(confirm ? { confirm } : {}),
        ...(ticket !== undefined ? { ticket: normalizeJiraKey(ticket) } : {}),
        ...(kind !== undefined ? { kind } : {}),
      },
      refresh: options.has("--refresh"),
      fetch: options.has("--fetch"),
      specBase: options.has("--spec-base"),
      includeArchived: true,
    },
    deps,
  );
  if ("refusal" in outcome) {
    const { refusal } = outcome;
    error(await refusalWithHints(refusalMessage(refusal), refusal, environment.companionPath));
    process.exitCode = 1;
    return;
  }
  const sessionEnv = deps.sessionEnv ?? process.env;
  if (changes.length === 1) {
    await (deps.attribute ?? attributeCurrentSession)({ change: changes[0]! }, sessionEnv);
  }
  const isolation = claudeSessionIsolation(
    sessionEnv,
    environment.workingRepo?.path ?? process.cwd(),
  );
  for (const diagnostic of isolation.diagnostics) warn(diagnostic);
  const session = { isolated: isolation.isolated };
  const results: LinkResult[] = [];
  for (const result of "results" in outcome ? outcome.results : []) {
    for (const diagnostic of result.diagnostics) warn(diagnostic);
    const warnings = await applyWarnings(environment.companionPath, result.change);
    for (const warning of warnings) warn(warning.message);
    for (const entry of result.settlement.unscoped) {
      warn(unscopedDeliveryWarning(result.change, entry));
    }
    results.push({ ...result, warnings, session });
  }
  if (options.has("--json")) emitOut(JSON.stringify(results));
  else for (const result of results) for (const line of renderHuman(result)) emitOut(line);
}
