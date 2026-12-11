import path from "node:path";
import readline from "node:readline/promises";

import { isChangeName } from "../../../lib/change-layout";
import { resolveFrameworkContext } from "../../../lib/orchestrator/framework-context";
import { RepositoryNotFoundError } from "../../../lib/orchestrator/types";
import {
  DEFAULT_PATH,
  loadWorkflows,
  nextStage,
  pathNames,
  WORKFLOW_FILE,
  workflowOf,
  type NextStage,
  type Workflow,
  type WorkflowPaths,
  type WorkflowProblem,
  type WorkflowSkillStage,
  type WorkflowSource,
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
import { openWork } from "../../../lib/workflow/work";
import { markedRuntimes } from "../../../runtime/agent-runtimes";
import { errorMessage } from "../../../runtime/error-message";
import { FRAMEWORK_NAME } from "../../../runtime/framework";
import { mateHome } from "../../../runtime/runtime-directory";
import { agentRuntime } from "../../../runtime/skill-prefix";
import {
  appendTurnNote,
  sessionFileName,
  turnSession,
  turnStateDir,
} from "../../../runtime/turn-state.mjs";
import { turnHooksEnabled } from "../../../runtime/workflow/turn";
import { type BooleanFlagSet, parseFlags, positionalArgs, stringFlag } from "../../parse-flags";
import { usage } from "../../usage";
import { commandOutput, type CommandOutput } from "../artifact/delivery/output";
import { withLinkedCompanionHints } from "../shared/companion-selection";
import { runSubcommand } from "../shared/subcommands";

export interface WorkflowCommandDeps {
  /** The Session Companion's path; resolved from the launch environment by default. */
  resolveCompanion?: (cwd: string) => Promise<string>;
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

const BOOLEAN_FLAGS: BooleanFlagSet = new Set(["json"]);

/** What `mate workflow steps <stage> --json` prints for a resolved stage. */
export interface StageSteps {
  ok: true;
  stage: string;
  /** The path the stage was resolved on. */
  workflow: string;
  /** Whether the companion declared the chain or it is the built-in default. */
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

/** What both subcommands print with `--json` when they refuse. */
export interface WorkflowFailure {
  ok: false;
  file: string;
  problems: WorkflowProblem[];
}

async function defaultResolveCompanion(cwd: string): Promise<string> {
  return (await resolveFrameworkContext(cwd, undefined, { write: false })).companionPath;
}

interface Run extends CommandOutput {
  json: boolean;
}

/** Exit 1: every problem on stderr, and with `--json` the failure alone on stdout. */
function fail(run: Run, problems: WorkflowProblem[], file: string = WORKFLOW_FILE): void {
  for (const problem of problems) {
    run.emitErr(`mate: ${problem.path ? `${problem.path}: ` : ""}${problem.message}`);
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

/**
 * The companion's valid Delivery Paths; null after a failure was reported, or for a companion
 * without a workflow, which prints nothing but {@link NoWorkflow} with `--json` and exits 0.
 */
async function resolvePaths(
  run: Run,
  deps: WorkflowCommandDeps,
): Promise<{
  companionPath: string;
  paths: WorkflowPaths;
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
    run.emitErr(`mate: ${verdict.file} is invalid; fix it, then run the stage again.`);
    fail(run, verdict.problems, verdict.file);
    return null;
  }
  if (verdict.paths === null) {
    // No workflow: nothing to report, and nothing is wrong.
    if (run.json) run.emitOut(JSON.stringify({ ok: true, workflow: null } satisfies NoWorkflow));
    return null;
  }
  return { companionPath, paths: verdict.paths };
}

/**
 * The path `--workflow` names; `{}` without the flag; null after an unknown name was reported.
 */
function askedPath(run: Run, argv: string[], paths: WorkflowPaths): { asked?: string } | null {
  const asked = stringFlag(parseFlags(argv, BOOLEAN_FLAGS).workflow);
  if (asked === undefined) return {};
  if (workflowOf(paths, asked)) return { asked };
  const message = `unknown path ${asked}; the paths are ${pathNames(paths).join(", ")}.`;
  fail(run, [{ path: "", message }]);
  return null;
}

/** The skill stage `id`, or null after an unknown or review stage was reported. */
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
 *   `artifact` (for `submit`), `next` and `warnings`.
 * @remarks Exits 1 on an invalid declaration, an unknown stage or a review stage, with every
 * problem on stderr and, with `--json`, `ok: false` and `problems` on stdout. Never falls back
 * to the default steps. A declared skill missing from the companion's skills is a warning.
 */
async function runSteps(argv: string[], run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [id] = positionalArgs(argv, BOOLEAN_FLAGS);
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const selected = askedPath(run, argv, resolved.paths);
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
    ...(stage.milestone === "submitted" ? { artifact: workflow.submitArtifact } : {}),
    next: nextStage(workflow, stage.id),
    warnings: workflow.warnings,
  };
  for (const warning of workflow.warnings) run.emitErr(`warning: ${warning}`);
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
 * the folder of the artifact type submit handles. Always prints the next actions as bare data,
 * one `next:` line each in order, then one `optional:` line: the next step of the stage, or the
 * stage the change is then at. A lone action's `next:` line is bare, its note or review prefix
 * in a `note:` line above it. The calling skill writes them into its `## Next steps` section;
 * the developer starts what it names, and no step runs by itself.
 * @flags
 * - `--workflow <name>` — the path of work that records none: resolves the step on it, records it
 *   as `workflow` in the change's `delivery.yaml` beside the step, and carries it on each skill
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
 * that is no step (naming each stage's steps). An optional stage, `publish`, and `mate-submit-change` and the steps after it in
 * `submit`, record nothing (`recorded: false`). A step already recorded changes nothing. After
 * `publish` nothing is printed.
 */
async function runDone(argv: string[], run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [skill, name, ...extra] = positionalArgs(argv, BOOLEAN_FLAGS);
  if (skill === undefined || extra.length > 0 || (name !== undefined && !isChangeName(name))) {
    const what =
      skill === undefined ? "a step's skill is required" : "it takes a skill and one change name";
    const message = `workflow done: ${what}: ${FRAMEWORK_NAME} workflow done <skill> [<change>].`;
    return fail(run, [{ path: "", message }]);
  }
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const { companionPath, paths } = resolved;
  const selected = askedPath(run, argv, paths);
  if (!selected) return;
  try {
    const work = openWork(companionPath, paths);
    const reported = await reportStep(work, paths, skill, name, selected.asked);
    if ("problem" in reported) {
      const { problem, missing } = reported;
      const message = missing
        ? await withLinkedCompanionHints(problem, missing, companionPath)
        : problem;
      return fail(run, [{ path: "", message }]);
    }
    await noteForTurn(deps.env ?? process.env, skill, name ?? "", selected.asked);
    const { handoff, ...done } = reported;
    const result: StepDone = {
      ok: true,
      ...done,
      actions: handoff.actions,
      optional: handoff.optional,
    };
    const runtime = agentRuntime(deps.env ?? process.env);
    const section = renderHandoff(handoff, runtime);
    if (section) result.handoff = section;
    if (run.json) return run.emitOut(JSON.stringify(result));
    for (const line of handoffLines(handoff, runtime)) run.emitOut(line);
  } catch (error) {
    // A Delivery Record that cannot be read.
    fail(run, [{ path: "", message: errorMessage(error) }]);
  }
}

/**
 * Appends the reported step to the turn state of the agent session the command runs in, so the
 * turn hook counts it however the shell named it. Nothing outside a session or with turn hooks
 * off; a note that cannot be written never fails the command.
 */
async function noteForTurn(
  env: Record<string, string | undefined>,
  skill: string,
  change: string,
  workflow: string | undefined,
): Promise<void> {
  const session = turnSession(env);
  if (!session || !turnHooksEnabled(env)) return;
  const file = path.join(turnStateDir(mateHome(env.HOME)), sessionFileName(session));
  const note = { skill, change, ...(workflow ? { workflow } : {}) };
  await appendTurnNote(file, { recorded: [note] }).catch(() => {});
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
async function runNext(argv: string[], run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const [name, ...extra] = positionalArgs(argv, BOOLEAN_FLAGS);
  const after = stringFlag(parseFlags(argv, BOOLEAN_FLAGS).after);
  if (name === undefined || extra.length > 0 || !isChangeName(name)) {
    const message = `workflow next takes one change name: ${FRAMEWORK_NAME} workflow next <change> [--after <skill>].`;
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
    // A Delivery Record that cannot be read.
    fail(run, [{ path: "", message: errorMessage(error) }]);
  }
}

/** One path as `mate workflow list --json` prints it. */
export interface PathSummary {
  name: string;
  /** The file's `label`, else the name. */
  label: string;
  description: string | null;
  default: boolean;
  source: WorkflowSource;
  /** Companion-relative; null for the built-in default. */
  file: string | null;
  /** Stage ids in order. */
  stages: string[];
  /** The type its submit stage names. */
  artifact: string;
}

/** What `mate workflow list --json` prints. */
export interface PathList {
  ok: true;
  paths: PathSummary[];
}

export function pathSummaries(paths: WorkflowPaths): PathSummary[] {
  return pathNames(paths).map((name) => {
    const workflow = workflowOf(paths, name)!;
    return {
      name,
      label: workflow.label ?? name,
      description: workflow.description ?? null,
      default: name === DEFAULT_PATH,
      source: workflow.file === null ? "default" : "declared",
      file: workflow.file,
      stages: workflow.stages.map((stage) => stage.id),
      artifact: workflow.submitArtifact,
    };
  });
}

/**
 * @command mate workflow list
 * @description Lists the Session Companion's Delivery Paths, writing nothing: `default` first,
 * then the named paths of `.mate/config/workflows/` sorted by name, each with its stages.
 * @flags
 * - `--json` — emit a {@link PathList}: `ok` and `paths`, each `name`, `label`, `description`,
 *   `default`, `source`, `file`, `stages` and `artifact`.
 * @remarks Exits 1 on an invalid declaration, as `mate workflow steps` does.
 */
async function runList(run: Run, deps: WorkflowCommandDeps): Promise<void> {
  const resolved = await resolvePaths(run, deps);
  if (!resolved) return;
  const paths = pathSummaries(resolved.paths);
  if (run.json) return run.emitOut(JSON.stringify({ ok: true, paths } satisfies PathList));
  for (const entry of paths) {
    const label = entry.label === entry.name ? "" : ` (${entry.label})`;
    run.emitOut(`${entry.name}${label}: ${entry.stages.join(", ")}`);
    if (entry.description) run.emitOut(`  ${entry.description}`);
  }
}

/** What `mate workflow trust --json` prints: each declared `run:` command and its approval. */
export interface CommandsTrust {
  ok: true;
  commands: Array<DeclaredCommand & { trusted: boolean }>;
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
    // Later lines indented deeper, so a multi-line command cannot pass as another entry.
    run.emitOut(`  ${command.type} ${command.hook}: ${command.run.replaceAll("\n", "\n      ")}`);
  }
  const env = deps.env ?? process.env;
  const approve = deps.confirm ?? ((question: string) => confirmInTerminal(question, env));
  const answer = await approve("Run these commands on this machine? [y/N] ");
  if (answer === null) {
    run.emitErr(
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

/**
 * Set in Claude Code and OpenCode shells, any non-empty value; every other Agent Runtime counts by
 * its registry marker. Best effort: an agent that fakes a terminal and unsets them, or writes the
 * approval file itself, still gets through.
 */
const AGENT_ENV = ["CLAUDECODE", "OPENCODE"] as const;

/** The developer's yes or no; null outside a terminal or inside an agent's shell. */
async function confirmInTerminal(
  question: string,
  env: Record<string, string | undefined>,
): Promise<boolean | null> {
  if (AGENT_ENV.some((name) => env[name]) || markedRuntimes(env).length > 0) return null;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(question)).trim());
  } finally {
    prompt.close();
  }
}

const HELP = new Set(["help", "--help", "-h"]);

/** The usage lines of `mate workflow`'s subcommands. */
function workflowUsage(): string {
  const prefix = ` ${FRAMEWORK_NAME} workflow `;
  return [
    "Usage:",
    ...usage()
      .split("\n")
      .filter((line) => line.startsWith(prefix)),
  ].join("\n");
}

/**
 * @command mate workflow <subcommand>
 * @description Dispatches to `steps`, `done`, `next`, `list` and `trust`. `--help` (also after a subcommand) prints
 * the workflow usage. Prints it and sets a non-zero exit code for an unrecognized subcommand.
 * @remarks A companion without a workflow (no declaration and no openspec capability) makes every
 * subcommand print nothing, or `{"ok":true,"workflow":null}` with `--json`, and exit 0.
 */
export async function runWorkflowCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: WorkflowCommandDeps = {},
): Promise<void> {
  const run: Run = { ...commandOutput(deps), json: parseFlags(argv, BOOLEAN_FLAGS).json === true };
  if (
    (subcommand && HELP.has(subcommand)) ||
    argv.some((arg) => arg === "--help" || arg === "-h")
  ) {
    run.emitOut(workflowUsage());
    return;
  }
  await runSubcommand(
    "workflow",
    subcommand,
    {
      steps: () => runSteps(argv, run, deps),
      done: () => runDone(argv, run, deps),
      next: () => runNext(argv, run, deps),
      list: () => runList(run, deps),
      trust: () => runTrust(run, deps),
    },
    { emitErr: run.emitErr, usage: workflowUsage },
  );
}
