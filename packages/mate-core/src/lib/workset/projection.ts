import type { Operator } from "./claims";
import type { InventoryWorkset } from "./inventory";
import { activeMembers } from "./members";
import {
  type DerivedWorksetStage,
  earliestStage,
  missingProblem,
  type WorksetStageId,
} from "./stage";

export const WORK_BUCKETS = ["scratchpad", "local", "remote"] as const;
export type WorkBucket = (typeof WORK_BUCKETS)[number];

export type WorkActionId = "share" | "claim" | "release" | "start-manual";
type RefusalReason = string;

export type SharedPresence = "local" | "shared" | "partial" | "unknown";

export type SyncState = "in-sync" | "ahead" | "behind" | "diverged";

export interface SharingFacts {
  presence: SharedPresence;
  missingMembers: string[];
  sync: SyncState;
  stale: boolean;
  remoteOnly: boolean;
}

export const LOCAL_ONLY: SharingFacts = {
  presence: "local",
  missingMembers: [],
  sync: "in-sync",
  stale: false,
  remoteOnly: false,
};

export interface WorkMemberStatus {
  name: string;
  stage: WorksetStageId;
  stageLabel: string;
  delivered: boolean;
  problem?: string;
}

export type Claim =
  | { kind: "none" }
  | { kind: "mine"; label: string }
  | { kind: "other"; label: string }
  | { kind: "conflict"; diagnostic: string };

export type Progress =
  | { kind: "none" }
  | { kind: "here"; branch: string }
  | { kind: "elsewhere"; branch: string };

export interface WorkFacts {
  inventory: InventoryWorkset;
  stage: DerivedWorksetStage;
  members: WorkMemberStatus[];
  sharing: SharingFacts;
  claim: Claim;
  progress: Progress;
  /** Why `stage` cannot be trusted. */
  stageProblem?: string;
}

export interface WorkContext {
  operator?: Operator;
  gitBacked: boolean;
}

export interface WorkCard {
  id: string;
  bucket: WorkBucket;
  claim: Claim;
  progress: Progress;
  stage: WorksetStageId;
  stageLabel: string;
  sharing: SharingFacts;
  members: WorkMemberStatus[];
  done: boolean;
  actions: Partial<Record<WorkActionId, RefusalReason | null>>;
  diagnostics: string[];
}

const COMPLETED: ReadonlySet<WorksetStageId> = new Set(["merge-wait", "publish", "done"]);
const SUBMITTED = "submitted for publication; nothing is left to do here";
const DECLARED_ONLY = "it holds only declared work, which runs from its Delivery Path's steps";

export function isShared(presence: SharedPresence): boolean {
  return presence === "shared" || presence === "partial";
}

function activeCount(facts: WorkFacts): number {
  return activeMembers(facts.inventory).length;
}

export function openspecStageOf(facts: WorkFacts): WorksetStageId {
  const active = new Set(activeMembers(facts.inventory));
  return earliestStage(
    facts.members.filter((member) => active.has(member.name)).map((member) => member.stage),
    facts.stage.stage,
  );
}

export interface WorkRefusal {
  kind: "access" | "conflict";
  reason: string;
}

const access = (reason: string): WorkRefusal => ({ kind: "access", reason });

function conflict(reason: string | null): WorkRefusal | null {
  return reason === null ? null : { kind: "conflict", reason };
}

export type OwnershipFacts = Pick<WorkFacts, "sharing" | "claim" | "progress">;

function isOwnWork(facts: OwnershipFacts): boolean {
  return (
    !isShared(facts.sharing.presence) ||
    facts.claim.kind === "mine" ||
    facts.progress.kind === "here"
  );
}

export function bucketOf(facts: WorkFacts): WorkBucket {
  if (facts.inventory.members.length === 0 && !isShared(facts.sharing.presence)) {
    return "scratchpad";
  }
  return isOwnWork(facts) ? "local" : "remote";
}

function first(...refusals: (WorkRefusal | null)[]): WorkRefusal | null {
  return refusals.find((refusal) => refusal !== null) ?? null;
}

function notOwn(facts: OwnershipFacts): WorkRefusal | null {
  if (facts.claim.kind === "other") return access(`claimed by ${facts.claim.label}`);
  if (isOwnWork(facts)) return null;
  if (facts.progress.kind === "elsewhere") {
    return conflict(`in progress on ${facts.progress.branch}`);
  }
  return conflict("claim it first");
}

export function unsynced(sharing: SharingFacts): string | null {
  if (sharing.remoteOnly) {
    return "take its changes into this checkout first with `mate artifact take`";
  }
  if (sharing.sync === "behind" || sharing.sync === "diverged") {
    return "the shared version has changes this checkout lacks; take it with `mate artifact take` first";
  }
  return null;
}

export const NO_OPERATOR = "configure Git user.name and user.email in the companion first";

function baseRefusal(facts: WorkFacts): WorkRefusal | null {
  if (!facts.inventory.actionable) {
    return conflict(facts.inventory.diagnostics[0] ?? "this Workset cannot be acted on");
  }
  if (facts.claim.kind === "conflict") return conflict(facts.claim.diagnostic);
  return null;
}

function startConflict(facts: WorkFacts, stage: WorksetStageId): WorkRefusal | null {
  const { stageProblem } = facts;
  if (!stageProblem && stage === "done") return conflict("already delivered");
  if (!stageProblem && COMPLETED.has(stage)) return conflict(SUBMITTED);
  return first(notOwn(facts), conflict(unsynced(facts.sharing)), conflict(stageProblem ?? null));
}

export function workActionRefusalOf(
  action: WorkActionId,
  facts: WorkFacts,
  context: WorkContext,
): WorkRefusal | null {
  const refused = baseRefusal(facts);
  if (refused) return refused;
  const { sharing } = facts;
  const hasChanges = activeCount(facts) > 0;
  const declaredOnly =
    !hasChanges && facts.inventory.members.some((member) => member.kind === "active");
  const stage = openspecStageOf(facts);
  const missingIdentity = conflict(context.operator ? null : NO_OPERATOR);

  switch (action) {
    case "share":
      if (!context.gitBacked) return conflict("the companion is not a Git repository");
      if (declaredOnly) return conflict(DECLARED_ONLY);
      if (!hasChanges) return conflict("Scratchpad ideas are not shared; propose the change first");
      if (facts.stageProblem) return conflict(facts.stageProblem);
      if (COMPLETED.has(stage)) return conflict(SUBMITTED);
      if (sharing.presence === "shared" && sharing.sync === "in-sync") {
        return conflict("already shared with no local changes");
      }
      return first(conflict(unsynced(sharing)), notOwn(facts));
    case "claim":
      if (!isShared(sharing.presence)) return conflict("only shared work is claimed");
      if (COMPLETED.has(stage)) return conflict(facts.stageProblem ?? SUBMITTED);
      if (sharing.presence === "partial") {
        return conflict(`not all of its changes are shared (${sharing.missingMembers.join(", ")})`);
      }
      if (facts.claim.kind === "mine") return conflict("already yours");
      if (facts.claim.kind === "other") return access(`claimed by ${facts.claim.label}`);
      if (facts.progress.kind !== "none")
        return conflict(`in progress on ${facts.progress.branch}`);
      return missingIdentity;
    case "release":
      if (facts.claim.kind !== "mine") return access("only its owner can release it");
      return missingIdentity;
    case "start-manual":
      if (declaredOnly) return conflict(DECLARED_ONLY);
      if (!hasChanges) return conflict("propose the change first");
      return startConflict(facts, stage);
  }
}

function proposingSettles({ diagnostics, members, scopeProblems = [] }: InventoryWorkset): boolean {
  const settled = new Set([
    ...scopeProblems,
    ...members.flatMap((member) =>
      member.kind === "missing" && member.problem === undefined ? [missingProblem(member)] : [],
    ),
  ]);
  return diagnostics.every((diagnostic) => settled.has(diagnostic));
}

/** Why Studio offers no prompt for this work; work without open changes needs none proposed first. */
export function promptRefusalOf(facts: WorkFacts, context: WorkContext): WorkRefusal | null {
  const proposable = openspecStageOf(facts) === "propose" && proposingSettles(facts.inventory);
  const judged = proposable
    ? { ...facts, inventory: { ...facts.inventory, actionable: true } }
    : facts;
  if (activeCount(facts) > 0) return workActionRefusalOf("start-manual", judged, context);
  return first(baseRefusal(judged), startConflict(judged, facts.stage.stage));
}

export function workActionRefusal(
  action: WorkActionId,
  facts: WorkFacts,
  context: WorkContext,
): string | null {
  return workActionRefusalOf(action, facts, context)?.reason ?? null;
}

function relevantActions(bucket: WorkBucket, facts: WorkFacts): WorkActionId[] {
  const actions: WorkActionId[] = [];
  if (bucket === "remote") actions.push("claim");
  if (bucket === "local") actions.push("share", "start-manual");
  if (facts.claim.kind === "mine") actions.push("release");
  return actions;
}

export function projectWorkCard(facts: WorkFacts, context: WorkContext): WorkCard {
  const bucket = bucketOf(facts);
  const actions: Partial<Record<WorkActionId, string | null>> = {};
  for (const action of relevantActions(bucket, facts)) {
    actions[action] = workActionRefusal(action, facts, context);
  }
  const reported = new Set(
    facts.inventory.members
      .filter(
        (member) =>
          member.kind === "missing" && facts.inventory.diagnostics.includes(missingProblem(member)),
      )
      .map((member) => member.name),
  );
  const diagnostics = [
    ...facts.inventory.diagnostics,
    ...(facts.claim.kind === "conflict" ? [facts.claim.diagnostic] : []),
    ...(facts.stageProblem ? [facts.stageProblem] : []),
    ...facts.members.flatMap((member) =>
      member.problem && !reported.has(member.name) ? [`${member.name}: ${member.problem}`] : [],
    ),
    ...(facts.sharing.presence === "partial"
      ? [`not shared yet: ${facts.sharing.missingMembers.join(", ")}`]
      : []),
  ];
  return {
    id: facts.inventory.id,
    bucket,
    claim: facts.claim,
    progress: facts.progress,
    stage: facts.stage.stage,
    stageLabel: facts.stage.label,
    sharing: facts.sharing,
    members: facts.members,
    done:
      facts.members.length > 0
        ? facts.members.every((member) => member.delivered)
        : facts.stage.stage === "done",
    actions,
    diagnostics,
  };
}
