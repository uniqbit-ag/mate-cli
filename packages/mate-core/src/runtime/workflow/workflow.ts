/**
 * A companion's workflow: the Delivery Path's stages with the skills each runs, and the artifact
 * types submit and publication handle. Imports nothing, so Studio's browser bundle can use it;
 * `declaration.ts` reads the file.
 */

/** Companion-relative path of the legacy single-workflow declaration. */
export const WORKFLOW_FILE = ".mate/config/workflow.yaml";

/** Companion-relative directory holding named workflow declarations (`<id>.yaml`). */
export const WORKFLOWS_DIR = ".mate/config/workflows";

/** The declaration format this Mate reads. */
export const WORKFLOW_VERSION = 1;

/** Name of the built-in OpenSpec artifact type, never declared. */
export const BUILTIN_ARTIFACT_TYPE = "openspec";

/**
 * How a workflow terminates:
 * - `delivery`: software delivery path ending with `submit` then `publish` against a code repo.
 * - `workspace`: companion-native knowledge, review, or decision path without code-repo submit.
 */
export type WorkflowMode = "delivery" | "workspace";

/** Built-in artifact packs for `mode: workspace` workflows that need no shell hooks or OpenSpec. */
export type BuiltinWorkspaceArtifactId = "case-dossier" | "decision-record" | "document";

export interface BuiltinWorkspaceArtifact {
  name: BuiltinWorkspaceArtifactId;
  defaultItemLabel: string;
  /** Folder template of an active work item, holding `{name}`. */
  change: string;
  /** Folder template of an archived work item, holding `{id}`. */
  archive: string;
  /** Companion-relative globs of published outputs. */
  published: readonly string[];
  /** Reviewable files inside each work-item folder, in review order. */
  reviews: readonly WorkflowReview[];
}

export const BUILTIN_WORKSPACE_ARTIFACTS: readonly BuiltinWorkspaceArtifact[] = [
  {
    name: "case-dossier",
    defaultItemLabel: "Case",
    change: "cases/active/{name}/",
    archive: "cases/archive/{id}/",
    published: ["cases/published/**"],
    reviews: [
      { id: "intake", file: "intake.md" },
      { id: "analysis", file: "analysis.md" },
      { id: "decision", file: "decision.md" },
    ],
  },
  {
    name: "decision-record",
    defaultItemLabel: "Decision",
    change: "decisions/drafts/{name}/",
    archive: "decisions/archive/{id}/",
    published: ["decisions/*.md"],
    reviews: [
      { id: "context", file: "context.md" },
      { id: "decision", file: "decision.md" },
    ],
  },
  {
    name: "document",
    defaultItemLabel: "Document",
    change: "drafts/{name}/",
    archive: "archived-drafts/{id}/",
    published: ["docs/**"],
    reviews: [{ id: "draft", file: "draft.md" }],
  },
];

const BUILTIN_WORKSPACE_ARTIFACT_MAP = new Map<string, BuiltinWorkspaceArtifact>(
  BUILTIN_WORKSPACE_ARTIFACTS.map((entry) => [entry.name, entry]),
);

export function builtinWorkspaceArtifact(name: string): BuiltinWorkspaceArtifact | undefined {
  return BUILTIN_WORKSPACE_ARTIFACT_MAP.get(name);
}

export type BuiltinStageId =
  | "clarify-intent"
  | "explore"
  | "propose"
  | "apply"
  | "inspect-outcome"
  | "refine-code"
  | "submit"
  | "publish";

/**
 * A point in a piece of work's life a stage reaches. Read from the work's plan and state, never
 * recorded; a stage's tracking on the Path Position follows from it.
 */
export type Milestone = "exists" | "planned" | "implemented" | "submitted" | "published";

interface BuiltinStage {
  id: BuiltinStageId;
  label: string;
  /** The Mate stage skill, allowed in this stage only. */
  skill: string;
  optional: boolean;
  milestone?: Milestone;
}

const builtin = (
  id: BuiltinStageId,
  label: string,
  skill: string,
  optional: boolean,
  milestone?: Milestone,
): BuiltinStage => ({
  id,
  label,
  skill,
  optional,
  ...(milestone ? { milestone } : {}),
});

/** The built-in skill stages in default order, each with its Mate stage skill and Milestone. */
export const BUILTIN_STAGES: readonly BuiltinStage[] = [
  builtin("clarify-intent", "Clarify intent", "mate-clarify-intent", true),
  builtin("explore", "Explore change", "mate-explore-change", false, "exists"),
  builtin("propose", "Propose change", "mate-propose-change", false, "planned"),
  builtin("apply", "Apply change", "mate-apply-change", false, "implemented"),
  builtin("inspect-outcome", "Inspect outcome", "mate-show-me", true),
  builtin("refine-code", "Refine code", "mate-simplify-code", true),
  builtin("submit", "Submit change", "mate-submit-change", false, "submitted"),
  builtin("publish", "Publish companion artifacts", "mate-publish-artifact", false, "published"),
];

/** Mate skills that run OpenSpec: valid in a declaration only with the openspec capability. */
export const OPENSPEC_STAGE_SKILLS: readonly string[] = [
  "mate-explore-change",
  "mate-propose-change",
  "mate-apply-change",
  "mate-archive-change",
  "mate-backfill-spec",
];

export const BUILTIN_BY_ID = new Map<string, BuiltinStage>(
  BUILTIN_STAGES.map((stage) => [stage.id, stage]),
);
export const BUILTIN_BY_SKILL = new Map(BUILTIN_STAGES.map((stage) => [stage.skill, stage]));

/** The Mate stage skill of a built-in stage id; undefined for a custom id. */
export function mateStageSkill(stage: string): string | undefined {
  return BUILTIN_BY_ID.get(stage)?.skill;
}

export type WorkflowSource = "declared" | "default";

/** One item of a stage's chain. `own` marks the stage's Mate stage skill. */
export interface WorkflowStep {
  skill: string;
  own?: true;
}

interface StageBase {
  id: string;
  label: string;
  optional: boolean;
  source: WorkflowSource;
}

export interface WorkflowSkillStage extends StageBase {
  kind: "skill";
  steps: WorkflowStep[];
  /** The skill the stage is started with: its first step's. */
  entry: string;
  /** The Milestone of a stage with a built-in id; absent for a custom stage. */
  milestone?: Milestone;
}

export interface WorkflowReviewStage extends StageBase {
  kind: "review";
  /** `schema` for every reviewable artifact, else the artifact ids in review order. */
  review: "schema" | string[];
}

export type WorkflowStage = WorkflowSkillStage | WorkflowReviewStage;

/** A hook of a declared artifact type: code Mate ships, or a command run with `sh -c`. */
export type WorkflowHook = { builtin: string } | { run: string };

export interface WorkflowReview {
  id: string;
  /** Path relative to the change folder. */
  file: string;
}

export interface DeclaredArtifactType {
  name: string;
  /** Folder template of an active or submitted change, holding `{name}`. */
  change: string;
  /** Path globs of the files publication writes and agents read as current. */
  published: string[];
  /** Folder template of a published change kept as history, holding `{id}`. */
  archive?: string;
  /** The artifacts a review stage can name, in review order. */
  reviews: WorkflowReview[];
  hooks: { check?: WorkflowHook; apply?: WorkflowHook; validate?: WorkflowHook };
}

/** The resolved workflow of one companion. */
export interface Workflow {
  /** Stable identifier when declared or loaded from `.mate/config/workflows/<id>.yaml`. */
  id?: string;
  /** Human-readable workflow name when declared. */
  label?: string;
  /** Short one-line summary when declared. */
  description?: string;
  /** What a single work item of this workflow is called (e.g. `Change`, `Case`, `Decision`). */
  itemLabel?: string;
  /** Absent means `delivery` (v1 default). */
  mode?: WorkflowMode;
  /** For `mode: workspace`, the artifact type (built-in workspace type or declared type). */
  artifact?: string;
  /** Companion-relative path of the declaration; null when the companion has none. */
  file: string | null;
  stages: WorkflowStage[];
  artifacts: DeclaredArtifactType[];
  /** The type submit handles: a declared one or {@link BUILTIN_ARTIFACT_TYPE}. */
  submitArtifact: string;
  warnings: string[];
}

/** A problem of the declaration at a key path such as `stages[3].steps[1].skill`. */
export interface WorkflowProblem {
  path: string;
  message: string;
}

/** `workflow: null`: the companion has no workflow (no declaration and no openspec capability). */
export type WorkflowVerdict =
  | { ok: true; workflow: Workflow | null }
  | { ok: false; file: string; problems: WorkflowProblem[] };

/** Multi-workflow catalog of a companion: every valid workflow plus any broken declaration files. */
export interface WorkflowCatalog {
  workflows: Workflow[];
  invalid: Array<{ file: string; problems: WorkflowProblem[] }>;
}

export function skillStageOf(
  id: string,
  label: string,
  optional: boolean,
  skills: readonly string[],
  source: WorkflowSource,
): WorkflowSkillStage {
  const known = BUILTIN_BY_ID.get(id);
  const steps = skills.map((skill): WorkflowStep =>
    skill === known?.skill ? { skill, own: true } : { skill },
  );
  const milestone = known?.milestone;
  return {
    id,
    label,
    kind: "skill",
    optional,
    source,
    steps,
    entry: skills[0] ?? "",
    ...(milestone ? { milestone } : {}),
  };
}

/** Resolved mode of `workflow` (`delivery` by default). */
export function workflowMode(workflow: Workflow): WorkflowMode {
  return workflow.mode ?? "delivery";
}

/** Resolved identifier of `workflow`. */
export function workflowId(workflow: Workflow): string {
  if (workflow.id) return workflow.id;
  if (workflow.file === null) return BUILTIN_ARTIFACT_TYPE;
  return "default";
}

/** Resolved display label of `workflow`. */
export function workflowLabel(workflow: Workflow): string {
  if (workflow.label) return workflow.label;
  if (workflow.file === null) return "OpenSpec Delivery";
  const id = workflowId(workflow);
  const words = id.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Resolved artifact type name managed by `workflow`. */
export function workflowArtifactName(workflow: Workflow): string {
  if (workflowMode(workflow) === "workspace") {
    return workflow.artifact ?? "document";
  }
  return workflow.submitArtifact;
}

/** Resolved singular label for a work item created by `workflow`. */
export function workflowItemLabel(workflow: Workflow): string {
  if (workflow.itemLabel) return workflow.itemLabel;
  const workspaceBuiltin = builtinWorkspaceArtifact(workflowArtifactName(workflow));
  if (workspaceBuiltin) return workspaceBuiltin.defaultItemLabel;
  return workflowMode(workflow) === "workspace" ? "Item" : "Change";
}

/** The declared type submit handles; undefined for a built-in type. */
export function submitType(workflow: Workflow): DeclaredArtifactType | undefined {
  const name = workflowArtifactName(workflow);
  return workflow.artifacts.find((type) => type.name === name);
}

/**
 * The artifacts a review stage can name for a work item: the declared or built-in workspace type's
 * `reviews` when one is used, else `schemaArtifacts`, the planning artifacts of the change's own
 * schema.
 */
export function reviewableArtifacts(
  workflow: Workflow,
  schemaArtifacts: readonly string[] | undefined,
): readonly string[] | undefined {
  const declared = submitType(workflow);
  if (declared) return declared.reviews.map((review) => review.id);
  const workspaceBuiltin = builtinWorkspaceArtifact(workflowArtifactName(workflow));
  if (workspaceBuiltin) return workspaceBuiltin.reviews.map((review) => review.id);
  return schemaArtifacts;
}

/** The artifacts `stage` reviews among `available`, skipping those the change lacks. */
export function reviewedArtifacts(
  stage: WorkflowReviewStage,
  available: readonly string[],
): string[] {
  if (stage.review === "schema") return [...available];
  return stage.review.filter((artifact) => available.includes(artifact));
}

/** What a stage hands off to: the next stage that is not optional, with those skipped on the way. */
export interface NextStage {
  id: string;
  kind: WorkflowStage["kind"];
  /** The skill a skill stage is started with. */
  entry?: string;
  /** What a review stage reviews. */
  review?: "schema" | string[];
  /** Optional skill stages before it, each with its entry. */
  optional: Array<{ id: string; entry: string }>;
}

/** The stage after `id` on the declared path; null after the last one. */
export function nextStage(workflow: Workflow, id: string): NextStage | null {
  const index = workflow.stages.findIndex((stage) => stage.id === id);
  if (index < 0) return null;
  const optional: NextStage["optional"] = [];
  for (const stage of workflow.stages.slice(index + 1)) {
    if (stage.optional) {
      if (stage.kind === "skill") optional.push({ id: stage.id, entry: stage.entry });
      continue;
    }
    return stage.kind === "skill"
      ? { id: stage.id, kind: stage.kind, entry: stage.entry, optional }
      : { id: stage.id, kind: stage.kind, review: stage.review, optional };
  }
  return null;
}
