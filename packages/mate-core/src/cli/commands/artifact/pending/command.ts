import path from "node:path";

import { logger } from "../../../logger";
import {
  linkedDeliveryEnvironment,
  type DeliveryEnvironment,
} from "../../../../lib/delivery/environment";
import { readDeliveryState, type DeliveryState } from "../../../../lib/delivery/record";
import {
  discoverSubmitted,
  type DiscoverSubmittedOptions,
  type MergeCheck,
  type MergeClaim,
  type SubmittedChangeView,
  type SubmittedDiscovery,
  type SubmittedGroupView,
} from "../../../../lib/delivery/staging/pending";
import { loadSubmitPaths, type SubmitType } from "../../../../lib/delivery/staging/registry";
import { hasOpenspecCapability } from "../../../../lib/orchestrator/capabilities";
import { resolveForCapability } from "../../../../lib/orchestrator/framework-context";
import type { LaunchContext } from "../../../../lib/orchestrator/framework-context";
import type { CapabilityConfig } from "../../../../lib/orchestrator/types";
import { WorkingRepoRequiredError } from "../../../../lib/orchestrator/types";
import { loadWorkflow, type WorkflowVerdict } from "../../../../lib/workflow/declaration";
import { errorMessage } from "../../../../runtime/error-message";
import { inboxText } from "../../../../runtime/pending-records";
import { type BooleanFlagSet, parseFlags } from "../../../parse-flags";
import { ensureUnambiguousCompanion } from "../../shared/companion-selection";
import { defaultGitOps, type GitOps, type WorkingTreeChange } from "../finish/git";
import {
  discoverArchives,
  pendingArchives,
  unattributedSpecs,
  type ArchiveEntry,
  type UnattributedSpec,
} from "./discovery";

export interface PendingCommandDeps {
  ensureUnambiguousCompanion?: (cwd: string) => Promise<boolean>;
  resolveContext?: (cwd: string) => Promise<LaunchContext>;
  loadCapabilities?: (context: LaunchContext) => Promise<CapabilityConfig[]>;
  git?: (companionPath: string, workingRepoPath?: string) => GitOps;
  discover?: (
    companionPath: string,
    uncommittedPaths: string[],
    changeKinds?: Readonly<Record<string, WorkingTreeChange>>,
  ) => Promise<ArchiveEntry[]>;
  /** Submitted changes on the pending branch; fetched first in Git mode `auto`. */
  discoverSubmitted?: (
    companionPath: string,
    options: DiscoverSubmittedOptions,
  ) => Promise<SubmittedDiscovery>;
  /** True when the companion's Git mode is `auto`. */
  loadGitAutoMode?: (context: LaunchContext) => Promise<boolean>;
  /** The checkouts linked on this machine that the merge check inspects. */
  deliveryEnvironment?: (
    context: LaunchContext,
    capabilities: CapabilityConfig[],
  ) => Promise<DeliveryEnvironment>;
  /** The companion's workflow; read from the companion by default. */
  loadWorkflow?: (companionPath: string) => Promise<WorkflowVerdict>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/** Presence-only flags; every other `--flag` consumes the following token as its value. */
const BOOLEAN_FLAGS: BooleanFlagSet = new Set(["json", "no-merge-check"]);

/** After this, the merge check starts no further delivery. */
const MERGE_CHECK_BUDGET_MS = 30_000;

function defaultDeliveryEnvironment(
  context: LaunchContext,
  capabilities: CapabilityConfig[],
): Promise<DeliveryEnvironment> {
  return linkedDeliveryEnvironment(
    context,
    capabilities,
    context.repository?.path ?? process.env.MATE_REPO_PATH,
  );
}

/**
 * Whether `mate artifact publish --all` would publish this entry. Discovery does not know
 * about publication modes, so the marking is applied here rather than in the entry types.
 */
export interface AllCoverage {
  coveredByAll: boolean;
}

/**
 * The archive's Delivery Record and its settlement; held back unless `isPublishable`.
 * `error` names an unreadable record.
 */
export interface PendingDelivery {
  delivery: DeliveryState;
}

/** Machine-readable result emitted with `--json`. */
export interface PendingResult {
  /** The publication finisher; each submitted change names its own artifact `type`. */
  type: string;
  companionPath: string;
  /** Local archives of an earlier Mate, publishable from this checkout only. */
  count: number;
  pending: Array<ArchiveEntry & AllCoverage & PendingDelivery>;
  /** Submitted changes on the pending branch by Delivery Group. */
  submitted: SubmittedDiscovery;
  /** Uncommitted canonical specs no pending change accounts for, each with its attribution. */
  unattributedSpecs: Array<UnattributedSpec & AllCoverage>;
}

/**
 * `--all` publishes every pending change and then every remaining drifted spec, so both
 * reported sets are covered in full — an unattributed spec included, whatever its
 * attribution, because a spec publication needs no archive to carry it.
 */
function markCoveredByAll<T>(entries: T[]): Array<T & AllCoverage> {
  return entries.map((entry) => ({ ...entry, coveredByAll: true }));
}

async function defaultLoadGitAutoMode(context: LaunchContext): Promise<boolean> {
  return (await context.configStore.load()).git === "auto";
}

async function defaultLoadCapabilities(context: LaunchContext): Promise<CapabilityConfig[]> {
  const config = await context.configStore.load();
  return config.capabilities ?? [];
}

/** Attribution is printed as candidate archives, never as a claim about which one is responsible. */
function renderUnattributed(specs: Array<UnattributedSpec & AllCoverage>): string[] {
  if (specs.length === 0) return [];
  return [
    "",
    `${specs.length} uncommitted spec${specs.length === 1 ? "" : "s"} not accounted for by a pending change:`,
    ...specs.flatMap((spec) => [
      `  ${spec.path}  [${spec.kind}]${spec.coveredByAll ? "  [--all]" : ""}`,
      ...(spec.touchedByArchives.length === 0
        ? ["       no archive names this spec"]
        : spec.touchedByArchives.map(
            (archive) => `       publishes via ${archive.anchor}  (archive ${archive.state})`,
          )),
    ]),
  ];
}

async function withDelivery<T extends ArchiveEntry>(
  companionPath: string,
  entries: T[],
): Promise<Array<T & PendingDelivery>> {
  return Promise.all(
    entries.map(async (entry) => {
      const delivery = await readDeliveryState(path.join(companionPath, entry.path));
      return { ...entry, delivery };
    }),
  );
}

/** A damaged record is shown with its error, so it is fixed rather than re-linked over. */
function renderDeliveryStatus(delivery: DeliveryState): string {
  return delivery.error === undefined
    ? delivery.status
    : `unreadable (${inboxText(delivery.error)})`;
}

/** `yours`, else the submitter's name when Git knows it. */
function renderOrigin(change: SubmittedChangeView): string {
  if (change.origin === "yours") return "yours";
  return change.author ? inboxText(change.author) : "others";
}

/** Whose claim a merge result is: the record is a teammate's push, so it is named, not trusted. */
function renderClaim(claim: MergeClaim): string {
  const who = claim.recordedBy ? inboxText(claim.recordedBy) : "someone else";
  return claim.source === "git"
    ? `found by Git on ${who}'s machine`
    : `answered by ${who}, not checked by Git`;
}

/** Deliveries the merge check left unchecked and why it failed; empty when neither. */
function renderMergeCheck(check: MergeCheck | undefined): string[] {
  if (!check || (check.unchecked.length === 0 && !check.warning)) return [];
  return [
    ...(check.unchecked.length > 0
      ? [
          "Not checked for a merge on this machine, stored state shown:",
          ...check.unchecked.map(
            (entry) =>
              `  ${inboxText(entry.change)}: ${inboxText(entry.branch)} in ${inboxText(entry.repository)}`,
          ),
        ]
      : []),
    ...(check.warning ? [`Merge check: ${inboxText(check.warning)}`] : []),
    "",
  ];
}

function renderSubmitted(submitted: SubmittedDiscovery): string[] {
  return [...renderGroups(submitted), ...renderMergeCheck(submitted.mergeCheck)];
}

function renderGroups(submitted: SubmittedDiscovery): string[] {
  const fetched = submitted.fetchedAt ? `fetched ${submitted.fetchedAt}` : "never fetched";
  const freshness = submitted.stale
    ? `last known state, ${fetched}${submitted.error ? `: ${submitted.error}` : ""}`
    : fetched;
  if (submitted.groups.length === 0) {
    return submitted.error ? [`No submitted changes known (${freshness}).`, ""] : [];
  }
  const count = submitted.groups.reduce((sum, group) => sum + group.changes.length, 0);
  return [
    `${count} submitted change${count === 1 ? "" : "s"} on ${submitted.pendingBranch} by Delivery Group (${freshness}):`,
    ...submitted.groups.flatMap((group) => [
      `  ${inboxText(group.group)}${group.publishable ? `  publishable${group.needsRefresh ? " with --refresh" : ""}` : ""}${group.blocked ? "  blocked" : ""}`,
      ...(group.heldBy.length > 0
        ? [`       held by unpublished ${group.heldBy.map(inboxText).join(", ")}`]
        : []),
      ...group.changes.flatMap((change) => [
        `       ${inboxText(change.name)}  delivery: ${renderDeliveryStatus(change.delivery)}  (${renderOrigin(change)})`,
        ...change.touches.map(
          (part) =>
            `         touches ${inboxText(part.capability)} › ${inboxText(part.requirement)}`,
        ),
        ...(change.found ?? []).map(
          (found) =>
            `         merged in ${inboxText(found.repository)}: found by Git on this machine, not recorded yet`,
        ),
        ...change.merges
          .filter((claim) => !claim.yours)
          .map(
            (claim) =>
              `         ${claim.state} in ${inboxText(claim.repository)}: ${renderClaim(claim)}`,
          ),
        ...(change.blocked
          ? [
              `         blocked: ${inboxText(change.blocked.reason)} (since ${inboxText(change.blocked.since)})`,
            ]
          : []),
      ]),
    ]),
    "",
  ];
}

function renderHuman(result: PendingResult): string[] {
  const pending =
    result.count === 0
      ? ["No archived changes have uncommitted content."]
      : [
          `${result.count} archived change${result.count === 1 ? "" : "s"} from an earlier mate pending publication, from this checkout only:`,
          ...result.pending.flatMap((entry, index) => [
            `  ${index + 1}. ${entry.name}  ${entry.path}${entry.coveredByAll ? "  [--all]" : ""}  delivery: ${renderDeliveryStatus(entry.delivery)}`,
            ...entry.uncommittedPaths.map((uncommitted) => `       ${uncommitted}`),
            ...entry.uncommittedSpecs.map((spec) => `       ${spec}`),
          ]),
        ];
  return [
    ...renderSubmitted(result.submitted),
    ...pending,
    ...renderUnattributed(result.unattributedSpecs),
  ];
}

function groupsByName(groups: readonly SubmittedGroupView[]): SubmittedGroupView[] {
  const merged = new Map<string, SubmittedGroupView>();
  for (const group of groups) {
    const known = merged.get(group.group);
    if (!known) {
      merged.set(group.group, group);
      continue;
    }
    const needsRefresh = known.needsRefresh ?? group.needsRefresh;
    merged.set(group.group, {
      group: group.group,
      changes: [...known.changes, ...group.changes],
      blocked: known.blocked || group.blocked,
      publishable: known.publishable && group.publishable,
      heldBy: [...new Set([...known.heldBy, ...group.heldBy])],
      ...(needsRefresh ? { needsRefresh } : {}),
    });
  }
  return [...merged.values()];
}

function mergedDiscovery(found: readonly SubmittedDiscovery[]): SubmittedDiscovery {
  const [first, ...rest] = found;
  if (!first || rest.length === 0) return first!;
  const errors = found.flatMap((entry) => (entry.error ? [entry.error] : []));
  const checks = found.flatMap((entry) => (entry.mergeCheck ? [entry.mergeCheck] : []));
  const warnings = checks.flatMap((check) => (check.warning ? [check.warning] : []));
  return {
    ...first,
    stale: found.some((entry) => entry.stale),
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
    groups: groupsByName(found.flatMap((entry) => entry.groups)),
    ...(checks.length > 0
      ? {
          mergeCheck: {
            ran: checks.every((check) => check.ran),
            unchecked: checks.flatMap((check) => check.unchecked),
            ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
          },
        }
      : {}),
  };
}

/**
 * @command mate artifact pending
 * @description Lists what awaits publication. `submitted` holds the submitted changes on the
 * companion's pending branch, the inbox `mate/inbox`, by Delivery Group, each with its artifact
 * `type`, delivery,
 * `blocked` entry, origin (`yours` when committed with your Git email or submitted from this
 * checkout, else `others`), `author` (the submitter's name, from the pending branch's history),
 * `touches` (the capability and requirement it rewrites or removes) and `path`, its folder on
 * the pending branch: `git show <submitted.ref>:<path>/<file>` reads a file of it. Each group
 * carries `publishable`, `blocked` and `heldBy` (unpublished dependencies whose group cannot
 * publish). In Git mode `auto` the default and pending branches are fetched first; otherwise, or
 * when the fetch fails, the last fetched state is reported as `stale`. Then each unsettled branch
 * delivery in a repository linked on this machine is checked for a merge by local Git, starting
 * none after 30 s: a proven merge counts in `delivery.status` and `publishable`, is named in the
 * change's `found` and sets its group's `needsRefresh`, since nothing records it and
 * `delivery.record` stays as stored; `submitted.mergeCheck` names the deliveries left `unchecked`,
 * whose stored state stands. In Git mode `auto` the check first fetches the default and delivery
 * branches into the linked checkout, and a recorded pull request's head when the branch and its
 * recorded head are missing there. Separately, `pending` lists archives an earlier Mate left uncommitted, publishable
 * from this checkout only: archived OpenSpec changes whose own files — the archive directory or
 * the active directory archiving deleted — are still uncommitted in the companion working
 * tree, each with the uncommitted canonical specs it applied to, so the publication
 * workflow can offer exact selectable entries instead of parsing OpenSpec prose.
 * Uncommitted specs no pending change accounts for are reported separately, each with the
 * archives whose delta specs name it. Every reported entry carries `coveredByAll`, marking
 * what `mate artifact publish --all` would publish. Read-only apart
 * from those fetches: nothing is validated, produced, committed, or pushed.
 * @flags
 * - `--json` — emit a machine-readable {@link PendingResult} instead of human-readable text.
 * - `--no-merge-check` — skip the merge check and report only stored merge results.
 * @remarks A companion without a workflow prints nothing (`{"ok":true,"workflow":null}` with
 * `--json`). Without the openspec capability only submitted changes of the declared type are
 * listed. Exits non-zero only when the companion, launch context, or Git guard rejects.
 */
export async function runArtifactPendingCommand(
  argv: string[],
  deps: PendingCommandDeps = {},
): Promise<void> {
  const emitOut = deps.stdout ?? ((line: string) => logger.info(line));
  const emitErr = deps.stderr ?? ((line: string) => logger.note(line));
  const flags = parseFlags(argv, BOOLEAN_FLAGS);
  const json = flags.json === true;
  const mergeCheck = flags["no-merge-check"] !== true;

  const ensureCompanion = deps.ensureUnambiguousCompanion ?? ensureUnambiguousCompanion;
  if (!(await ensureCompanion(process.cwd()))) {
    process.exitCode = 1;
    return;
  }

  const resolveContext = deps.resolveContext ?? ((cwd: string) => resolveForCapability(cwd));
  let context: LaunchContext;
  try {
    context = await resolveContext(process.cwd());
  } catch (err) {
    if (err instanceof WorkingRepoRequiredError) {
      emitErr(err.message);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const loadCapabilities = deps.loadCapabilities ?? defaultLoadCapabilities;
  const capabilities = await loadCapabilities(context);
  // An invalid declaration is reported with the submitted discovery below.
  const verdict = await (deps.loadWorkflow ?? loadWorkflow)(context.companionPath).catch(
    () => null,
  );
  if (verdict?.ok && verdict.workflow === null) {
    if (json) emitOut(JSON.stringify({ ok: true, workflow: null }));
    return;
  }
  // Archives and canonical specs are OpenSpec's; a declared type lists only submitted changes.
  const openspec = hasOpenspecCapability(capabilities);

  let git: GitOps;
  try {
    git = (deps.git ?? defaultGitOps)(
      context.companionPath,
      context.repository?.path ?? process.env.MATE_REPO_PATH,
    );
  } catch (err) {
    emitErr(`mate: pending Git guard rejected the target: ${String(err)}`);
    process.exitCode = 1;
    return;
  }

  const discover = deps.discover ?? discoverArchives;
  const changed = await git.changedPaths();
  const changeKinds = (await git.changedPathKinds?.()) ?? {};
  const archives = openspec ? await discover(context.companionPath, changed, changeKinds) : [];
  const pending = pendingArchives(archives);
  const gitAutoMode = await (deps.loadGitAutoMode ?? defaultLoadGitAutoMode)(context).catch(
    () => false,
  );
  // The local listing stands on its own; a failed discovery is reported, not fatal.
  // A declared type's submitted changes are listed in place of the built-in type's; an invalid
  // declaration is reported with the discovery.
  let built: ReturnType<typeof defaultDeliveryEnvironment> | undefined;
  const environment = () =>
    (built ??= (deps.deliveryEnvironment ?? defaultDeliveryEnvironment)(context, capabilities));
  const discoverOf = async (type: SubmitType, fetch: boolean) =>
    (deps.discoverSubmitted ?? discoverSubmitted)(context.companionPath, {
      fetch,
      ...(type ? { type } : {}),
      ...(mergeCheck ? { checkMerges: { environment, budgetMs: MERGE_CHECK_BUDGET_MS } } : {}),
    });
  const submitted = await loadSubmitPaths(context.companionPath)
    .then(async ({ types }) => {
      const found: SubmittedDiscovery[] = [];
      for (const [index, type] of (types.length > 0 ? types : [undefined]).entries()) {
        found.push(await discoverOf(type, gitAutoMode && index === 0));
      }
      return mergedDiscovery(found);
    })
    .catch((error: unknown): SubmittedDiscovery => ({
      pendingBranch: null,
      fetchedAt: null,
      stale: true,
      error: errorMessage(error),
      groups: [],
    }));
  const result: PendingResult = {
    type: "openspec",
    companionPath: context.companionPath,
    count: pending.length,
    pending: await withDelivery(context.companionPath, markCoveredByAll(pending)),
    submitted,
    unattributedSpecs: openspec
      ? markCoveredByAll(
          await unattributedSpecs(context.companionPath, changed, archives, changeKinds),
        )
      : [],
  };

  if (json) emitOut(JSON.stringify(result));
  else for (const line of renderHuman(result)) emitOut(line);
}
