import { ARTIFACT_TRAILER, archiveOfArtifact } from "../../../../lib/artifact-trailer";
import { changeNameOf, parseAnchor } from "../../../../lib/change-layout";
import {
  recordDelivery,
  type DeliveryEdit,
  type DeliveryRefusal,
  type RecordDeliveryDeps,
} from "../../../../lib/delivery/record-delivery";
import { isDeliveryGroup } from "../../../../lib/delivery/staging/naming";
import { withType } from "../../../../lib/delivery/environment";
import { groupOfChange } from "../../../../lib/delivery/staging/submit";
import { loadSubmitPaths, type SubmitType } from "../../../../lib/delivery/staging/registry";
import { errorMessage } from "../../../../runtime/error-message";
import { settleLinked } from "../../../../lib/delivery/staging/settle-linked";
import {
  clearPublishedInbox,
  publicationQueue,
  publishSubmitted,
  type InboxEntry,
  type PublicationQueue,
  type PublicationResult,
  type PublishDeps,
} from "../../../../lib/delivery/staging/publish";
import { stagingRemote } from "../../../../lib/delivery/staging/refs";
import { hasOpenspecCapability } from "../../../../lib/orchestrator/capabilities";
import { resolveForCapability } from "../../../../lib/orchestrator/framework-context";
import { companionGit, outputLines } from "../../../../runtime/companion-git";
import type { BranchOutcome } from "../../../../lib/delivery/refresh";
import { canonicalRepository, confirmFlag, repositoriesFlag } from "../delivery/branch-flags";
import {
  reportCapabilityDisabled,
  reportNoWorkflow,
  resolveDeliveryEnvironment,
  type DeliveryEnvironmentDeps,
} from "../delivery/environment";
import { commandOutput, renderOutcome, sharedRefusalMessage } from "../delivery/output";
import type { LaunchContext } from "../../../../lib/orchestrator/framework-context";
import type { CapabilityConfig } from "../../../../lib/orchestrator/types";
import { WorkingRepoRequiredError } from "../../../../lib/orchestrator/types";
import { readOptions } from "../../../options";
import { ensureUnambiguousCompanion } from "../../shared/companion-selection";
import { discoverArchives, pendingArchives } from "../pending/discovery";
import { type FinishResult, printFinishResult, runFinishEngine } from "./engine";
import type { ArtifactFinisher, FinishContext, FinisherFactory } from "./finisher";
import { defaultGitOps, type GitOps } from "./git";
import {
  openspecSpecsFinisher,
  publicationHold,
  publicationHoldCache,
  resolveDriftedSpecs,
} from "./openspec";
import { DEFAULT_FINISHER_TYPE, knownFinisherTypes, selectFinisher } from "./registry";
import { type PublicationSecretScan, scanPublication } from "./secret-scan";
import { cleanUpCompletedWorksets, type WorktreeCleanupDeps } from "./worktree-cleanup";

export interface PublishCommandDeps {
  ensureUnambiguousCompanion?: (cwd: string) => Promise<string | undefined>;
  resolveContext?: (cwd: string) => Promise<LaunchContext>;
  loadCapabilities?: (context: LaunchContext) => Promise<CapabilityConfig[]>;
  selectFinisher?: (type: string) => FinisherFactory | undefined;
  git?: (companionPath: string, workingRepoPath?: string) => GitOps;
  now?: () => Date;
  specsFinisher?: (paths: string[], now: () => Date) => ArtifactFinisher;
  scanPublication?: (
    companionPath: string,
    commitPaths: string[],
  ) => Promise<PublicationSecretScan>;
  worktreeCleanup?: WorktreeCleanupDeps;
  publishSubmitted?: (
    companionPath: string,
    target: string,
    deps: PublishDeps,
  ) => Promise<PublicationResult>;
  hasRemote?: (companionPath: string) => Promise<boolean>;
  unpushedPublication?: (companionPath: string, target: string) => Promise<boolean>;
  clearPublishedInbox?: typeof clearPublishedInbox;
  publicationQueue?: (companionPath: string) => Promise<PublicationQueue>;
  deliveryEnvironment?: DeliveryEnvironmentDeps & RecordDeliveryDeps;
  settleLinked?: typeof settleLinked;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

async function defaultHasRemote(companionPath: string): Promise<boolean> {
  return (await stagingRemote(companionGit(companionPath, { prompt: "never" }))) !== null;
}

/**
 * An earlier publication of `target` committed on `HEAD` that never reached the upstream: a
 * `--no-push` commit, or a tag an older Mate version created.
 */
export async function unpushedPublication(companionPath: string, target: string): Promise<boolean> {
  const git = companionGit(companionPath, { prompt: "never" });
  const upstream = (await git.upstreamTarget())?.ref;
  if (!upstream) return false;
  const log = await git.run([
    "log",
    `--format=%(trailers:key=${ARTIFACT_TRAILER},valueonly,separator=%x0a)`,
    "--end-of-options",
    `${upstream}..HEAD`,
  ]);
  const matches = (anchor: string): boolean =>
    anchor === target || (parseAnchor(anchor) !== null && changeNameOf(anchor) === target);
  const published = log.status === 0 ? outputLines(log.stdout).map(archiveOfArtifact) : [];
  if (published.some((anchor) => anchor !== null && matches(anchor))) return true;
  const tags = await git.run([
    "for-each-ref",
    "--format=%(refname:strip=3)",
    "refs/tags/openspec/",
  ]);
  if (tags.status !== 0) return false;
  for (const anchor of outputLines(tags.stdout).filter(matches)) {
    const tag = `refs/tags/openspec/${anchor}`;
    const onHead = await git.run(["merge-base", "--is-ancestor", tag, "HEAD"]);
    if (onHead.status !== 0) continue;
    const reached = await git.run(["merge-base", "--is-ancestor", tag, upstream]);
    if (reached.status === 1) return true;
  }
  return false;
}

function publicationResult(
  type: string,
  target: string,
  publication: PublicationResult,
): FinishResult {
  const ok = publication.status === "ok";
  return {
    type,
    name: target,
    anchorName: publication.records[0] ?? null,
    tag: null,
    ...(publication.commit ? { commit: publication.commit } : {}),
    ...(publication.group ? { group: publication.group } : {}),
    changes: publication.changes,
    anchors: publication.records,
    ...(publication.reason ? { reason: publication.reason } : {}),
    ...(publication.heldBy ? { heldBy: publication.heldBy } : {}),
    ...(publication.merges ? { merges: publication.merges } : {}),
    ...(publication.blocked ? { blocked: true } : {}),
    ...(publication.conflict ? { conflict: publication.conflict } : {}),
    ...(publication.conflicts ? { conflicts: publication.conflicts } : {}),
    ...(publication.dependencies
      ? {
          dependencies: publication.dependencies.map((dependency) =>
            publicationResult(type, dependency.group ?? target, dependency),
          ),
        }
      : {}),
    resumed: publication.alreadyPublished === true,
    step: ok ? "done" : publication.status === "held" ? "resolve" : "publish",
    status: publication.status,
    conflictedPaths: publication.conflictedPaths,
    local: { committed: ok, tagged: false, pushed: ok },
    message: publication.message,
    ...(publication.secretFindings ? { secretFindings: publication.secretFindings } : {}),
    ...(publication.warnings.length > 0 ? { warning: publication.warnings.join(" ") } : {}),
  };
}

function flattened(results: readonly FinishResult[]): FinishResult[] {
  return results.flatMap((result) => [...flattened(result.dependencies ?? []), result]);
}

function halted(result: FinishResult): boolean {
  return result.status === "conflict" || result.status === "error" || result.status === "deferred";
}

function publishedBy(result: FinishResult): string[] {
  if (result.status !== "ok") return [];
  return result.anchors ?? (result.anchorName ? [result.anchorName] : []);
}

function refusalMessage(change: string, refusal: DeliveryRefusal): string {
  if (refusal.reason === "unknown-change") {
    return `mate: ${refusal.change} has no change folder in the inbox.`;
  }
  if (refusal.reason === "no-repository") {
    return `mate: ${change} has no single delivery branch to confirm. Without any, record it with \`mate artifact submit ${change} --repository <org/repo> --branch <branch>\`; with one in each of several repositories, pass --repository <org/repo>.`;
  }
  return sharedRefusalMessage(refusal);
}

async function defaultLoadCapabilities(context: LaunchContext): Promise<CapabilityConfig[]> {
  const config = await context.configStore.load();
  return config.capabilities ?? [];
}

function isSpecPathToken(token: string): boolean {
  return token.includes("/");
}

function nothingToPublish(name: string, message: string): FinishResult {
  return {
    type: DEFAULT_FINISHER_TYPE,
    name,
    anchorName: null,
    tag: null,
    resumed: false,
    step: "done",
    status: "skipped",
    conflictedPaths: [],
    local: { committed: false, tagged: false, pushed: false },
    message,
  };
}

function refusalResult(type: string, name: string, message: string): FinishResult {
  return {
    type,
    name,
    anchorName: null,
    tag: null,
    resumed: false,
    step: "resolve",
    status: "error",
    conflictedPaths: [],
    local: { committed: false, tagged: false, pushed: false },
    message,
  };
}

const typeDeps = (declaredType: SubmitType) => (declaredType ? { artifactType: declaredType } : {});

/**
 * @command mate artifact publish <target>...
 * @description Publishes artifacts to the companion's default branch. A submitted change is
 * published with its whole Delivery Group, from any machine, once every delivery in it is
 * merged: in a temporary worktree of the fetched default branch its changes are applied in
 * `dependsOn` order, then submit order (stale check against `specBase`, `openspec archive`,
 * spec validation), committed once with a `Mate-Artifact` trailer per change and a
 * `Mate-Transaction` trailer, secret-scanned and pushed without force, rebuilt once. The
 * group then leaves the inbox `mate/inbox`. A conflict publishes nothing and records `blocked`
 * in the change's `delivery.yaml` on the pending branch; a refused push is
 * `awaiting-publisher`. The checkout and its `HEAD` are not touched. A change depending on an
 * unpublished change of another group publishes that group first, or is held
 * (`dependency-unpublished`). Archives an earlier Mate left uncommitted in this checkout,
 * drifted canonical specs (`--specs`), `--no-push`, and companions without a remote use the
 * commit pipeline on `HEAD` (resolve, branch guard, cap sync, secret scan, commit,
 * sync-with-remote, push). No tag is created; results carry the published `commit`.
 * @flags
 * - `<target>` — a Delivery Group (`<repository>/<branch>`, `change/<name>`), a submitted change
 *   name, or the dated anchor (`YYYY-MM-DD-<name>`) or name of a local archive from an earlier
 *   Mate. Mutually exclusive with `--specs` and `--all`. Several targets publish in the given
 *   order as one run under `--all`'s rules (held and awaiting groups do not stop the others, a
 *   conflict blocks only its group, an error halts), named dependencies still publish first;
 *   `--json` then emits one array.
 * - `--refresh` — before publishing, record the merges this machine's linked checkouts settle
 *   for every submitted change, then check each branch of the group's changes in its linked
 *   checkout, recorded in its `delivery.yaml` on the pending branch (published with the group,
 *   else pushed there alone).
 * - `--confirm-merged` / `--confirm-open` / `--confirm-dropped` — the user's answer for the
 *   group's Working Repository delivery, else for the repository the group is named after,
 *   recorded the same way. One at a time, for one target; never with
 *   `--all`, `--specs` or `--no-push`.
 * - `--repository <org/repo>` — with `--confirm-*`, the delivery the answer is for instead;
 *   repeat it to answer for several repositories of a multi-repository group.
 * - `--specs [<path>...]` — publish drifted canonical specs as their own publication. Bare, it
 *   publishes every drifted spec; with paths, only those. A bare name alongside it is a change
 *   target and is refused.
 * - `--all` — publish every submitted Delivery Group, dependencies first, then every local
 *   archive of an earlier Mate, then one spec publication for the drift that remains. Skips
 *   what is held or awaits a publisher, and a group resting on a merge someone else answered
 *   that no checkout found (`unconfirmed-merge`; publish it by name to accept the answer); a group's conflict blocks only that group and the run
 *   goes on, exiting 1 at the end. Halts at the first error or deferral; with `--json` it emits
 *   a single array of results in execution order.
 * - `--type <type>` — finisher type to use; see `knownFinisherTypes()`. `--specs` and
 *   `--all` are openspec-only.
 * - `--no-push` — commit a local archive on `HEAD` but skip the remote sync and push.
 * - `--json` — emit machine-readable JSON instead of human-readable text.
 * @remarks Exits 0 without resolving or mutating anything for a companion without a workflow,
 * for `--specs` without the openspec capability, and for the built-in type without it; `--json`
 * then prints `{"ok":true,"workflow":null}` or `{"ok":true,"capability":"openspec","enabled":false}`.
 * A declared type publishes without the capability; `--all` then skips spec drift and the
 * checkout's legacy archives, which are OpenSpec's.
 */
export async function runArtifactPublishCommand(
  argv: string[],
  deps: PublishCommandDeps = {},
): Promise<void> {
  const { emitOut, emitErr, warn, error } = commandOutput(deps);

  const options = readOptions("artifact publish", argv);
  const noPush = options.has("--no-push");
  const json = options.has("--json");
  const type = options.value("--type") ?? DEFAULT_FINISHER_TYPE;
  const specsMode = options.has("--specs");
  const allMode = options.has("--all");
  const positionals = options.args;

  const specPaths = specsMode ? positionals.filter(isSpecPathToken) : [];
  const changeTargets = specsMode
    ? positionals.filter((token) => !isSpecPathToken(token))
    : positionals;

  if (allMode && (specsMode || positionals.length > 0)) {
    error(
      "mate: --all already publishes both pending changes and drifted specs; drop the extra target.",
    );
    process.exitCode = 1;
    return;
  }
  if (specsMode && changeTargets.length > 0) {
    error(
      `mate: "${changeTargets[0]}" is a change target and --specs publishes canonical specs; they are different publication units. Pass one or the other.`,
    );
    process.exitCode = 1;
    return;
  }
  if (!allMode && !specsMode && positionals.length === 0) {
    error(
      "mate: artifact publish requires a Delivery Group, a change name or archive anchor, --specs, or --all.",
    );
    process.exitCode = 1;
    return;
  }
  const severalTargets = !specsMode && positionals.length > 1;
  const batch = allMode || severalTargets;
  const confirmation = confirmFlag(options);
  if ("error" in confirmation) {
    error(confirmation.error);
    process.exitCode = 1;
    return;
  }
  const { confirm } = confirmation;
  const named = repositoriesFlag(options);
  if ("error" in named) {
    error(named.error);
    process.exitCode = 1;
    return;
  }
  const { repositories } = named;
  if (repositories.length > 0 && confirm === undefined) {
    error("mate: --repository names the delivery a --confirm-* answer is for; pass one.");
    process.exitCode = 1;
    return;
  }
  const refresh = options.has("--refresh");
  const settling = refresh || confirm !== undefined;
  if (confirm !== undefined && (batch || specsMode)) {
    error(
      "mate: --confirm-* answers for the Delivery Group of one target; name only that target, without --all or --specs.",
    );
    process.exitCode = 1;
    return;
  }
  if (settling && (specsMode || noPush)) {
    error(
      "mate: --refresh and --confirm-* record on the pending branch, which --specs and --no-push never reach; record with `mate artifact link` instead.",
    );
    process.exitCode = 1;
    return;
  }
  if ((allMode || specsMode) && type !== DEFAULT_FINISHER_TYPE) {
    error(`mate: --specs and --all are only available for the ${DEFAULT_FINISHER_TYPE} type.`);
    process.exitCode = 1;
    return;
  }

  const selectFinisherFn = deps.selectFinisher ?? selectFinisher;
  const finisherFactory = selectFinisherFn(type);
  if (!finisherFactory) {
    error(
      `mate: unknown artifact type "${type}". Known types: ${knownFinisherTypes().join(", ")}.`,
    );
    process.exitCode = 1;
    return;
  }

  const ensureCompanion = deps.ensureUnambiguousCompanion ?? ensureUnambiguousCompanion;
  const unresolved = await ensureCompanion(process.cwd());
  if (unresolved) {
    error(unresolved);
    process.exitCode = 1;
    return;
  }

  const resolveContext = deps.resolveContext ?? ((cwd: string) => resolveForCapability(cwd));
  let context: LaunchContext;
  try {
    context = await resolveContext(process.cwd());
  } catch (err) {
    if (err instanceof WorkingRepoRequiredError) {
      error(err.message);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const loadCapabilities = deps.loadCapabilities ?? defaultLoadCapabilities;
  const capabilities = await loadCapabilities(context);

  let declared: Awaited<ReturnType<typeof loadSubmitPaths>>;
  try {
    declared = await loadSubmitPaths(context.companionPath);
  } catch (err) {
    error(errorMessage(err));
    process.exitCode = 1;
    return;
  }
  if (declared.paths === null) return reportNoWorkflow(json, emitOut);
  const submitTypes = declared.types;
  const openspec = hasOpenspecCapability(capabilities);
  if (!openspec && specsMode) return reportCapabilityDisabled(json, emitOut, DEFAULT_FINISHER_TYPE);
  let git: GitOps;
  const finishContext: FinishContext = {
    companionPath: context.companionPath,
    repositoryId: context.repositoryId,
    repository: context.repository,
    changedPaths: () => git.changedPaths(),
    holdCache: publicationHoldCache(),
  };
  const finisher = finisherFactory(finishContext);
  if (submitTypes.every((declaredType) => !declaredType) && !finisher.isEnabled(capabilities)) {
    return reportCapabilityDisabled(json, emitOut, type);
  }

  try {
    git = (deps.git ?? defaultGitOps)(
      context.companionPath,
      context.repository?.path ?? process.env.MATE_REPO_PATH,
    );
  } catch (err) {
    const message = `mate: publish Git guard rejected the target: ${String(err)}`;
    error(message);
    process.exitCode = 1;
    if (json) {
      const refusal = refusalResult(type, positionals[0] ?? "", message);
      emitOut(JSON.stringify(batch ? [refusal] : refusal));
    }
    return;
  }

  const now = deps.now ?? (() => new Date());
  const quiet = batch && json;
  const scanPublicationFn = deps.scanPublication ?? scanPublication;
  const engineDeps = {
    git,
    json: !batch && json,
    stdout: quiet ? (): void => {} : emitOut,
    stderr: emitErr,
    secretScan: (commitPaths: string[]) => scanPublicationFn(context.companionPath, commitPaths),
  };

  const deliveryEnvironment = () =>
    resolveDeliveryEnvironment({
      ensureUnambiguousCompanion: async () => undefined,
      resolveContext: async () => context,
      loadCapabilities: async () => capabilities,
      ...deps.deliveryEnvironment,
    });

  let linkedSettled: Promise<boolean> | undefined;
  const settleLinkedOnce = (): Promise<boolean> =>
    (linkedSettled ??= (async () => {
      const environment = await deliveryEnvironment();
      if ("error" in environment || "none" in environment) return false;
      const settled = await (deps.settleLinked ?? settleLinked)(
        environment,
        deps.deliveryEnvironment ?? {},
      );
      if (settled.warning) warn(settled.warning);
      return settled.recorded.length > 0;
    })());

  const refreshOutcomes = new Map<string, BranchOutcome[]>();
  const withOutcomes = (result: FinishResult): FinishResult => {
    const dependencies = result.dependencies?.map(withOutcomes);
    const next = dependencies ? { ...result, dependencies } : result;
    if (result.status !== "held" || result.reason !== "unmerged") return next;
    const seen = new Set<string>();
    const outcomes = (result.changes ?? [])
      .flatMap((change) => refreshOutcomes.get(change) ?? [])
      .filter((outcome) => {
        const key = `${outcome.repository}\n${outcome.branch}`;
        if (!outcome.needsAnswer || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (outcomes.length === 0) return next;
    const lines = outcomes.flatMap(renderOutcome);
    const hints = [...new Set(outcomes.map((outcome) => outcome.repository))].map(
      (repository) =>
        `  Answer with --confirm-merged, --confirm-open or --confirm-dropped --repository ${repository}.`,
    );
    return {
      ...next,
      outcomes,
      message: `${result.message}\n${[...lines, ...hints].join("\n")}`,
    };
  };

  const settleWith =
    (refreshOnly: boolean, declaredType: SubmitType) =>
    async (dir: string, changes: string[]): Promise<string | null> => {
      const environment = await deliveryEnvironment();
      if ("error" in environment) return environment.error;
      if ("none" in environment) return null;
      const answer = refreshOnly ? undefined : confirm;
      const record = (names: string[], edit: DeliveryEdit = {}, repository?: string) =>
        recordDelivery(
          { ...withType(environment, declaredType), companionPath: dir },
          {
            changes: names,
            repository,
            refresh: edit.confirm === undefined && refresh,
            refreshAll: true,
            edit,
            inboxWorktree: true,
          },
          deps.deliveryEnvironment ?? {},
        );
      if (refresh) {
        const outcome = await record(changes);
        if ("refusal" in outcome) return refusalMessage(changes.join(", "), outcome.refusal);
        if ("results" in outcome) {
          for (const entry of outcome.results) refreshOutcomes.set(entry.change, entry.outcomes);
        }
      }
      if (!answer) return null;
      const groupRepository = async (change: string) =>
        (await groupOfChange(dir, change, declaredType)).repository;
      const confirmEach = async (
        repositoryOf: (change: string) => Promise<string | undefined>,
      ): Promise<{ message: string; noBranch: boolean } | null> => {
        const withoutBranch: string[] = [];
        for (const change of changes) {
          const outcome = await record([change], { confirm: answer }, await repositoryOf(change));
          if (!("refusal" in outcome)) continue;
          const message = refusalMessage(change, outcome.refusal);
          if (outcome.refusal.reason !== "no-delivery-branch") return { message, noBranch: false };
          withoutBranch.push(message);
        }
        return withoutBranch.length === changes.length
          ? { message: withoutBranch.join("\n"), noBranch: true }
          : null;
      };
      if (repositories.length > 0) {
        for (const repository of repositories) {
          const own = canonicalRepository(environment, repository);
          const refused = await confirmEach(async () => own);
          if (refused) return refused.message;
        }
        return null;
      }
      const working = environment.workingRepo;
      const inWorking = Boolean(working?.slug || working?.umbrellaChildren);
      let refused = await confirmEach(inWorking ? async () => undefined : groupRepository);
      if (refused?.noBranch && inWorking) refused = await confirmEach(groupRepository);
      return refused?.message ?? null;
    };

  const hasRemote = !noPush && (await (deps.hasRemote ?? defaultHasRemote)(context.companionPath));

  let capSynced: Promise<boolean> | undefined;
  let refsFresh = false;
  const inboxEntries: { entry: InboxEntry; result: FinishResult; declaredType: SubmitType }[] = [];
  const collectInbox = (
    publication: PublicationResult,
    result: FinishResult,
    declaredType: SubmitType,
  ): void => {
    if (publication.inbox) inboxEntries.push({ entry: publication.inbox, result, declaredType });
    (publication.dependencies ?? []).forEach((dependency, index) =>
      collectInbox(dependency, result.dependencies?.[index] ?? result, declaredType),
    );
  };
  const clearInboxOnce = async (): Promise<void> => {
    const entries = inboxEntries.splice(0);
    for (const declaredType of new Set(entries.map((item) => item.declaredType))) {
      const ofType = entries.filter((item) => item.declaredType === declaredType);
      const warnings = await (deps.clearPublishedInbox ?? clearPublishedInbox)(
        context.companionPath,
        ofType.map(({ entry }) => entry),
        { scan: scanPublicationFn, ...typeDeps(declaredType) },
      );
      for (const { entry, result } of ofType) {
        const warning = warnings.get(entry.group);
        if (!warning) continue;
        result.warning = result.warning ? `${result.warning} ${warning}` : warning;
        warn(warning);
      }
    }
  };
  const groupResults = new WeakSet<FinishResult>();
  const publishGroup = async (target: string): Promise<FinishResult> => {
    let first: FinishResult | undefined;
    for (const declaredType of submitTypes) {
      const { result, unknownTarget } = await publishOfType(target, false, declaredType);
      if (!unknownTarget) return result;
      first ??= result;
    }
    if (first!.status === "error") process.exitCode = 1;
    return first!;
  };

  const publishOfType = async (
    target: string,
    inQueue: boolean,
    declaredType: SubmitType,
  ): Promise<{ result: FinishResult; unknownTarget: boolean }> => {
    const typeName = declaredType?.name ?? type;
    capSynced ??= finisher.capSync ? finisher.capSync() : Promise.resolve(true);
    if (!(await capSynced)) {
      process.exitCode = 1;
      const refused = refusalResult(
        typeName,
        target,
        "mate: cap sync failed; nothing was published.",
      );
      return { result: refused, unknownTarget: false };
    }
    const settlesNow = linkedSettled === undefined;
    if (refresh && (await settleLinkedOnce()) && settlesNow) refsFresh = false;
    const fresh = refsFresh;
    const publication = await (deps.publishSubmitted ?? publishSubmitted)(
      context.companionPath,
      target,
      {
        ...(settling ? { settle: settleWith(false, declaredType) } : {}),
        ...(refresh ? { settleDependency: settleWith(true, declaredType) } : {}),
        ...(fresh ? { fresh } : {}),
        ...(batch ? { deferInboxClear: true } : {}),
        ...(inQueue ? { withDependencies: false, ownAnswersOnly: true } : {}),
        scan: scanPublicationFn,
        ...typeDeps(declaredType),
      },
    );
    refsFresh = batch && publication.status === "ok" && publication.commit !== undefined;
    const result = withOutcomes(publicationResult(typeName, target, publication));
    groupResults.add(result);
    collectInbox(publication, result, declaredType);
    const unknownTarget = publication.unknownTarget === true;
    if (!unknownTarget && (result.status === "conflict" || result.status === "error")) {
      process.exitCode = 1;
    }
    return { result, unknownTarget };
  };

  const localPendingArchives = async (changed = git.changedPaths()) => {
    const paths = await changed;
    const changeKinds = (await git.changedPathKinds?.()) ?? {};
    return pendingArchives(await discoverArchives(context.companionPath, paths, changeKinds));
  };

  let pendingArchiveNames: Promise<Set<string>> | undefined;

  const usesCheckout = async (target: string): Promise<boolean> => {
    if (!hasRemote) return true;
    if (isDeliveryGroup(target)) return false;
    if (parseAnchor(target)) return true;
    pendingArchiveNames ??= localPendingArchives().then(
      (entries) => new Set(entries.map((entry) => entry.name)),
    );
    if ((await pendingArchiveNames).has(target)) return true;
    return (deps.unpushedPublication ?? unpushedPublication)(context.companionPath, target);
  };

  const runChange = async (target: string): Promise<FinishResult> => {
    if (!hasRemote && isDeliveryGroup(target)) {
      process.exitCode = 1;
      return refusalResult(
        type,
        target,
        `mate: ${target} is a Delivery Group, which publishes to the companion remote; ${noPush ? "drop --no-push" : "the companion has no remote"}.`,
      );
    }
    if (!(await usesCheckout(target))) return await publishGroup(target);
    if (!settling) {
      return runFinishEngine(
        finisher,
        { name: target, noPush },
        { ...engineDeps, printResult: false },
      );
    }
    process.exitCode = 1;
    return refusalResult(
      type,
      target,
      `mate: ${target} is not submitted, so --refresh or --confirm-* has nothing to record on; record with \`mate artifact link\`, then publish again.`,
    );
  };

  const cleanUpWorktrees = async (changeResults: readonly FinishResult[]): Promise<void> => {
    const all = flattened(changeResults);
    const outcomes = await cleanUpCompletedWorksets(
      context.companionPath,
      all.flatMap((result) =>
        publishedBy(result).map((anchor) => ({
          anchor,
          ...(result.commit ? { commit: result.commit } : {}),
        })),
      ),
      deps.worktreeCleanup,
    );
    for (const result of all) {
      const outcome = publishedBy(result)
        .map((anchor) => outcomes.get(anchor))
        .find((found) => found !== undefined);
      if (outcome) result.worktrees = outcome;
    }
  };

  const printWorktrees = (changeResults: readonly FinishResult[]): void => {
    if (json) return;
    for (const { worktrees } of flattened(changeResults)) {
      for (const entry of worktrees?.removed ?? []) emitErr(`mate: removed worktree ${entry.path}`);
      for (const entry of worktrees?.kept ?? []) {
        emitErr(`mate: kept worktree ${entry.path} (${entry.reason})`);
      }
      for (const warning of worktrees?.warnings ?? []) warn(warning);
    }
  };

  const runSpecs = async (requested: string[]): Promise<FinishResult | null> => {
    const drift = await resolveDriftedSpecs(context.companionPath, git, requested);
    if (!drift.ok) {
      const refusal = refusalResult(type, "--specs", drift.message);
      printFinishResult(refusal, engineDeps);
      process.exitCode = 1;
      return refusal;
    }
    if (drift.paths.length === 0) return null;
    const makeSpecsFinisher = deps.specsFinisher ?? openspecSpecsFinisher;
    const specsFinisher = makeSpecsFinisher(drift.paths, now);
    return runFinishEngine(specsFinisher, { name: "--specs", noPush }, engineDeps);
  };

  const results: FinishResult[] = [];
  const changeResults: FinishResult[] = [];
  let blocked = false;
  const publishInOrder = async (
    targets: readonly string[],
    publish: (target: string) => Promise<FinishResult>,
  ): Promise<boolean> => {
    for (const target of targets) {
      const result = await publish(target);
      printFinishResult(result, engineDeps);
      results.push(result);
      if (result.status === "held" || result.status === "awaiting-publisher") continue;
      changeResults.push(result);
      if (result.status === "conflict" && groupResults.has(result)) {
        blocked = true;
        continue;
      }
      if (halted(result)) return true;
    }
    return false;
  };
  const stop = async (): Promise<void> => {
    await clearInboxOnce();
    await cleanUpWorktrees(changeResults);
    printWorktrees(changeResults);
    if (json) emitOut(JSON.stringify(results));
  };

  if (allMode) {
    for (const declaredType of hasRemote ? submitTypes : []) {
      const queue = await (deps.publicationQueue ?? publicationQueue)(
        context.companionPath,
        typeDeps(declaredType),
      );
      refsFresh = queue.fresh;
      const halt = await publishInOrder(
        queue.groups,
        async (group) => (await publishOfType(group, true, declaredType)).result,
      );
      if (halt) {
        await stop();
        return;
      }
      refsFresh = false;
    }

    const changed = git.changedPaths();
    for (const entry of openspec ? await localPendingArchives(changed) : []) {
      const hold = await publicationHold(
        context.companionPath,
        entry.anchor,
        () => changed,
        finishContext.holdCache,
      );
      if (hold) {
        emitErr(hold);
        results.push(nothingToPublish(entry.anchor, hold));
        continue;
      }
      const result = await runFinishEngine(
        finisher,
        { name: entry.anchor, noPush },
        { ...engineDeps, printResult: true },
      );
      results.push(result);
      changeResults.push(result);
      if (halted(result)) {
        await stop();
        return;
      }
    }

    const specResult = openspec ? await runSpecs([]) : null;
    if (specResult) results.push(specResult);
    if (blocked) process.exitCode = 1;

    await stop();
    if (!json && results.length === 0) emitOut("Nothing to publish.");
    return;
  }

  if (specsMode) {
    const result = await runSpecs(specPaths);
    const emitted =
      result ?? nothingToPublish("--specs", "No drifted canonical specs; nothing to publish.");
    if (json) {
      if (result === null) emitOut(JSON.stringify(emitted));
    } else if (result === null) {
      emitOut(emitted.message);
    }
    return;
  }

  if (severalTargets) {
    await publishInOrder(changeTargets, runChange);
    if (blocked) process.exitCode = 1;
    await stop();
    return;
  }

  const result = await runChange(positionals[0]);
  await cleanUpWorktrees([result]);
  printFinishResult(result, { json, stdout: emitOut, stderr: emitErr });
  printWorktrees([result]);
}
