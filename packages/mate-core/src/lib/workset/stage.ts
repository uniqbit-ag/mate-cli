import { BUILTIN_STAGES } from "../../runtime/workflow/workflow";
import type { LinkedChange, WorksetRecord } from "./record";

export type WorksetStageId =
  | "clarify-intent"
  | "explore"
  | "propose"
  | "human-review"
  | "apply"
  | "merge-wait"
  | "publish"
  | "done";

/** Delivery Path order; a Workset sits at the earliest stage among its changes. */
export const WORKSET_STAGE_ORDER: readonly WorksetStageId[] = [
  "clarify-intent",
  "explore",
  "propose",
  "human-review",
  "apply",
  "merge-wait",
  "publish",
  "done",
];

export function earliestStage(
  stages: readonly WorksetStageId[],
  fallback: WorksetStageId,
): WorksetStageId {
  if (stages.length === 0) return fallback;
  return stages.reduce((a, b) =>
    WORKSET_STAGE_ORDER.indexOf(b) < WORKSET_STAGE_ORDER.indexOf(a) ? b : a,
  );
}

export const HUMAN_TURN_STAGES: ReadonlySet<WorksetStageId> = new Set([
  "clarify-intent",
  "explore",
  "human-review",
  "merge-wait",
]);

export type WorksetTurn = "human" | "agent" | "none";

export interface ChangeFacts {
  name: string;
  archived: boolean;
  /** Its Delivery Record says `submitted`: still active, waiting for its merge and publication. */
  submitted: boolean;
  /** Every planning artifact of the change's schema is done. */
  artifactsComplete: boolean;
  /** The schema's artifacts, in review order; names the Human Reviews. */
  reviewArtifacts: string[];
  checkedTasks: number;
  /** The Delivery Record is merged, not applicable, or legacy: the Publication Merge Gate is open. */
  mergeSettled: boolean;
  /** The archive is committed to the companion: published. Never true while only submitted. */
  published: boolean;
  /**
   * A declared artifact type's active change, placed by its Path Position: before its first
   * review, at a review, or past one. Its planning artifacts and tasks say nothing then.
   */
  pathStage?: "propose" | "human-review" | "apply";
  /** The label of a declared change's own skill stage, shown in place of the built-in one. */
  pathLabel?: string;
  /** The change's active folder, left over after its publication; `edited` when its files differ from the archive's. */
  leftover?: { path: string; edited: boolean };
}

/** Why a missing member counts for nothing: its own problem, else that no folder holds it. */
export function missingProblem(change: { name: string; problem?: string }): string {
  return change.problem ?? `${change.name} is neither active nor archived`;
}

/** {@link missingProblem} without the member's leading name, for a view that already shows it. */
export function memberProblem(change: { name: string; problem?: string }): string {
  const text = missingProblem(change);
  const rest = text.startsWith(change.name) ? text.slice(change.name.length) : "";
  const stripped = rest.replace(/^:?\s+(is\s+)?/, "");
  return stripped !== rest && stripped !== "" ? stripped : text;
}

export function changeStage(facts: ChangeFacts): WorksetStageId {
  if (!facts.archived && !facts.submitted) {
    if (facts.pathStage) return facts.pathStage;
    if (!facts.artifactsComplete) return "propose";
    return facts.checkedTasks === 0 ? "human-review" : "apply";
  }
  if (facts.published) return "done";
  return facts.mergeSettled ? "publish" : "merge-wait";
}

export interface DerivedWorksetStage {
  stage: WorksetStageId;
  label: string;
  turn: WorksetTurn;
  /** Linked changes that are missing, claimed twice, or left over edited, by name with the reason. */
  problems: string[];
}

const SKILL_LABELS = new Map<string, string>(
  BUILTIN_STAGES.map((stage) => [stage.id, stage.label]),
);

function labelOf(stage: WorksetStageId, reviewArtifacts: string[]): string {
  switch (stage) {
    case "human-review":
      return reviewArtifacts.length > 0 ? `Review ${reviewArtifacts.join(", ")}` : "Human Reviews";
    case "merge-wait":
      return "Waiting for merge";
    case "done":
      return "Done";
    default:
      return SKILL_LABELS.get(stage) ?? stage;
  }
}

function turnOf(stage: WorksetStageId): WorksetTurn {
  if (stage === "done") return "none";
  return HUMAN_TURN_STAGES.has(stage) ? "human" : "agent";
}

export function editedLeftoverProblem(leftoverPath: string, name: string): string {
  return `${leftoverPath} was edited after it was submitted; submit ${name} again or delete the folder`;
}

const PRE_PROPOSE: Record<WorksetRecord["stage"], WorksetStageId> = {
  "clarify-intent": "clarify-intent",
  explore: "explore",
  ready: "propose",
};

/**
 * The record's own stage while no change is linked; afterwards the earliest stage of its
 * resolvable changes. Missing and doubly claimed changes become problems and count for none.
 */
export function deriveWorksetStage(
  record: WorksetRecord,
  linked: LinkedChange[],
  factsOf: (name: string) => ChangeFacts | undefined,
): DerivedWorksetStage {
  const problems = linked.flatMap((change) => {
    if (change.kind === "missing") return [missingProblem(change)];
    if (change.kind === "conflict") {
      return [
        `${change.name} is also listed by ${change.worksets.filter((id) => id !== record.id).join(", ")}`,
      ];
    }
    const leftover = factsOf(change.name)?.leftover;
    return leftover?.edited ? [editedLeftoverProblem(leftover.path, change.name)] : [];
  });

  if (record.changes.length === 0) {
    const stage = PRE_PROPOSE[record.stage];
    return { stage, label: labelOf(stage, []), turn: turnOf(stage), problems };
  }

  const facts = linked.flatMap((change) => {
    if (change.kind !== "active" && change.kind !== "archived") return [];
    const entry = factsOf(change.name);
    return entry ? [entry] : [];
  });
  if (facts.length === 0) {
    return { stage: "propose", label: labelOf("propose", []), turn: "agent", problems };
  }

  let earliest = facts[0]!;
  for (const entry of facts) {
    if (
      WORKSET_STAGE_ORDER.indexOf(changeStage(entry)) <
      WORKSET_STAGE_ORDER.indexOf(changeStage(earliest))
    ) {
      earliest = entry;
    }
  }
  const stage = changeStage(earliest);
  const pathLabels = new Set(
    facts.filter((entry) => changeStage(entry) === stage).map((entry) => entry.pathLabel),
  );
  const [pathLabel] = pathLabels;
  const label =
    pathLabels.size === 1 && pathLabel !== undefined
      ? pathLabel
      : labelOf(stage, earliest.reviewArtifacts);
  const leftoverEdited = facts.some((entry) => entry.leftover?.edited);
  return {
    stage,
    label,
    turn: stage === "done" && leftoverEdited ? "human" : turnOf(stage),
    problems,
  };
}
