import { errorMessage } from "../../../runtime/error-message";
import { inboxText } from "../../../runtime/pending-records";
import { describeFailure, failureRemedy } from "./apply-chain";
import { isCommitId, readDeliveryRecord } from "../record";
import { sourceDir } from "./artifact-type";
import {
  byFolderPath,
  bySubmitOrder,
  deltaBase,
  needsDeltaBase,
  sourcePathOf,
  specBaseOnTip,
  withoutPublished,
} from "./pending";
import {
  chainContext,
  runChain,
  runMember,
  unpublishedMembers,
  type ChainContext,
  type ProjectDeps,
  type RunMember,
} from "./project";
import { defaultRef, pendingRef } from "./refs";
import { acceptsBlock, localPushes } from "./submit";

export type PreflightDeps = ProjectDeps & {
  stateHome?: string;
  /** Every group this run pushes, with the names it is given; their local folders are pushed. */
  pushing?: ReadonlyMap<string, readonly string[]>;
};

/**
 * - `passed`: `message` is set when the fetch failed and the last fetched refs were read
 * - `failed`: publication would refuse `change`, a member of the group (null: unknown)
 * - `blocked`: publication would block the group on the stale delta of `change`, which this run
 *   pushes; only its copy on the pending branch can be resolved, so the push goes ahead
 * - `postponed`: `change` applies, but the default branch archived it today already, so publication
 *   refuses the group until the next day; the push goes ahead
 * - `skipped`: the group's `dependsOn` chain cannot be built or applied
 */
export type PreflightResult =
  | { status: "passed"; message?: string }
  | { status: "failed"; change: string | null; message: string }
  | { status: "blocked"; change: string; message: string }
  | { status: "postponed"; change: string; message: string }
  | { status: "skipped"; message: string };

/**
 * Archives Delivery Group `group` as publication would, in a temporary worktree of the default
 * branch. Leaves the checkout untouched. Never throws.
 */
export async function preflightGroup(
  companionPath: string,
  group: string,
  names: readonly string[],
  deps: PreflightDeps = {},
): Promise<PreflightResult> {
  let fetched = "";
  const skipped = (cause: string): PreflightResult => ({
    status: "skipped",
    message: `the publication pre-flight of group ${group}${fetched} was skipped: ${cause}.`,
  });
  try {
    const context = await chainContext(companionPath, deps);
    const { type, submitted, remote } = context;
    fetched = context.warning;
    const carried = await localPushes(
      companionPath,
      group,
      names,
      new Set(submitted.map((change) => change.name)),
      {
        artifactType: type,
        ...(deps.git ? { git: deps.git } : {}),
        ...(deps.stateHome ? { stateHome: deps.stateHome } : {}),
      },
    );
    if (carried === null) return skipped("Git could not tell which members changed locally");
    const local = new Set(carried);
    const kept = submitted.filter((change) => change.group === group && !local.has(change.name));
    const unpublished = remote
      ? await withoutPublished(context.git, remote, pendingRef(remote), type, kept)
      : kept;
    const candidates: RunMember[] = await Promise.all(
      [...carried, ...unpublished.map((change) => change.name)]
        .toSorted(
          bySubmitOrder(
            submitted.map((change) => change.name),
            byFolderPath,
          ),
        )
        .map(async (name) => {
          const copy = submitted.find((change) => change.name === name);
          const member = runMember(
            name,
            local.has(name) ? await context.localDependencies(name) : null,
            copy,
          );
          const rebased =
            Boolean(copy?.blocked) &&
            names.includes(name) &&
            (member.source === "local" || (await pushAccepts(context, name)));
          return { ...member, ...(rebased ? { rebased: true } : {}) };
        }),
    );
    const members = await unpublishedMembers(context, candidates);
    if (members.length === 0) return passed(context.fetchError, group);

    if (remote) {
      for (const member of members) {
        if (member.source !== "submitted" || member.rebased || !member.submitted) continue;
        if (!needsDeltaBase(member.submitted)) continue;
        const base = await deltaBase(
          context.git,
          defaultRef(remote),
          pendingRef(remote),
          member.submitted,
          type,
        );
        if (base) continue;
        const name = inboxText(member.name);
        return {
          status: "failed",
          change: member.name,
          message: `publication would refuse group ${group}${fetched}: the commit ${name} was written against is unknown, so what changed on ${remote.defaultBranch} since cannot be checked. Submit ${name} again with \`mate artifact submit ${name}\`.`,
        };
      }
    }

    const restored = candidates.filter((candidate) => !members.includes(candidate));
    const elsewhere = await pushedElsewhere(companionPath, group, context, deps);
    const run = await runChain(
      readingPendingDependencies(
        withoutSubmitted(context, [...restored, ...(elsewhere?.restored ?? [])]),
        elsewhere && new Set(elsewhere.changed.map((member) => member.name)),
      ),
      {
        dependencies: [...new Set(members.flatMap((member) => member.dependsOn))],
        members,
        replaceArchives: true,
      },
      async () => null,
    );
    if (run.status === "missing") {
      return skipped(
        `it depends on ${run.missing.map(inboxText).join(", ")}, which is neither here, submitted nor published`,
      );
    }
    if (run.status === "ok" && run.archivedToday.length > 0) {
      const [first] = run.archivedToday;
      return {
        status: "postponed",
        change: first!,
        message: `publication will refuse group ${group} today${fetched}: ${run.archivedToday.map(inboxText).join(", ")} was already published today, and an archive is named after its day. It is pushed anyway; publish it on another day.`,
      };
    }
    if (run.status !== "conflict") return passed(context.fetchError, group);
    const { failure } = run;
    const reason = describeFailure(failure, run.branch, { withArchiveRefusal: true });
    const { change } = failure;
    if (change !== null && run.chain.some((member) => member.name === change)) {
      return skipped(`its dependencies cannot be published: ${reason}`);
    }
    const failing = members.find((member) => member.name === change);
    if (failure.kind === "stale") {
      if (failing?.source === "local" && !failing.submitted?.blocked) {
        return {
          status: "blocked",
          change: failing.name,
          message: `publication will block group ${group}${fetched}: ${reason}. It is pushed anyway, as only its copy on the pending branch can be resolved. ${failureRemedy(failure, [failing.name])} Do that before you publish: no member after it was checked.`,
        };
      }
      return {
        status: "failed",
        change,
        message: `publication would refuse group ${group}${fetched}: ${reason}. ${failureRemedy(failure, names)}`,
      };
    }
    return {
      status: "failed",
      change,
      message: `publication would refuse group ${group}${fetched}: ${reason}.`,
    };
  } catch (error) {
    return skipped(errorMessage(error));
  }
}

async function pushedElsewhere(
  companionPath: string,
  group: string,
  context: ChainContext,
  deps: PreflightDeps,
): Promise<{ changed: RunMember[]; restored: RunMember[] } | null> {
  const found = new Set<string>();
  const onPending = new Set(context.submitted.map((change) => change.name));
  for (const [other, names] of deps.pushing ?? []) {
    if (other === group) continue;
    const carried = await localPushes(companionPath, other, names, onPending, {
      artifactType: context.type,
      ...(deps.git ? { git: deps.git } : {}),
      ...(deps.stateHome ? { stateHome: deps.stateHome } : {}),
    });
    if (carried === null) return null;
    for (const name of carried) found.add(name);
  }
  const members = [...found].map((name) => runMember(name, []));
  const changed = await unpublishedMembers(context, members);
  return { changed, restored: members.filter((member) => !changed.includes(member)) };
}

function withoutSubmitted(context: ChainContext, members: readonly RunMember[]): ChainContext {
  const names = new Set(members.map((member) => member.name));
  return {
    ...context,
    submitted: context.submitted.filter((change) => !names.has(change.name)),
  };
}

function readingPendingDependencies(
  context: ChainContext,
  pushedByOtherGroups: ReadonlySet<string> | null,
): ChainContext {
  if (pushedByOtherGroups === null) return context;
  const onPending = new Set(context.submitted.map((change) => change.name));
  return {
    ...context,
    published: context.published.difference(pushedByOtherGroups),
    localDependencies: async (change) =>
      onPending.has(change) && !pushedByOtherGroups.has(change)
        ? null
        : context.localDependencies(change),
  };
}

async function pushAccepts(context: ChainContext, name: string): Promise<boolean> {
  const { git, remote, type } = context;
  if (!remote) return false;
  const tip = (
    await git.run(["rev-parse", "--verify", "-q", `${defaultRef(remote)}^{commit}`])
  ).stdout.trim();
  const record = await readDeliveryRecord(sourceDir(context.companionPath, type, name)).catch(
    () => null,
  );
  const specBase = record?.specBase;
  if (!specBase || !isCommitId(specBase) || !isCommitId(tip)) return false;
  const base = (await specBaseOnTip(git, specBase, tip)) ?? specBase;
  if (base === tip) return false;
  return acceptsBlock(type, git, pendingRef(remote), sourcePathOf(type, name), base, tip);
}

function passed(fetchError: string | undefined, group: string): PreflightResult {
  return fetchError
    ? {
        status: "passed",
        message: `the publication pre-flight of group ${group} passed on the last fetched state only; publication may still refuse it. Cause: ${fetchError}`,
      }
    : { status: "passed" };
}
