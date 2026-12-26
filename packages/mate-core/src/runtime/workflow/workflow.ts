/** Companion-relative path of the declaration. */
export const WORKFLOW_FILE = ".mate/config/workflow.yaml";

/** Companion-relative folder of the named Delivery Paths, one `<name>.yaml` each. */
export const WORKFLOWS_DIR = ".mate/config/workflows";

/** Name of the path `WORKFLOW_FILE`, or the built-in path, declares. */
export const DEFAULT_PATH = "default";

export const WORKFLOW_VERSION = 1;

/** Name of the built-in artifact type, never declared. */
export const BUILTIN_ARTIFACT_TYPE = "openspec";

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

export const PULL_REQUEST_SKILL = "mate-write-pr";
export const SUBMIT_SKILL = "mate-submit-change";

interface BuiltinStage {
  id: BuiltinStageId;
  label: string;
  /** The stage's own Mate stage skill, allowed in this stage only. */
  skill: string;
  /** Further Mate stage skills of this stage only, each a step after `skill`. */
  followers?: readonly string[];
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
  {
    ...builtin("submit", "Submit change", SUBMIT_SKILL, false, "submitted"),
    followers: [PULL_REQUEST_SKILL],
  },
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
export const BUILTIN_BY_SKILL = new Map(
  BUILTIN_STAGES.flatMap((stage) =>
    [stage.skill, ...(stage.followers ?? [])].map((skill) => [skill, stage] as const),
  ),
);

export const isMateStageSkill = (skill: string): boolean => BUILTIN_BY_SKILL.has(skill);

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

/** What a declaration says about a stage in words. Printed only; Mate never evaluates it. */
export interface StageTexts {
  /** What the stage is for. */
  description?: string;
  /** When an optional stage is worth running. */
  when?: string;
  /** What a skill stage must deliver. */
  outputs?: string;
}

interface StageBase extends Pick<StageTexts, "description" | "when"> {
  id: string;
  label: string;
  optional: boolean;
  source: WorkflowSource;
}

export interface WorkflowSkillStage extends StageBase, Pick<StageTexts, "outputs"> {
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

/** The texts `stage` has, without a key for one it lacks. */
export function stageTexts(stage: WorkflowStage): StageTexts {
  const { description, when } = stage;
  const outputs = stage.kind === "skill" ? stage.outputs : undefined;
  return {
    ...(description === undefined ? {} : { description }),
    ...(when === undefined ? {} : { when }),
    ...(outputs === undefined ? {} : { outputs }),
  };
}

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
  hooks: { check?: WorkflowHook; apply: WorkflowHook; validate?: WorkflowHook };
  /** `none`: its changes touch no Working Repository, so they need no delivery branch. */
  delivery?: "none";
}

export const ARCHIVE_ONLY_HOOK = "archive-only";

export const isArchiveOnly = (hook: WorkflowHook): boolean =>
  "builtin" in hook && hook.builtin === ARCHIVE_ONLY_HOOK;

export const deliversNothing = (type: DeclaredArtifactType | undefined): boolean =>
  type?.delivery === "none";

/** Whether a declared default path uses syntax older Mates refuse; see `ARTIFACT_PATHS_VERSION`. */
export const usesArtifactPathSyntax = (workflow: Workflow): boolean =>
  workflow.file !== null &&
  (workflow.stages.some((stage) => stage.source === "default") ||
    workflow.artifacts.some((type) => deliversNothing(type) || isArchiveOnly(type.hooks.apply)));

/** Whether a declared stage has {@link StageTexts}, which older Mates refuse as unknown keys. */
export const usesStageTexts = (workflow: Workflow): boolean =>
  workflow.stages.some(
    (stage) => stage.source === "declared" && Object.keys(stageTexts(stage)).length > 0,
  );

export type WorkflowTicket = "none" | "jira";

/** How the workflow names and protects branches; each absent key falls back on its own. */
export interface WorkflowBranch {
  /** Delivery Branch template; absent means the legacy or default one. */
  template?: string;
  /** Kinds `{kind}` may take, default first; empty without `{kind}`. */
  kinds: string[];
  /** Ticket format; absent means the legacy setting or `none`. */
  ticket?: WorkflowTicket;
  /** Protected branch patterns; absent means the legacy ones. */
  protected?: string[];
}

export interface Workflow {
  /** Companion-relative path of the declaration; null when the companion has none. */
  file: string | null;
  stages: WorkflowStage[];
  artifacts: DeclaredArtifactType[];
  branch?: WorkflowBranch;
  /** The type submit handles: a declared one or {@link BUILTIN_ARTIFACT_TYPE}. */
  submitArtifact: string;
  warnings: string[];
  /** A named path's `label` and `description`; the default path has neither. */
  label?: string;
  description?: string;
  /** What a `mode: delivery` file calls one piece of work on its path; mate prints it nowhere. */
  itemLabel?: string;
}

/** A problem at a key path such as `stages[3].steps[1].skill`, prefixed by a named path's file. */
export interface WorkflowProblem {
  path: string;
  message: string;
}

/**
 * `workflow: null`: the companion has no workflow (no declaration and no openspec capability).
 * An invalid declaration still carries its `branch` section with its valid keys, null when there
 * is none; absent when the section is not a mapping or the declaration could not be read.
 */
export type WorkflowVerdict =
  | { ok: true; workflow: Workflow | null }
  | {
      ok: false;
      file: string;
      problems: WorkflowProblem[];
      branch?: WorkflowBranch | null;
    };

/** An unusable workflow file with its own problems, whose key paths carry no file prefix. */
export interface InvalidWorkflowFile {
  /** Companion-relative. */
  file: string;
  problems: WorkflowProblem[];
}

/** Every Delivery Path of a companion; each named one shares the default's `artifacts`. */
export interface WorkflowPaths {
  default: Workflow;
  named: Map<string, Workflow>;
}

/**
 * One verdict over `WORKFLOW_FILE` and every named path file. `paths: null`: the companion has no
 * workflow. `file` names the first invalid file. `leftOut` lists, sorted, the companion-relative
 * files beside the named paths that are none: those whose top-level `mode` is not `delivery`, and
 * unusable `mode: delivery` files, whose reasons `leftOutProblems` holds.
 */
export type WorkflowPathsVerdict =
  | {
      ok: true;
      paths: WorkflowPaths | null;
      leftOut: string[];
      leftOutProblems: WorkflowProblem[];
    }
  | {
      ok: false;
      file: string;
      problems: WorkflowProblem[];
      branch?: WorkflowBranch | null;
    };

/** Every path name: `default` first, then the named ones sorted. */
export function pathNames(paths: WorkflowPaths): string[] {
  return [DEFAULT_PATH, ...[...paths.named.keys()].toSorted()];
}

/** The path `name`, `default` when absent; undefined for an unknown name. */
export function workflowOf(paths: WorkflowPaths, name?: string): Workflow | undefined {
  return name === undefined || name === DEFAULT_PATH ? paths.default : paths.named.get(name);
}

export interface PathEntry {
  name: string;
  /** The declared label, else the name. */
  label: string;
  workflow: Workflow;
}

/** Every Delivery Path in {@link pathNames} order. */
export function pathEntries(paths: WorkflowPaths): PathEntry[] {
  const named = [...paths.named].toSorted(([a], [b]) => (a < b ? -1 : 1));
  return [[DEFAULT_PATH, paths.default] as const, ...named].map(([name, workflow]) => ({
    name,
    label: workflow.label ?? name,
    workflow,
  }));
}

/** Every path's workflow, `default` first. */
export const pathWorkflows = (paths: WorkflowPaths): Workflow[] =>
  pathEntries(paths).map((entry) => entry.workflow);

export const pathTitle = ({ name, label }: { name: string; label: string }): string =>
  label === name ? name : `${name} (${label})`;

export const unknownPath = (name: string, names: readonly string[]): string =>
  `unknown path ${name}; the paths are ${names.join(", ")}`;

/** Companion-relative file of a named path. */
export const namedPathFile = (name: string): string => `${WORKFLOWS_DIR}/${name}.yaml`;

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

/** The declared type submit handles; undefined for the built-in type. */
export function submitType(workflow: Workflow): DeclaredArtifactType | undefined {
  return workflow.artifacts.find((type) => type.name === workflow.submitArtifact);
}

/**
 * The artifacts a review stage can name for a change: the declared type's `reviews` when submit
 * handles one, else `schemaArtifacts`, the planning artifacts of the change's own schema.
 */
export function reviewableArtifacts(
  workflow: Workflow,
  schemaArtifacts: readonly string[] | undefined,
): readonly string[] | undefined {
  return submitType(workflow)?.reviews.map((review) => review.id) ?? schemaArtifacts;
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
