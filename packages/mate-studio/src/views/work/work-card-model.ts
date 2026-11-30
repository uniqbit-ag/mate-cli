import type { StudioWorkCard, WorkActionId, WorkBucket } from "@uniqbit/mate-core/studio";

export const ACTION_LABELS: Partial<Record<WorkActionId, string>> = {
  share: "Share",
  claim: "Claim",
  "start-manual": "Continue manually",
  release: "Release",
};

export function acceptedActions(card: StudioWorkCard): WorkActionId[] {
  return (Object.keys(ACTION_LABELS) as WorkActionId[]).filter(
    (action) => card.actions[action] === null,
  );
}

export type DropAction = Extract<WorkActionId, "share" | "release" | "claim">;

export function dropTargetsOf(card: StudioWorkCard): Partial<Record<WorkBucket, DropAction>> {
  const accepts = (action: DropAction) => card.actions[action] === null;
  const targets: Partial<Record<WorkBucket, DropAction>> = {};
  if (card.bucket === "local") {
    const remote: DropAction = card.claim.kind === "mine" ? "release" : "share";
    if (accepts(remote)) targets.remote = remote;
  }
  if (card.bucket === "remote" && accepts("claim")) targets.local = "claim";
  return targets;
}

export const DROP_VERBS: Record<DropAction, string> = {
  share: "share it",
  release: "release your claim",
  claim: "claim it",
};
