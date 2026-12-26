import path from "node:path";
import readline from "node:readline/promises";

import { isChangeName } from "../../../lib/change-layout";
import {
  configuredStepModels,
  workingRepoGit,
  type WorkingRepoGit,
} from "../../../lib/delivery/branches";
import { parseRemote, repositoryPath } from "../../../lib/delivery/remote";
import { ConfigStore } from "../../../lib/orchestrator/config-store";
import { resolveFrameworkContext } from "../../../lib/orchestrator/framework-context";
import { RepositoryNotFoundError } from "../../../lib/orchestrator/types";
import { umbrellaChildrenOf } from "../../../lib/orchestrator/umbrella-checkouts";
import {
  readBranchWork,
  type BranchCheckout,
  type BranchWork,
} from "../../../lib/workflow/branch-work";
import {
  DEFAULT_PATH,
  loadWorkflows,
  nextStage,
  stageTexts,
  deliversNothing,
  pathEntries,
  submitType,
  pathNames,
  pathTitle,
  pathWorkflows,
  unknownPath,
  WORKFLOW_FILE,
  workflowOf,
  shortName,
  type NextStage,
  type StageTexts,
  type Workflow,
  type WorkflowPaths,
  type WorkflowProblem,
  type WorkflowReviewStage,
  type WorkflowSkillStage,
  type WorkflowSource,
  type WorkflowStage,
  type WorkflowStep,
} from "../../../lib/workflow/declaration";
import {
  handoffLines,
  renderHandoff,
  type HandoffAction,
  type SkillAction,
} from "../../../lib/workflow/handoff";
import {
  companionIdentity,
  declaredCommands,
  trustCommands,
  trustedCommands,
  type DeclaredCommand,
} from "../../../lib/workflow/hook-trust";
import { pathPosition, stepStage } from "../../../lib/workflow/position";
import { noStep, reportStep } from "../../../lib/workflow/report";
import { transcriptModels } from "../../../lib/workflow/step-models";
import { openWork } from "../../../lib/workflow/work";
import { configuredWorksetBranches } from "../../../lib/workset/groups";
import { knownWorksetIds } from "../../../lib/workset/record";
import { isAgentShell } from "../../../runtime/agent-runtimes";
import { errorMessage } from "../../../runtime/error-message";
import { FRAMEWORK_NAME, frameworkConfigPath } from "../../../runtime/framework";
import { isWithin, physicalPath } from "../../../runtime/physical-path";
import { mateHome } from "../../../runtime/runtime-directory";
import { agentRuntime, type Invocation } from "../../../runtime/skill-prefix";
import {
  appendTurnNote,
  forgetStepStart,
  readStepNote,
  sessionFileName,
  stepNoteFileName,
  turnSession,
  turnStateDir,
} from "../../../runtime/turn-state.mjs";
import { turnHooksEnabled } from "../../../runtime/workflow/turn";
import { type Options, readOptions } from "../../options";
import { usageHint } from "../../usage";
import { commandOutput, type CommandOutput } from "../artifact/delivery/output";
import { withLinkedCompanionHints } from "../shared/companion-selection";
import { runSubcommand } from "../shared/subcommands";

export interface WorkflowCommandDeps {
  /** The Session Companion's path; resolved from the launch environment by default. */
  resolveCompanion?: (cwd: string) => Promise<string>;
  resolveRepository?: (cwd: string) => Promise<string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Names the Agent Runtime whose skill syntax a hand-off uses; `process.env` by default. */
  env?: Record<string, string | undefined>;
  /**
   * Asks the developer `question`; null outside a terminal or inside an agent session. A terminal
   * prompt by default.
   */
  confirm?: (question: string) => Promise<boolean | null>;
}

/** What `mate workflow steps <stage> --json` prints for a resolved stage. */
export interface StageSteps extends StageTexts {
  ok: true;
  stage: string;
  /** The path the stage was resolved on. */
  workflow: string;
  source: WorkflowSource;
  /** The declaration's companion-relative path; null when the companion has none. */
  file: string | null;
  steps: WorkflowStep[];
  /** The skill the stage is entered through. */
  entry: string;
  /** For `submit`: the type it handles, a declared one or `openspec`. */
  artifact?: string;
  next: NextStage | null;
  warnings: string[];
}

/** What a subcommand prints with `--json` when it refuses. */
export interface WorkflowFailure {
  ok: false;
  file: string;
  problems: WorkflowProblem[];
}

async function defaultResolveCompanion(cwd: string): Promise<string> {
  return (await resolveFrameworkContext(cwd, undefined, { write: false })).companionPath;
}

async function defaultResolveRepository(cwd: string): Promise<string | undefined> {
  const context = await resolveFrameworkContext(cwd, undefined, { write: false });
  return context.repository?.path ?? process.env.MATE_REPO_PATH;
}

interface Run extends CommandOutput {
  json: boolean;
}

function fail(run: Run, problems: WorkflowProblem[], file: string = WORKFLOW_FILE): void {
  for (const problem of problems) {
    run.error(`${problem.path ? `${problem.path}: ` : ""}${problem.message}`);
  }
  if (run.json) {
    run.emitOut(JSON.stringify({ ok: false, file, problems } satisfies WorkflowFailure));
  }
  process.exitCode = 1;
}

/** What every subcommand prints with `--json` for a companion without a workflow. */
export interface NoWorkflow {
  ok: true;
  workflow: null;
}

async function resolvePaths(
  run: Run,
  deps: WorkflowCommandDeps,
): Promise<{
  companionPath: string;
  paths: WorkflowPaths;
  leftOut: string[];
  leftOutProblems: WorkflowProblem[];
} | null> {
  let companionPath: string;
  try {
    companionPath = await (deps.resolveCompanion ?? defaultResolveCompanion)(process.cwd());
  } catch (error) {
    if (!(error instanceof RepositoryNotFoundError)) throw error;
    fail(run, [{ path: "", message: error.message }]);
    return null;
  }
  const verdict = await loadWorkflows(companionPath);
  if (!verdict.ok) {
    run.error(`${verdict.file} is invalid; fix it, then run the stage again.`);
    fail(run, verdict.problems, verdict.file);
    return null;
  }
  if (verdict.paths === null) {
    if (run.json) run.emitOut(JSON.stringify({ ok: true, workflow: null } satisfies NoWorkflow));
    return null;
  }
  const { paths, leftOut, leftOutProblems } = verdict;
  return { companionPath, paths, leftOut, leftOutProblems };
}

function askedPath(run: Run, options: Options, paths: WorkflowPaths): { asked?: string } | null {
  const asked = options.value("--workflow");
  if (asked === undefined) return {};
  if (workflowOf(paths, asked)) return { asked };
  const message = `${unknownPath(asked, pathNames(paths))}.`;
  fail(run, [{ path: "", message }]);
  return null;
}

function skillStage(
  run: Run,
  workflow: Workflow,
  id: string | undefined,
): WorkflowSkillStage | null {
  const stage = workflow.stages.find((entry) => entry.id === id);
  if (stage?.kind === "skill") return stage;
  const names = workflow.stages.filter((entry) => entry.kind === "skill").map((entry) => entry.id);
  const what =
    id === undefined
      ? "a stage is required"
      : stage
        ? `${id} is a review stage`
        : `unknown stage ${id}`;
  fail(run, [{ path: "", message: `${what}; the skill stages are ${names.join(", ")}.` }]);
  return null;
}

function renderSteps(result: StageSteps): string[] {
  const origin = result.source === "declared" ? `declared in ${result.file}` : "default";
  const next = result.next
    ? result.next.kind === "skill"
      ? `${result.next.id} (${result.next.entry})`
      : `${result.next.id} (human review)`
    : "none";
  return [
    `${result.stage} (${origin})`,
    ...result.steps.map(
      (step, index) => `  ${index + 1}. ${step.skill}${step.own ? " (the stage's own work)" : ""}`,
    ),
    `  entry: ${result.entry}`,
    ...(result.artifact === undefined ? [] : [`  artifact: ${result.artifact}`]),
    `  next: ${next}`,
  ];
}

/**
 * @command mate workflow steps <stage>
 * @description Resolves one skill stage of the Session Companion's Delivery Path from
 * `.mate/config/workflow.yaml`, or from the built-in default without one: its steps in order,
 * the skill it is entered through, and the stage it hands off to. Writes nothing.
 * @flags
 * - `--workflow <name>` — resolve the stage on the named path `.mate/config/workflows/<name>.yaml`;
 *   the default path without it. An unknown name exits 1, listing the paths.
 * - `--json` — emit a {@link StageSteps}: `ok`, `stage`, `workflow`, `source` (`declared` or
 *   `default`), `file`, `steps` (each `skill`, with `own: true` for the stage's Mate stage skill), `entry`,
 *   `artifact` (for `submit`), `next` and `warnings`, and the stage's {@link StageTexts} it has:
 *   `description`, `when` and `outputs`.
 * @remarks Exits 1 on an invalid declaration, an unknown stage or a review stage, with every
 * problem on stderr and, with `--json`, `ok: false` and `problems` on stdout. Never falls back
 * to the default steps. A declared skill missing from the companion's skills is a warning.
 */
async function runSteps(options: Options, run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [id, ...extra] = options.args;
  if (extra.length > 0) {
    const message = `workflow steps takes one stage. ${usageHint("workflow steps")}`;
    return fail(run, [{ path: "", message }]);
  }
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const selected = askedPath(run, options, resolved.paths);
  if (!selected) return;
  const workflow = workflowOf(resolved.paths, selected.asked)!;
  const stage = skillStage(run, workflow, id);
  if (!stage) return;
  const result: StageSteps = {
    ok: true,
    stage: stage.id,
    workflow: selected.asked ?? DEFAULT_PATH,
    source: stage.source,
    file: workflow.file,
    steps: stage.steps,
    entry: stage.entry,
    ...stageTexts(stage),
    ...(stage.milestone === "submitted" ? { artifact: workflow.submitArtifact } : {}),
    next: nextStage(workflow, stage.id),
    warnings: workflow.warnings,
  };
  for (const warning of workflow.warnings) run.warn(warning);
  if (run.json) run.emitOut(JSON.stringify(result));
  else for (const line of renderSteps(result)) run.emitOut(line);
}

/** What `mate workflow done --json` prints for a reported step. */
export interface StepDone {
  ok: true;
  stage: string;
  /** Null without a change. */
  change: string | null;
  /** The path the change follows, or for work without a change the one `--workflow` names. */
  workflow: string;
  step: string;
  /** False for a step whose end the change's state or its publication records. */
  recorded: boolean;
  /** The stage's steps not done, in chain order. */
  remaining: string[];
  /**
   * The change's steps that count as done without a report, by stage id: a later step is
   * recorded. The hand-off names them above its section and lists none as an action.
   */
  counted: Record<string, string[]>;
  complete: boolean;
  /**
   * The `## Next steps` section to end the response with: the next step of the stage, or the
   * stage the change is then at. The developer starts what it names; a session runs none of it.
   */
  handoff?: string;
  /** The section's actions in order, skill names without a prefix; empty when nothing follows. */
  actions: HandoffAction[];
  /** The optional skill stages offered beside them. */
  optional: SkillAction[];
}

/**
 * @command mate workflow done <skill> [<change>]
 * @description Reports that the step `<skill>` finished for a change and says what comes next.
 * The skill names its stage, since a skill is one step of the Delivery Path. Appends the skill
 * to `stages.<stage>` in the change's `delivery.yaml`, changing nothing else in it; the change is
 * the folder of the artifact type submit handles. Where the openspec capability sets
 * `stepModels: true`, it records the Step Model with the step under `models.<stage>.<skill>`:
 * the models of the session's main conversation since the step
 * started, else of the reporting turn, read from the transcript the Claude turn hook noted.
 * Always prints the next actions as bare data, one `next:` line each in order, then one
 * `optional:` line: the next step of the stage, or the stage the change is then at. A lone
 * action's `next:` line is bare, its note or review prefix in a `note:` line above it. The
 * calling skill writes them into its `## Next steps` section; the developer starts what it
 * names, and no step runs by itself.
 * @flags
 * - `--workflow <name>` — the path of work that records none: resolves the step on it, records it
 *   in the change's `delivery-path.yaml` before the step, and carries it on each skill
 *   action of a hand-off for work without a change. `default` writes nothing. A change that
 *   records another path exits 1, writing nothing; an unknown name exits 1, listing the paths.
 * - `--json` — emit a {@link StepDone}: `ok`, `stage`, `change`, `workflow`, `step`, `recorded`,
 *   `remaining`, `counted`, `complete`, `handoff`, `actions` and `optional`.
 * @remarks Without `<change>`, or up to the path's first required stage with one that has no
 * folder yet, records nothing and hands off to the stage after it, named for the change when
 * given. Past that stage, where the change should exist, a missing folder exits 1, naming the
 * expected path and the changes that exist, so a mistyped name is corrected. A step whose
 * earlier steps are not recorded is still recorded, and those steps count as done: `counted`
 * names them by stage, and the hand-off names them in a `Counted, not reported:` line above its
 * section, never as an action. Exits 1, writing nothing, on an invalid declaration or a skill
 * that is no step (naming each stage's steps). An optional stage, `publish`, and
 * `mate-submit-change` and the steps after it in `submit`, record nothing (`recorded: false`). A
 * step already recorded changes nothing. After `publish` nothing is printed. The step
 * `mate-write-pr` runs for the branch: its action names no change, and it is left out of the chain
 * for a change without a delivery branch that awaits a pull request. A step records no Step
 * Model without `stepModels: true` (a value other than `true` or `false`, or a `framework.yaml`
 * that cannot be loaded, also warns on stderr), outside an agent session, in a runtime other than
 * Claude Code, with `MATE_TURN_HOOKS=off`, in a session that started no step, or when the
 * transcript cannot be read; none of these changes the output or the exit code.
 */
async function runDone(options: Options, run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [skill, name, ...extra] = options.args;
  if (skill === undefined || extra.length > 0 || (name !== undefined && !isChangeName(name))) {
    const what =
      skill === undefined ? "a step's skill is required" : "it takes a skill and one change name";
    const message = `workflow done: ${what}. ${usageHint("workflow done")}`;
    return fail(run, [{ path: "", message }]);
  }
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const { companionPath, paths } = resolved;
  const selected = askedPath(run, options, paths);
  if (!selected) return;
  try {
    const env = deps.env ?? process.env;
    const step: Invocation = { skill, change: name ?? "" };
    const files = sessionFiles(env);
    const recordsModels = await stepModelsOn(companionPath, run);
    const isStep = (noted: string) =>
      pathWorkflows(paths).some((workflow) => stepStage(workflow, noted) !== undefined);
    const reported = await reportStep(
      openWork(companionPath, paths),
      paths,
      skill,
      name,
      () => stepModels(recordsModels ? files : null, step, isStep),
      selected.asked,
    );
    if ("problem" in reported) {
      const { problem, missing } = reported;
      const message = missing
        ? await withLinkedCompanionHints(problem, missing, companionPath)
        : problem;
      return fail(run, [{ path: "", message }]);
    }
    if (files) await noteForTurn(files, step, selected.asked);
    const { handoff, ...done } = reported;
    const result: StepDone = {
      ok: true,
      ...done,
      actions: handoff.actions,
      optional: handoff.optional,
    };
    const runtime = agentRuntime(env);
    const section = renderHandoff(handoff, runtime);
    if (section) result.handoff = section;
    if (run.json) return run.emitOut(JSON.stringify(result));
    for (const line of handoffLines(handoff, runtime)) run.emitOut(line);
  } catch (error) {
    fail(run, [{ path: "", message: errorMessage(error) }]);
  }
}

interface SessionFiles {
  stateFile: string;
  noteFile: string;
}

function sessionFiles(env: Record<string, string | undefined>): SessionFiles | null {
  const session = turnSession(env);
  if (!session || !turnHooksEnabled(env)) return null;
  const dir = turnStateDir(mateHome(env.HOME));
  return {
    stateFile: path.join(dir, sessionFileName(session)),
    noteFile: path.join(dir, stepNoteFileName(session)),
  };
}

async function stepModelsOn(companionPath: string, run: Run): Promise<boolean> {
  const store = new ConfigStore(frameworkConfigPath(companionPath));
  const config = await store.loadForSetup().catch((error: unknown) => {
    run.warn(`Step Models are off: ${errorMessage(error)}`);
    return null;
  });
  const { on, diagnostic } = configuredStepModels(config?.capabilities ?? []);
  if (diagnostic) run.warn(diagnostic);
  return on;
}

async function stepModels(
  files: SessionFiles | null,
  step: Invocation,
  isStep: (skill: string) => boolean,
): Promise<string[]> {
  const note = files ? await readStepNote(files.noteFile, step, isStep) : null;
  return note ? transcriptModels(note.transcript, note.start) : [];
}

async function noteForTurn(
  files: SessionFiles,
  step: Invocation,
  workflow: string | undefined,
): Promise<void> {
  const note = { ...step, ...(workflow ? { workflow } : {}) };
  await Promise.all([
    appendTurnNote(files.stateFile, { recorded: [note] }).catch(() => {}),
    forgetStepStart(files.noteFile, step).catch(() => {}),
  ]);
}

/** What `mate workflow next --json` prints. */
export interface ChangeNext {
  ok: true;
  change: string;
  /** The path the change follows. */
  workflow: string;
  /** The stage the change is at; null for a dropped change. */
  stage: string | null;
  /** What keeps that stage from being done, in a few words; null when nothing does. */
  open: string | null;
  /** The `## Next steps` section; empty when nothing follows. */
  handoff: string;
  /** Its actions, as `mate workflow done --json` prints them. */
  actions: HandoffAction[];
  optional: SkillAction[];
}

/**
 * @command mate workflow next <change>
 * @description Prints the stage a change is at and its next actions as a `## Next steps`
 * section, writing nothing: the hand-off `mate workflow done` would print, less its
 * `Start a fresh session` before apply, computed from the declaration, the change's Delivery
 * Record and its tasks alone, whatever a session wrote, on the path the change records.
 * @flags
 * - `--json` — emit a {@link ChangeNext}: `ok`, `change`, `workflow` (the change's path, or
 *   `default`), `stage`, `open`, `handoff`, `actions` and `optional`.
 * - `--after <skill>` — the hand-off `mate workflow done <skill> <change>` printed instead, which
 *   for a step that records nothing follows the stage's chain; the turn hook checks against it.
 * @remarks Exits 1 on an invalid declaration, a change whose folder does not exist, naming the
 * expected path and the changes that exist, a change whose recorded path does not exist or
 * submits another type, naming the paths, or an `--after` skill that is no step.
 */
async function runNext(options: Options, run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [name, ...extra] = options.args;
  const after = options.value("--after");
  if (name === undefined || extra.length > 0 || !isChangeName(name)) {
    const message = `workflow next takes one change name. ${usageHint("workflow next")}`;
    return fail(run, [{ path: "", message }]);
  }
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const { companionPath, paths } = resolved;
  const found = await openWork(companionPath, paths).find(name);
  if ("problem" in found) {
    const message = found.absent
      ? await withLinkedCompanionHints(found.problem, name, companionPath)
      : found.problem;
    return fail(run, [{ path: "", message }]);
  }
  const { workflow } = found;
  if (after !== undefined && !stepStage(workflow, after)) {
    return fail(run, [{ path: "", message: noStep(workflow, after) }]);
  }
  try {
    const { progress, subject } = await found.input();
    const { stage: position, open, handoff } = pathPosition(workflow, progress, subject, after);
    const result: ChangeNext = {
      ok: true,
      change: name,
      workflow: found.path,
      stage: position?.id ?? null,
      open,
      handoff: renderHandoff(handoff, agentRuntime(deps.env ?? process.env)),
      actions: handoff.actions,
      optional: handoff.optional,
    };
    if (run.json) return run.emitOut(JSON.stringify(result));
    run.emitOut(
      position
        ? `${name} is at ${position.label}${open ? ` (${open})` : ""}.`
        : `${name} is dropped.`,
    );
    if (result.handoff) {
      run.emitOut("");
      for (const line of result.handoff.split("\n")) run.emitOut(line);
    }
  } catch (error) {
    fail(run, [{ path: "", message: errorMessage(error) }]);
  }
}

/** One stage of a path as `mate workflow list --json` prints it. */
export type StageSummary = StageTexts &
  (
    | Pick<WorkflowSkillStage, "id" | "label" | "kind" | "optional" | "steps" | "entry">
    | Pick<WorkflowReviewStage, "id" | "label" | "kind" | "optional" | "review">
  );

/** One path as `mate workflow list --json` prints it. */
export interface PathSummary {
  name: string;
  /** The file's `label`, else the name. */
  label: string;
  description: string | null;
  default: boolean;
  /** Where its stages come from: `default` for the built-in stages, even beside declared types. */
  source: WorkflowSource;
  /** Companion-relative path of its declaration; null when the companion declares nothing. */
  file: string | null;
  /** In path order. */
  stages: StageSummary[];
  /** The type its submit stage names. */
  artifact: string;
  delivery: "none" | "branch";
}

/** What `mate workflow list --json` prints. */
export interface PathList {
  ok: true;
  paths: PathSummary[];
  /**
   * Regular expression sources; a branch that matches one is a Workset's when the first group
   * holds one of {@link worksetIds}, else it may be a hand-named one under the team's prefix.
   */
  worksetBranches: string[];
  /** The ids of the Workset records and active changes, which the first group of a match may hold. */
  worksetIds: string[];
  /**
   * Sorted companion-relative files in `.mate/config/workflows/` that are no path: those whose
   * top-level `mode` is not `delivery`, and unusable `mode: delivery` files.
   */
  leftOut: string[];
  /** Why each unusable `mode: delivery` file is left out, such as `workflows/a.yaml: artifacts`. */
  leftOutProblems: WorkflowProblem[];
}

function leftOutLines(file: string, problems: readonly WorkflowProblem[]): string[] {
  const short = shortName(file);
  const own = problems.filter(({ path: at }) => at === short || at.startsWith(`${short}: `));
  if (own.length === 0) return [`${file}: left out, since its \`mode\` is not \`delivery\``];
  return own.map(
    ({ path: at, message }) => `${file}${at.slice(short.length)}: left out, ${message}`,
  );
}

function stageSummary(stage: WorkflowStage): StageSummary {
  const { id, label, optional } = stage;
  const texts = stageTexts(stage);
  return stage.kind === "review"
    ? { id, label, kind: stage.kind, optional, ...texts, review: stage.review }
    : { id, label, kind: stage.kind, optional, ...texts, steps: stage.steps, entry: stage.entry };
}

export function pathSummaries(paths: WorkflowPaths): PathSummary[] {
  return pathEntries(paths).map(({ name, label, workflow }) => {
    return {
      name,
      label,
      description: workflow.description ?? null,
      default: name === DEFAULT_PATH,
      source: workflow.stages.every((stage) => stage.source === "default") ? "default" : "declared",
      file: workflow.file,
      stages: workflow.stages.map(stageSummary),
      artifact: workflow.submitArtifact,
      delivery: deliversNothing(submitType(workflow)) ? "none" : "branch",
    };
  });
}

/**
 * @command mate workflow list
 * @description Lists the Session Companion's Delivery Paths, writing nothing: `default` first,
 * then the named paths of `.mate/config/workflows/` sorted by name, each with its stages, then
 * each file there that is no path: one line when its `mode` is not `delivery`, else one per problem.
 * @flags
 * - `--json` — emit a {@link PathList}: `ok` and `paths`, each `name`, `label`, `description`,
 *   `default`, `source`, `file`, `stages`, `artifact` and `delivery` (`none` or `branch`), and
 *   `worksetBranches`: regular expressions for the branch names the branch template gives Worksets,
 *   and `worksetIds`, the known ids their first group may hold, and `leftOut`, the sorted
 *   companion-relative files that are no path for their `mode` key, and `leftOutProblems`, the
 *   `path` and `message` of each problem that makes a `mode: delivery` file unusable.
 *   Each of `stages` is a {@link StageSummary}: `id`, `label`, `kind` and `optional`, then `steps`
 *   and `entry` for a skill stage or `review` for a review stage, and the {@link StageTexts} it has.
 * @remarks Exits 1 on an invalid declaration, as `mate workflow steps` does.
 */
async function runList(run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const paths = pathSummaries(resolved.paths);
  const { leftOut, leftOutProblems } = resolved;
  if (run.json) {
    const [worksetBranches, worksetIds] = await Promise.all([
      configuredWorksetBranches(resolved.companionPath),
      knownWorksetIds(resolved.companionPath),
    ]);
    return run.emitOut(
      JSON.stringify({
        ok: true,
        paths,
        worksetBranches,
        worksetIds,
        leftOut,
        leftOutProblems,
      } satisfies PathList),
    );
  }
  for (const entry of paths) {
    run.emitOut(`${pathTitle(entry)}: ${entry.stages.map((stage) => stage.id).join(", ")}`);
    if (entry.description) run.emitOut(`  ${entry.description}`);
  }
  for (const file of leftOut) {
    for (const line of leftOutLines(file, leftOutProblems)) run.emitOut(line);
  }
}

/** What `mate workflow branch --json` prints. */
export interface BranchWorkResult extends BranchWork {
  ok: true;
  /** The Working Repository's `org/repository`. */
  repository: string;
  branch: string;
}

function renderBranchWork(result: BranchWorkResult): string[] {
  return [
    `${result.branch} (${result.repository})`,
    `  create: ${result.createUrl ?? "none"}`,
    `  workset: ${result.workset ?? "none"}`,
    `  ticket: ${result.ticket ?? "none"}`,
    ...(result.changes.length === 0 ? ["  no changes"] : []),
    ...result.changes.flatMap((change) => [
      `  ${change.name} (${change.state})`,
      ...(change.url ? [`    url: ${change.url}`] : []),
      ...(change.steps.length === 0 ? ["    no recorded steps"] : []),
      ...change.steps.map(
        (step) =>
          `    ${step.stage}: ${step.skill}${step.models.length > 0 ? ` (${step.models.join(", ")})` : ""}`,
      ),
    ]),
  ];
}

async function branchRepository(
  checkout: string,
  cwd: string,
): Promise<{ git: WorkingRepoGit; repository: string; checkout: BranchCheckout } | null> {
  const children = await umbrellaChildrenOf(checkout);
  if (children.length === 0) {
    const git = workingRepoGit(checkout);
    const origin = await git.remoteUrl();
    const remote = origin ? parseRemote(origin) : null;
    return remote
      ? { git, repository: repositoryPath(remote), checkout: { path: checkout, remote } }
      : null;
  }
  const here = physicalPath(cwd);
  const child = children.find((entry) => isWithin(here, physicalPath(entry.path)));
  return child?.remote
    ? {
        git: workingRepoGit(child.path),
        repository: repositoryPath(child.remote),
        checkout: { path: child.path, remote: child.remote },
      }
    : null;
}

/**
 * @command mate workflow branch [<branch>]
 * @description Prints the work delivered on one branch of the session's Working Repository, writing
 * nothing: the active and submitted changes whose Delivery Record names the branch for that
 * repository, the Workset record that names them with its Ticket, and each change's recorded steps
 * in the order of the Delivery Path it follows, each with its Step Model, and `createUrl`: the web
 * address at which a person creates the branch's pull request, built from the checkout's `origin`
 * URL for GitHub and GitLab, else null. Each submitted change has a `url`: its folder on the
 * companion's remote, at the commit of the pending branch that holds it. Without `<branch>`, the
 * branch the checkout is on.
 * @flags
 * - `--json` — emit a {@link BranchWorkResult}: `ok`, `repository`, `branch`, `createUrl`,
 *   `workset`, `ticket` and `changes` (each `name`, `state`, `url` and `steps`, each step `stage`,
 *   `skill` and `models`, an empty list for a step without a Step Model).
 * @remarks A branch that no change names gives `changes: []` and exits 0. `workset` is null
 * without exactly one Workset record for the changes; the records are local to this machine.
 * `ticket` is that record's; without one, while tickets are on, it is the key the changes name in
 * their frontmatter, or null when they disagree, one names several or an invalid one, or the
 * branch name holds only other keys. The forge of a remote is inferred without a network call: `github.com` and
 * `gitlab.com`, then a label `github` or `gitlab` of the host name, then the checkout's files
 * (`.gitlab-ci.yml` or `.gitlab/` for GitLab, `.github/` for GitHub; both kinds or neither leave
 * it unknown). An SSH host alias, such as `github.com-work` or a host without a dot, leaves it
 * unknown. A link uses `https://` and the remote's host. The companion's remote takes the
 * checkout's forge when both are on one host. `url` is null for a change that is not submitted,
 * a companion without a remote, an unknown forge, and a pending branch that does not hold the
 * change as last fetched. In an Umbrella Repository the child checkout the command runs in stands in for the
 * Working Repository. Exits 1 on an invalid declaration, without a Working Repository that has an
 * `origin` remote, in an Umbrella Repository outside its child checkouts, on a checkout that is
 * on no branch when `<branch>` is not given, and on a Delivery Record that cannot be read or a
 * change whose recorded path is not declared or submits another type, which prints no partial list.
 */
async function runBranch(options: Options, run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [given, ...extra] = options.args;
  const command = `${FRAMEWORK_NAME} workflow branch`;
  if (extra.length > 0) {
    const message = `workflow branch takes one branch. ${usageHint("workflow branch")}`;
    return fail(run, [{ path: "", message }]);
  }
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const { companionPath, paths } = resolved;
  const checkout = await (deps.resolveRepository ?? defaultResolveRepository)(process.cwd());
  const found = checkout ? await branchRepository(checkout, process.cwd()) : null;
  if (!found) {
    const message = `workflow branch needs a Working Repository with an origin remote, or in an Umbrella Repository one of its child checkouts; run \`${command}\` in a checkout of one.`;
    return fail(run, [{ path: "", message }]);
  }
  const { git, repository, checkout: delivered } = found;
  const branch = given ?? (await git.currentBranch());
  if (!branch) {
    const message = `a branch is required, since the Working Repository checkout is on none. ${usageHint("workflow branch")}`;
    return fail(run, [{ path: "", message }]);
  }
  try {
    const work = await readBranchWork(companionPath, paths, repository, branch, delivered);
    const result: BranchWorkResult = { ok: true, repository, branch, ...work };
    if (run.json) return run.emitOut(JSON.stringify(result));
    for (const line of renderBranchWork(result)) run.emitOut(line);
  } catch (error) {
    fail(run, [{ path: "", message: errorMessage(error) }]);
  }
}

/** What `mate workflow trust --json` prints: each declared `run:` command and its approval. */
export interface CommandsTrust {
  ok: true;
  commands: Array<DeclaredCommand & { trusted: boolean }>;
}

function indentContinuationLines(commandRun: string): string {
  return commandRun.replaceAll("\n", "\n      ");
}

/**
 * @command mate workflow trust
 * @description Lists the `run:` commands the Session Companion's workflow declares for its
 * artifact types and, in a terminal, asks the developer to approve the ones this machine has
 * not: submit and publication run no command until it is approved, since anyone who can push to
 * the companion can change it. Approvals are kept per user in `~/.mate/trusted-hooks.json`, per
 * companion checkout, type, hook and command text, so an edited command, or the same text in
 * another companion, needs approving again.
 * @flags
 * - `--json` — emit a {@link CommandsTrust} and approve nothing.
 * @remarks Exits 1 on an invalid declaration, or outside a terminal or inside an agent session
 * while a command is not approved: an agent cannot approve one.
 */
async function runTrust(run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const companion = await companionIdentity(resolved.companionPath);
  const isTrusted = await trustedCommands();
  const commands = declaredCommands(resolved.paths.default).map((command) => ({
    ...command,
    trusted: isTrusted({ ...command, companion }),
  }));
  if (run.json) {
    return run.emitOut(JSON.stringify({ ok: true, commands } satisfies CommandsTrust));
  }
  const untrusted = commands.filter((command) => !command.trusted);
  if (untrusted.length === 0) {
    run.emitOut(
      commands.length === 0
        ? `${WORKFLOW_FILE} declares no run: commands.`
        : `Every run: command in ${WORKFLOW_FILE} is trusted on this machine.`,
    );
    return;
  }
  run.emitOut(
    `${WORKFLOW_FILE} declares commands submit and publication run; a script one calls runs with it:`,
  );
  for (const command of untrusted) {
    run.emitOut(`  ${command.type} ${command.hook}: ${indentContinuationLines(command.run)}`);
  }
  const env = deps.env ?? process.env;
  const approve = deps.confirm ?? ((question: string) => confirmInTerminal(question, env));
  const answer = await approve("Run these commands on this machine? [y/N] ");
  if (answer === null) {
    run.error(
      `mate: approving commands needs a terminal outside an agent session; run \`${FRAMEWORK_NAME} workflow trust\` yourself.`,
    );
    process.exitCode = 1;
    return;
  }
  if (!answer) {
    run.emitOut("Nothing approved.");
    return;
  }
  await trustCommands(
    untrusted.map(({ type, hook, run: text }) => ({ type, hook, run: text, companion })),
  );
  run.emitOut(`Approved ${untrusted.length} command${untrusted.length === 1 ? "" : "s"}.`);
}

async function confirmInTerminal(
  question: string,
  env: Record<string, string | undefined>,
): Promise<boolean | null> {
  if (isAgentShell(env)) return null;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(question)).trim());
  } finally {
    prompt.close();
  }
}

/**
 * @command mate workflow <subcommand>
 * @description Dispatches to `steps`, `done`, `next`, `list`, `branch` and `trust`. `--help` (also after a subcommand) prints
 * the help of the workflow or the subcommand. An unrecognized subcommand sets a non-zero exit code.
 * @remarks A companion without a workflow (no declaration and no openspec capability) makes every
 * subcommand print nothing, or `{"ok":true,"workflow":null}` with `--json`, and exit 0.
 */
export async function runWorkflowCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: WorkflowCommandDeps = {},
): Promise<void> {
  const output = commandOutput(deps);
  const action =
    (act: (options: Options, run: Run, deps: WorkflowCommandDeps) => Promise<void>) =>
    (): Promise<void> => {
      const options = readOptions(`workflow ${subcommand}`, argv);
      return act(options, { ...output, json: options.has("--json") }, deps);
    };
  await runSubcommand(
    "workflow",
    subcommand,
    {
      steps: action(runSteps),
      done: action(runDone),
      next: action(runNext),
      list: action((_options, run) => runList(run, deps)),
      branch: action(runBranch),
      trust: action((_options, run) => runTrust(run, deps)),
    },
    { emitErr: output.emitErr },
  );
}
