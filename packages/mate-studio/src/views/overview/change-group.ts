import {
  DEFAULT_PATH,
  stagesBeforeWork,
  stepStage,
  type HandoffAction,
  type SkillAction,
  type StudioChange,
  type StudioPath,
  type StudioSubmittedChange,
  type Workflow,
  type WorkflowStage,
} from "@uniqbit/mate-core/studio";

const CHANGES_DIR = "openspec/changes";

/** The change's directory, companion-relative. */
export const changeDir = (change: StudioChange): string => `${CHANGES_DIR}/${change.name}`;

/** Whether a companion file belongs to the change: under its OpenSpec folder, or a declared artifact. */
export function isChangeFile(change: StudioChange, path: string): boolean {
  if (path.startsWith(`${changeDir(change)}/`)) return true;
  return change.artifacts.some(({ path: declared }) => {
    if (declared === undefined) return false;
    return declared.endsWith("/") ? path.startsWith(declared) : path === declared;
  });
}

/** How the panel names one of the change's files: a declared artifact's id, else its path in the change. */
export function changeFileName(change: StudioChange, path: string): string {
  const declared = change.artifacts.find((artifact) => artifact.path === path);
  if (declared) return declared.id;
  const dir = `${changeDir(change)}/`;
  return path.startsWith(dir) ? path.slice(dir.length) : path;
}

/** What a change needs next, read from its validation and task counts, else its stage. */
export type ChangeGroup = "needs-you" | "building" | "ready";

export const CHANGE_GROUPS: readonly ChangeGroup[] = ["needs-you", "building", "ready"];

export const GROUP_TITLES: Record<ChangeGroup, string> = {
  "needs-you": "Needs you",
  building: "Implementation started",
  ready: "Ready to submit",
};

/** The stages a change is ready at: `submit`, and `publish` after it. */
const READY_STAGES: ReadonlySet<string> = new Set(["submit", "publish"]);

export function changeGroup(change: StudioChange): ChangeGroup {
  // Without a plan there are no tasks: its stage alone says what it needs.
  if (change.planned === false) {
    return READY_STAGES.has(change.position?.stage?.id ?? "") ? "ready" : "needs-you";
  }
  const total = change.totalTasks ?? 0;
  const done = change.completedTasks ?? 0;
  if (change.valid === false || total === 0 || done === 0) return "needs-you";
  return done < total ? "building" : "ready";
}

/**
 * The changes still in flight: a submitted change awaits publication even when its folder is
 * checked out, unless that folder holds work the submitted one lacks.
 */
export function activeChanges(
  changes: StudioChange[],
  submitted: readonly StudioSubmittedChange[],
): StudioChange[] {
  const awaiting = new Set(submitted.map((change) => change.name));
  return changes.filter((change) => !awaiting.has(change.name) || change.unsubmitted === true);
}

export function groupChanges(changes: StudioChange[]): Record<ChangeGroup, StudioChange[]> {
  const groups: Record<ChangeGroup, StudioChange[]> = { "needs-you": [], building: [], ready: [] };
  for (const change of changes) groups[changeGroup(change)].push(change);
  return groups;
}

export interface ChangeStep {
  /** The Delivery Path stage the change is at. */
  stage: string;
  /** Id of that stage in the companion's workflow; null for a change at no stage. */
  stageId: string | null;
  /** True when a person reviews at this stage. */
  review: boolean;
  /** One line on where it is. */
  situation: string;
  /** What the person does next, and the prompt that does it. */
  next: string;
  prompt: string;
}

/**
 * The workflow of the path `change` follows; `workflow` without `paths`. The payload names no
 * path for a change it could not place, which then has no position either and gets none; a
 * change without a folder yet has a position on `default`.
 */
export function changeWorkflow(
  change: StudioChange,
  paths: readonly StudioPath[],
  workflow: Workflow | null,
): Workflow | null {
  if (paths.length === 0) return workflow;
  if (change.workflow === undefined && !change.position) return null;
  const name = change.workflow ?? DEFAULT_PATH;
  return paths.find((entry) => entry.name === name)?.workflow ?? null;
}

/**
 * The stages a change walks: the required ones up to submit, as its panel lists them. None
 * without a workflow.
 */
export function changePath(workflow: Workflow | null | undefined): WorkflowStage[] {
  if (!workflow) return [];
  const passed = stagesBeforeWork(workflow);
  return workflow.stages.filter(
    (stage) =>
      !stage.optional &&
      !(stage.kind === "skill" && stage.milestone === "published") &&
      !passed.includes(stage),
  );
}

/** The prompt of a skill action in the fallback `/name` syntax. */
const promptOf = (action: SkillAction): string =>
  `/${action.skill}${action.change ? ` ${action.change}` : ""}`;

/** The artifact id of a review action (`Review specs: <path>`); null for another text. */
const reviewedId = (action: HandoffAction): string | null =>
  action.kind === "text" ? (/^Review ([^:]+):/.exec(action.text)?.[1] ?? null) : null;

const NOT_PLACED: ChangeStep = {
  stage: "Not placed",
  stageId: null,
  review: false,
  situation: "Its position is not known",
  next: "Reload Studio",
  prompt: "",
};

/** A change of a companion without a workflow: on no path. */
const NO_WORKFLOW: ChangeStep = {
  stage: "No workflow",
  stageId: null,
  review: false,
  situation: "The companion has no Delivery Path",
  next: "Nothing to do",
  prompt: "",
};

/**
 * Where the change is on the companion's Delivery Path and what comes next, as its payload
 * position says: what `mate workflow next` computes for it. Without a workflow the change is on
 * no path.
 */
export function changeStep(
  change: StudioChange,
  workflow: Workflow | null | undefined,
): ChangeStep {
  if (!workflow) return NO_WORKFLOW;
  const { position } = change;
  if (!position) return NOT_PLACED;
  const { stage } = position;
  if (!stage) {
    return {
      stage: "Dropped",
      stageId: null,
      review: false,
      situation: "Withdrawn",
      next: "Nothing to do",
      prompt: "",
    };
  }
  const { actions } = position.handoff;
  const action = actions.find((entry): entry is SkillAction => entry.kind === "skill");
  const at = { stage: stage.label, stageId: stage.id, prompt: action ? promptOf(action) : "" };
  if (stage.kind === "review") {
    const reviews = actions.map(reviewedId).filter((id): id is string => id !== null);
    const follows = action ? stepStage(workflow, action.skill)?.label : undefined;
    return {
      ...at,
      review: true,
      situation: "Plan ready for review",
      next: `Review ${reviews.length > 0 ? reviews.join(", ") : "the plan"}, then run ${follows ?? "the next stage"}`,
    };
  }
  // A later step of the stage is named by its skill.
  const runs = !action || action.skill === stage.entry ? stage.label : action.skill;
  return { ...at, review: false, situation: position.open ?? "Ready", next: `Run ${runs}` };
}

export interface ChangeProgress {
  done: number;
  total: number;
  /** What `done` and `total` count. */
  unit: "tasks" | "artifacts";
}

/**
 * How far the change's stage is: the plan's artifacts while it is still being written, tasks
 * once the plan is complete and tasks are listed (so the bar never falls back at apply), and
 * tasks when no artifact is known.
 */
export function changeProgress(change: StudioChange): ChangeProgress {
  const tasks = { done: change.completedTasks ?? 0, total: change.totalTasks ?? 0 };
  if (tasks.done > 0 || change.artifacts.length === 0) return { ...tasks, unit: "tasks" };
  const done = change.artifacts.filter((artifact) => artifact.status === "done").length;
  if (done === change.artifacts.length && tasks.total > 0) return { ...tasks, unit: "tasks" };
  return { done, total: change.artifacts.length, unit: "artifacts" };
}
