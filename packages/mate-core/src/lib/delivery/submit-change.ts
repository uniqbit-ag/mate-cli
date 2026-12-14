import { runOpenSpec, type RunOpenSpec } from "../openspec-cli";
import type { SecretFinding } from "../../runtime/secret-scan";
import { agentRuntime, formatInvocation } from "../../runtime/skill-prefix";
import { typesOf, withType, type DeliveryEnvironment } from "./environment";
import {
  openTasks,
  planningWarning,
  submitWarnings,
  type CountedWarning,
  type StageWarning,
  type SubmitWarning,
} from "./overlap";
import {
  settleDelivery,
  type DeliveryRecord,
  type DeliverySettlement,
  type SubmissionState,
  type UnscopedDelivery,
} from "./record";
import {
  typeOfChange,
  recordDelivery,
  type DeliveryEdit,
  type DeliveryRefusal,
  type DeliveryRequest,
  type RecordDeliveryDeps,
} from "./record-delivery";
import type { BranchOutcome } from "./refresh";
import { repositoryAccessFor } from "./repository-access";
import { sourceDir, type ArtifactType } from "./staging/artifact-type";
import { openspecArtifactType } from "./staging/openspec-type";
import { preflightGroup } from "./staging/preflight";
import { loadSubmitPaths, type SubmitType } from "./staging/registry";
import { BUILTIN_ARTIFACT_TYPE } from "../workflow/declaration";
import {
  dropSubmitted,
  editedSubmittedMembers,
  groupOfChange,
  localMembers,
  submissionState,
  submitGroups,
  waitingMembers,
  type DropResult,
  type GroupSubmission,
  type PendingFailure,
  type SubmitDeps,
} from "./staging/submit";
import { openWork } from "../workflow/work";
import type { WorkflowPaths } from "../workflow/declaration";
import { pathPosition } from "../workflow/position";

/**
 * - `submitted`: the group's folders are on the pending branch (`pushed` tells whether this run
 *   pushed them; false when they were there unchanged)
 * - `waiting`: nothing was pushed and no state changed: the group waits for its `waitingFor`
 *   members, which are not ready (empty for the deprecated `archive` alias, which never pushes)
 * - `needs-branch`: no delivery recorded; nothing changed
 * - `failed`: the check or the push failed; no state changed
 */
export type SubmitStatus = "submitted" | "waiting" | "needs-branch" | "failed";

export type SubmitFailure = "check-failed" | PendingFailure;

export interface SubmitResult {
  change: string;
  status: SubmitStatus;
  /** The change's Delivery Group, once its delivery is recorded. */
  group: string | null;
  /** Local members of the group that keep it from being submitted. */
  waitingFor: string[];
  /** Whether this run pushed the group's folders; for an edited `submitted` member, its own. */
  pushed: boolean;
  /** The submit commit this run pushed. */
  commit: string | null;
  /** The branch submitted changes wait on, once known. */
  pendingBranch: string | null;
  /** The change's local state after the run. */
  state: SubmissionState;
  reason?: SubmitFailure;
  defaultBranch: string | null;
  diagnostics: string[];
  record: DeliveryRecord;
  settlement: DeliverySettlement;
  outcomes: BranchOutcome[];
  warnings: SubmitWarning[];
  /** `needs-branch` only: the branch to suggest, when it exists. */
  suggestedBranch?: string | null;
  /** `secret`: where and which rule, never the value. */
  secretFindings?: SecretFinding[];
  message: string;
}

export interface SubmitRequest {
  changes: string[];
  /** The repository `delivery` is recorded for; defaults to the Working Repository. */
  repository?: string;
  /** Recorded before the refresh, as `artifact link` would. */
  delivery?: DeliveryEdit["delivery"];
  /** Submit with an unlinked record instead of answering `needs-branch`. */
  skipBranch?: boolean;
  /** Fetch before the local merge check even when the companion's Git mode is not `auto`. */
  fetch?: boolean;
  /** Record the delivery and run the check, but push nothing: the deprecated `archive` alias. */
  holdPush?: boolean;
}

export type SubmitOutcome = { refusal: DeliveryRefusal } | { results: SubmitResult[] };

export interface SubmitChangeDeps extends RecordDeliveryDeps, Omit<SubmitDeps, "now"> {
  runOpenSpec?: RunOpenSpec;
  /** Counts a change's unchecked tasks; {@link openTasks} by default. */
  openTasks?: typeof openTasks;
  /**
   * Called per change once before its check runs, so warnings are visible even when the check or
   * the push fails or hangs, and once per group whose pre-flight was skipped, read only the last
   * fetched refs, or found a change publication will block. Never called for `needs-branch` or a
   * refusal.
   */
  onWarnings?: (change: string, warnings: SubmitWarning[], unscoped: UnscopedDelivery[]) => void;
  /** Pushes the groups; {@link submitGroups} by default. */
  submitGroups?: typeof submitGroups;
  /** Archives a group as publication would; {@link preflightGroup} by default. */
  preflightGroup?: typeof preflightGroup;
}

/** A change past recording and its check, before the group push. */
type Prepared = Omit<
  SubmitResult,
  "status" | "group" | "waitingFor" | "pushed" | "commit" | "pendingBranch" | "state" | "message"
> & {
  group: string;
  failure?: string;
  /** The failure is the group's pre-flight refusal of a change other than this one. */
  groupRefused?: boolean;
};

/**
 * What submitting leaves unfinished for `change`, as warnings: `stage-open` for
 * the first required skill stage before `submit` whose plan is open, and `step-counted` naming
 * every other step before `mate-submit-change` that is neither recorded nor covered, which
 * submitting counts. Optional and review stages are passed over. Never blocks: a recorded step
 * shows it was reported, not that its work is done.
 */
async function stageWarnings(
  companionPath: string,
  paths: WorkflowPaths,
  change: string,
): Promise<Array<StageWarning | CountedWarning>> {
  const work = await openWork(companionPath, paths).find(change);
  // Recording the delivery found the change, so it exists.
  if ("problem" in work) return [];
  const { progress } = await work.input();
  const { unfinished, counted } = pathPosition(work.workflow, { ...progress, state: "submitted" });
  const warnings: Array<StageWarning | CountedWarning> = [];
  const runtime = agentRuntime(process.env);
  if (unfinished[0]) {
    const { stage: first, open } = unfinished[0];
    warnings.push({
      kind: "stage-open",
      change,
      stage: first.id,
      message: `submitting ${change} leaves ${first.id} unfinished (${open}); to finish it, run ${formatInvocation(runtime, first.entry, change)} and submit again.`,
    });
  }
  // A stage the plan holds open is named by `stage-open`, not counted.
  const steps = Object.fromEntries(
    Object.entries(counted).filter(([id]) => !unfinished.some((entry) => entry.stage.id === id)),
  );
  const named = Object.values(steps).flatMap((skills) =>
    skills.map((skill) => formatInvocation(runtime, skill)),
  );
  if (named.length > 0) {
    warnings.push({
      kind: "step-counted",
      change,
      steps,
      message: `submitting ${change} counts ${named.join(", ")} as done, never reported; if one did not run, run it for ${change} and submit again.`,
    });
  }
  return warnings;
}

/** The delivery `change` records, as `artifact link` would. */
function deliveryRequest(request: SubmitRequest, change: string): DeliveryRequest {
  return {
    changes: [change],
    ...(request.repository ? { repository: request.repository } : {}),
    ...(request.delivery ? { edit: { delivery: request.delivery } } : {}),
    requireDelivery: !request.skipBranch,
  };
}

async function prepare(
  environment: DeliveryEnvironment,
  request: SubmitRequest,
  change: string,
  type: ArtifactType,
  paths: WorkflowPaths,
  deps: SubmitChangeDeps,
  check = true,
): Promise<{ refusal: DeliveryRefusal } | { result: SubmitResult } | { prepared: Prepared }> {
  const outcome = await recordDelivery(
    environment,
    {
      ...deliveryRequest(request, change),
      refresh: true,
      ...(request.fetch ? { fetch: true } : {}),
      // The settlement covers every repository, so each delivery's merge state is refreshed.
      refreshAll: true,
    },
    deps,
  );
  if ("refusal" in outcome) return outcome;

  const runner = deps.runOpenSpec ?? runOpenSpec;
  const cwd = environment.companionPath;
  const [overlap, status] = await Promise.all([
    submitWarnings(cwd, change),
    runner(["status", "--change", change, "--json"], { cwd }),
  ]);
  const planning = status.code === 0 ? planningWarning(change, status.stdout) : null;
  const warnings: SubmitWarning[] = [...overlap, ...(planning ? [planning] : [])];

  if ("needsBranch" in outcome) {
    const { record, suggestedBranch, defaultBranch, diagnostics } = outcome.needsBranch;
    return {
      result: {
        change,
        status: "needs-branch",
        group: null,
        waitingFor: [],
        pushed: false,
        commit: null,
        pendingBranch: null,
        state: await submissionState(sourceDir(cwd, type, change)),
        defaultBranch,
        diagnostics,
        record,
        settlement: settleDelivery(record),
        outcomes: [],
        warnings,
        suggestedBranch,
        message: `No delivery branch is recorded for ${change}. Re-run with --branch <branch>, --not-applicable <reason>, or --skip-branch.`,
      },
    };
  }

  const [{ record, settlement, outcomes, defaultBranch, diagnostics }] = outcome.results;
  const named = await groupOfChange(cwd, change, type);
  if (named.warning) warnings.push({ kind: "group", change, message: named.warning });
  warnings.push(...(await stageWarnings(cwd, paths, change)));
  deps.onWarnings?.(change, warnings, settlement.unscoped);

  const fields = { defaultBranch, diagnostics, record, settlement, outcomes, warnings };
  const failure = check ? await type.check(cwd, change) : null;
  if (failure) return { prepared: { ...fields, change, group: named.group, failure } };
  return { prepared: { ...fields, change, group: named.group } };
}

function groupMessage(
  change: string,
  submission: GroupSubmission,
  refused: ReadonlyMap<string, string>,
  deliveryNone?: boolean,
): string {
  const { group, push } = submission;
  if (submission.status === "waiting") {
    const waiting = submission.waitingFor.map((name) =>
      refused.has(name) ? `${name} (its delivery was refused: ${refused.get(name)})` : name,
    );
    return waiting.length > 0
      ? `${change} is not submitted: group ${group} lands together and waits for: ${waiting.join(", ")}. Finish, fix or drop them, then submit again; nothing was pushed.`
      : `Checked ${change}; nothing was pushed.`;
  }
  const place = push?.pendingBranch ?? "the pending branch";
  if (submission.status === "pushed") {
    const when = deliveryNone
      ? "its type touches no Working Repository, so publication waits for no merge"
      : "it publishes once its delivery is merged";
    return `Submitted ${change}: pushed group ${group} to ${place}; ${when}.`;
  }
  if (submission.status === "unchanged") {
    return `${change} is already submitted unchanged in group ${group} on ${place}.`;
  }
  if (push?.reason === "no-remote") {
    return `mate: ${change} cannot be submitted: the companion has no upstream, and submitted changes wait on its remote until they are published. Give the companion a remote, then submit again; nothing changed.`;
  }
  return `mate: submitting group ${group} failed: ${push?.detail ?? push?.reason ?? "unknown"}. Nothing changed; run submit again.`;
}

/**
 * The other active changes of `groups` in this checkout that are ready to be submitted with
 * them: every task checked. One with open tasks is left out, so its group waits for it.
 */
async function readySiblings(
  companionPath: string,
  type: ArtifactType,
  groups: ReadonlySet<string>,
  named: readonly string[],
  count: typeof openTasks,
): Promise<string[]> {
  const ready: string[] = [];
  for (const member of await localMembers(companionPath, type)) {
    if (!groups.has(member.group) || member.state !== "active" || named.includes(member.name)) {
      continue;
    }
    if ((await count(sourceDir(companionPath, type, member.name))) === 0) ready.push(member.name);
  }
  return ready;
}

/**
 * Runs {@link preflightGroup} once per group of `prepared` that is not `held` and has no member
 * left to wait for, with the names `submitGroups` gets: `edited` members are left out. A refused
 * member fails as its check would and is returned; a refused change outside `prepared` fails
 * every member of its group. A skipped or blocking pre-flight warns on each member and through
 * `onWarnings`.
 */
async function preflight(
  companionPath: string,
  type: ArtifactType,
  prepared: readonly Prepared[],
  held: ReadonlyMap<string, unknown>,
  edited: ReadonlySet<string>,
  deps: SubmitChangeDeps,
): Promise<Prepared[]> {
  const run = deps.preflightGroup ?? preflightGroup;
  const locals = await localMembers(companionPath, type);
  const refused: Prepared[] = [];
  const pushing = new Map<string, string[]>();
  for (const group of new Set(prepared.map((entry) => entry.group))) {
    const named = prepared.filter((entry) => entry.group === group).map((entry) => entry.change);
    if (held.has(group) || waitingMembers(locals, group, named).length > 0) continue;
    pushing.set(
      group,
      named.filter((name) => !edited.has(name)),
    );
  }
  for (const [group, names] of pushing) {
    const entries = prepared.filter((entry) => entry.group === group);
    // Fetched: the push builds on the remote's current inbox and default tip.
    const outcome = await run(companionPath, group, names, {
      ...deps,
      artifactType: type,
      fetch: true,
      pushing,
    });
    if (outcome.status === "failed") {
      const target = entries.find((entry) => entry.change === outcome.change);
      for (const entry of target ? [target] : entries) {
        entry.failure = outcome.message;
        if (!target) entry.groupRefused = true;
        refused.push(entry);
      }
      continue;
    }
    if (outcome.status === "passed" && !outcome.message) continue;
    const warning: SubmitWarning = {
      kind: outcome.status === "blocked" ? "preflight-blocked" : "preflight-skipped",
      change: outcome.status === "blocked" ? outcome.change : entries[0]!.change,
      message: outcome.message!,
    };
    for (const entry of entries) entry.warnings.push(warning);
    deps.onWarnings?.(entries[0]!.change, [warning], []);
  }
  return refused;
}

/**
 * The Submit change stage for `request.changes` and their Worksets: each named change's delivery
 * is recorded and refreshed, with warnings about overlapping requirements, unsubmitted
 * dependencies, incomplete planning, an unfinished required stage of the Delivery Path and its
 * Delivery Group, and the type's `check` runs. The
 * other active changes of its Delivery Group join when every task of theirs is checked and they
 * pass the same steps, as do its `submitted` members edited since this checkout submitted or took
 * them. A group whose members all pass is then archived as publication would, in a temporary
 * worktree; a member that archive refuses fails its check. A group is then pushed whole, in one
 * commit that sets its changes `submitted`, or not at all: while a member has open tasks, fails
 * its check, cannot be refreshed or has a merged branch with uncommitted work, the group waits
 * and no state changes. Never archives in this checkout and never writes canonical specs; merge
 * state is reported, never a refusal.
 */
export async function submitChanges(
  environment: DeliveryEnvironment,
  request: SubmitRequest,
  given: SubmitChangeDeps = {},
): Promise<SubmitOutcome> {
  const mixed = await mixedGroup(environment, request.changes);
  if (mixed) return { refusal: { reason: "mixed-types", ...mixed } };
  if (given.artifactType) return submitOfType(environment, request, given);
  const runs = new Map<SubmitType, string[]>();
  for (const change of request.changes) {
    const type = await typeOfChange(environment, change);
    runs.set(type, [...(runs.get(type) ?? []), change]);
  }
  if (runs.size <= 1) {
    const [type] = runs.keys();
    return submitOfType(withType(environment, type), request, given);
  }
  for (const [type, changes] of runs) {
    for (const change of changes) {
      const checked = await checkDelivery(withType(environment, type), request, change, given);
      if ("refusal" in checked) return checked;
    }
  }
  const results: SubmitResult[] = [];
  for (const [type, changes] of runs) {
    const outcome = await submitOfType(withType(environment, type), { ...request, changes }, given);
    if ("refusal" in outcome) return outcome;
    results.push(...outcome.results);
  }
  return { results };
}

/** The Delivery Group of one of `changes` whose local changes have several types; null for none. */
async function mixedGroup(
  environment: DeliveryEnvironment,
  changes: readonly string[],
): Promise<{ group: string; types: string[] } | null> {
  const types = typesOf(environment);
  if (types.length < 2) return null;
  const typesByGroup = new Map<string, Set<string>>();
  const groupOf = new Map<string, string>();
  for (const type of types) {
    const name = type?.name ?? BUILTIN_ARTIFACT_TYPE;
    for (const member of await localMembers(environment.companionPath, type)) {
      typesByGroup.set(member.group, (typesByGroup.get(member.group) ?? new Set()).add(name));
      groupOf.set(member.name, member.group);
    }
  }
  for (const change of changes) {
    const group = groupOf.get(change);
    const found = group === undefined ? undefined : typesByGroup.get(group);
    if (group !== undefined && found && found.size > 1) return { group, types: [...found] };
  }
  return null;
}

function checkDelivery(
  environment: DeliveryEnvironment,
  request: SubmitRequest,
  change: string,
  deps: SubmitChangeDeps,
) {
  return recordDelivery(
    environment,
    {
      ...deliveryRequest(request, change),
      dryRun: true,
      refresh: true,
      refreshAll: true,
      ...(request.fetch ? { fetch: true } : {}),
      refuseUncommitted: true,
    },
    deps,
  );
}

async function submitOfType(
  environment: DeliveryEnvironment,
  request: SubmitRequest,
  given: SubmitChangeDeps,
): Promise<SubmitOutcome> {
  // One access for the run, so the check below and the recording fetch each branch once.
  const deps: SubmitChangeDeps = {
    ...given,
    repositoryAccess: given.repositoryAccess ?? repositoryAccessFor(environment, given),
  };
  const type =
    deps.artifactType ?? environment.artifactType ?? openspecArtifactType(deps.runOpenSpec);
  const cwd = environment.companionPath;
  const paths = environment.paths ?? (await loadSubmitPaths(cwd)).paths;
  // The command returns before this for a companion without a workflow.
  if (paths === null) throw new Error(`${cwd} has no workflow to submit through`);
  const dryRun = (own: SubmitRequest, change: string) =>
    checkDelivery(environment, own, change, deps);
  // Every change is refused or accepted before any record is written, so a refused later one
  // leaves no earlier record changed.
  for (const change of request.changes) {
    const checked = await dryRun(request, change);
    if ("refusal" in checked) return checked;
  }
  const steps: ({ result: SubmitResult } | { prepared: Prepared })[] = [];
  for (const change of request.changes) {
    const step = await prepare(environment, request, change, type, paths, deps);
    if ("refusal" in step) return step;
    steps.push(step);
  }
  const named = steps.flatMap((step) => ("prepared" in step ? [step.prepared] : []));
  const groups = new Set(named.map((entry) => entry.group));
  const siblings = await readySiblings(
    cwd,
    type,
    groups,
    request.changes,
    deps.openTasks ?? openTasks,
  );
  /** Why each unnamed change could not be prepared, for the message of the group waiting for it. */
  const refused = new Map<string, string>();
  const prepareUnnamed = async (
    change: string,
    extra: Pick<SubmitRequest, "skipBranch"> = {},
    check = true,
  ): Promise<void> => {
    const own: SubmitRequest = {
      changes: [change],
      ...extra,
      ...(request.fetch ? { fetch: true } : {}),
    };
    const checked = await dryRun(own, change);
    const step =
      "refusal" in checked
        ? checked
        : await prepare(environment, own, change, type, paths, deps, check);
    if ("refusal" in step) refused.set(change, step.refusal.reason);
    else if ("prepared" in step) steps.push(step);
  };
  // One that cannot be prepared stays active, so its group waits for it.
  for (const change of siblings) {
    await prepareUnnamed(change);
  }
  // The archive alias pushes nothing, and its `--json` stays one object for one change.
  const edited = request.holdPush
    ? []
    : await editedSubmittedMembers(cwd, groups, request.changes, { ...deps, artifactType: type });
  const editedNames = new Set(edited.map((member) => member.name));
  // Accepted once already, so a change nobody named never answers `needs-branch`. One whose
  // content is as last submitted skips its check: that content passed one, and the push may keep
  // a teammate's copy instead.
  for (const member of edited) {
    await prepareUnnamed(member.name, { skipBranch: true }, !member.recordOnly);
  }
  const prepared = steps.flatMap((step) => ("prepared" in step ? [step.prepared] : []));

  // A group with a failed check is not pushed at all: it waits for the failing changes.
  const failing = new Map<string, string[]>();
  const hold = (group: string, change: string): void => {
    failing.set(group, [...(failing.get(group) ?? []), change]);
  };
  for (const entry of prepared.filter((each) => each.failure)) hold(entry.group, entry.change);
  // `submitGroups` would push one unprepared: a `submitted` member never makes a group wait there.
  for (const member of edited) {
    if (!prepared.some((entry) => entry.change === member.name)) hold(member.group, member.name);
  }
  // The archive alias pushes nothing, so publication's view of a push does not apply.
  const archiveRefused = request.holdPush
    ? []
    : await preflight(cwd, type, prepared, failing, editedNames, deps);
  for (const entry of archiveRefused) hold(entry.group, entry.change);
  // Left unnamed: `submitGroups` pushes them anyway, and a name would accept a pending block.
  const ready = prepared.filter(
    (entry) => !failing.has(entry.group) && !editedNames.has(entry.change),
  );
  const held: GroupSubmission[] = [...failing].map(([group, waitingFor]) => ({
    group,
    status: "waiting",
    waitingFor,
  }));
  const submissions: GroupSubmission[] = request.holdPush
    ? [...new Set(prepared.map((entry) => entry.group))].map((group) => ({
        group,
        status: "waiting",
        waitingFor: failing.get(group) ?? [],
      }))
    : [
        ...held,
        ...(ready.length > 0
          ? await (deps.submitGroups ?? submitGroups)(
              cwd,
              ready.map((entry) => entry.change),
              { ...deps, artifactType: type, ...(deps.now ? { now: deps.now } : {}) },
            )
          : []),
      ];

  const results = new Map<Prepared, SubmitResult>();
  for (const entry of prepared) {
    const { failure, groupRefused, ...fields } = entry;
    const base = { ...fields, waitingFor: [], pushed: false, commit: null, pendingBranch: null };
    const current = await submissionState(sourceDir(cwd, type, entry.change));
    if (failure) {
      results.set(entry, {
        ...base,
        status: "failed",
        state: current,
        reason: "check-failed",
        message: groupRefused
          ? `mate: ${entry.change} was not submitted: publication would refuse its group ${entry.group}; nothing was pushed.\n${failure}`
          : `mate: ${entry.change} failed its check; nothing was pushed.\n${failure}`,
      });
      continue;
    }
    const submission = submissions.find((each) => each.group === entry.group);
    if (!submission) throw new Error(`no submission for group ${entry.group}`);
    const push = submission.push;
    const landed = submission.status === "pushed" || submission.status === "unchanged";
    const state: SubmissionState = landed ? "submitted" : current;
    // The push leaves out an edited member whose copy on the pending branch stands.
    const carried = !editedNames.has(entry.change) || push?.changes.includes(entry.change) === true;
    results.set(entry, {
      ...base,
      status: landed ? "submitted" : submission.status === "waiting" ? "waiting" : "failed",
      waitingFor: submission.waitingFor,
      pushed: submission.status === "pushed" && carried,
      commit: push?.commit ?? null,
      pendingBranch: push?.pendingBranch ?? null,
      state,
      record: { ...entry.record, state },
      ...(push?.reason ? { reason: push.reason } : {}),
      ...(push?.secretFindings ? { secretFindings: push.secretFindings } : {}),
      message: groupMessage(entry.change, submission, refused, type.deliveryNone),
    });
  }
  return {
    results: steps.map((step) => ("result" in step ? step.result : results.get(step.prepared)!)),
  };
}

/** Drops each of `changes`; see {@link dropSubmitted}. */
export async function dropChanges(
  companionPath: string,
  changes: readonly string[],
  deps: Omit<SubmitDeps, "now"> & { dropSubmitted?: typeof dropSubmitted } = {},
): Promise<DropResult[]> {
  const drop = deps.dropSubmitted ?? dropSubmitted;
  const results: DropResult[] = [];
  for (const change of changes) {
    results.push(await drop(companionPath, change, deps));
  }
  return results;
}
