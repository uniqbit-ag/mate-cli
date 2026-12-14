import { DEFAULT_PATH, workflowOf, type Workflow, type WorkflowPaths } from "./declaration";
import type { Handoff, SkillAction } from "./handoff";
import { pathPosition, stepReport } from "./position";
import type { Work, WorkItem, WorkProblem } from "./work";

/**
 * A step report: `mate workflow done` saying a step finished. Decides nothing itself: the Path
 * Position says what the report records and what follows, `Work` finds and records the work.
 */

/** What a reported step did and what follows it. */
export interface ReportedStep {
  stage: string;
  /** Null without a named piece of work. */
  change: string | null;
  step: string;
  /** The path the work follows. */
  workflow: string;
  /** False for a step whose end the work's state or its publication records. */
  recorded: boolean;
  /** The stage's steps not done, in chain order. */
  remaining: string[];
  /** The work's steps that count as done without a report, by stage id. */
  counted: Record<string, string[]>;
  complete: boolean;
  handoff: Handoff;
}

/** The refusal of `skill` that is no step, naming each skill stage's steps to run instead. */
export function noStep(workflow: Workflow, skill: string): string {
  const steps = workflow.stages
    .flatMap((stage) =>
      stage.kind === "skill"
        ? [`${stage.id} (${stage.steps.map((step) => step.skill).join(", ")})`]
        : [],
    )
    .join("; ");
  return `${skill} is no step of the Delivery Path; the steps are ${steps}.`;
}

function onPath(handoff: Handoff, path: string): Handoff {
  if (path === DEFAULT_PATH) return handoff;
  const carry = (action: SkillAction): SkillAction => ({ ...action, workflow: path });
  return {
    actions: handoff.actions.map((action) => (action.kind === "skill" ? carry(action) : action)),
    optional: handoff.optional.map(carry),
    counted: handoff.counted.map(carry),
  };
}

/**
 * Reports step `skill` for the work named `name`, recording it, with the models `models` reads,
 * when the stage records it. The work follows its recorded path, else `asked`, which is recorded
 * beside the step, else `default`. A missing work is a problem only where it should exist, then
 * `missing` names it; before that, and without `name`, the hand-off goes by stage order on
 * `asked` and carries it, as it does for work whose record names no path after a step that
 * records nothing. Throws on a record that cannot be read or written.
 */
export async function reportStep(
  work: Work,
  paths: WorkflowPaths,
  skill: string,
  name?: string,
  models: () => Promise<readonly string[]> = async () => [],
  asked?: string,
): Promise<ReportedStep | { problem: string; missing?: string }> {
  let item: WorkItem | null = null;
  let problem: WorkProblem | null = null;
  if (name) {
    const found = await work.find(name, asked === undefined ? {} : { workflow: asked });
    if ("problem" in found) problem = found;
    else item = found;
  }
  const path = item?.path ?? asked ?? DEFAULT_PATH;
  const workflow = item?.workflow ?? workflowOf(paths, path)!;
  const rule = stepReport(workflow, skill);
  if (!rule) return { problem: noStep(workflow, skill) };
  if (rule.stage.milestone === "published") item = null;
  else if (problem && !problem.absent) return { problem: problem.problem };
  else if (problem && rule.needsWork) return { problem: problem.problem, missing: name! };
  const records = item !== null && rule.records;
  if (records) await item!.recordStep(rule.stage.id, skill, await models());
  const input = item ? await item.input() : null;
  const position = pathPosition(
    workflow,
    input?.progress ?? null,
    input?.subject ?? (name ? { name } : {}),
    skill,
  );
  const remaining = position.remaining ?? [];
  const carries =
    item === null ||
    (!records && asked !== undefined && (await item.deliveryRecord())?.workflow === undefined);
  return {
    stage: rule.stage.id,
    change: name ?? null,
    step: skill,
    workflow: path,
    recorded: records,
    remaining,
    counted: position.counted,
    complete: remaining.length === 0,
    handoff: carries ? onPath(position.handoff, path) : position.handoff,
  };
}
