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
  const first = (...actions: DropAction[]) =>
    actions.find((action) => card.actions[action] === null);
  const targets: Partial<Record<WorkBucket, DropAction>> = {};
  if (card.bucket === "local") {
    const remote = card.claim.kind === "mine" ? first("release") : first("share");
    if (remote) targets.remote = remote;
  }
  if (card.bucket === "remote" && first("claim")) targets.local = "claim";
  return targets;
}

export const DROP_VERBS: Record<DropAction, string> = {
  share: "share it",
  release: "release your claim",
  claim: "claim it",
};
