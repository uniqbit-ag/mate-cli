/**
 * One turn of an agent session on the Delivery Path: the step it starts, each
 * `mate workflow done` it runs, and the decision at its end. Runtime-free; each runtime's
 * adapter notes the turn and acts on the verdict. Records nothing; the hand-off comes from
 * `mate workflow next`, which the adapter fetches.
 */
import {
  formatInvocation,
  invokedSkill,
  isInvocationChange,
  namesInvocation,
  parseInvocations,
  type AgentRuntime,
  type Invocation,
} from "../skill-prefix";
import { record } from "../json-fields";
import { readWorkflows } from "./declaration";
import {
  DEFAULT_PATH,
  isMateStageSkill,
  pathWorkflows,
  PULL_REQUEST_SKILL,
  SUBMIT_SKILL,
  type WorkflowPaths,
  type WorkflowPathsVerdict,
  type WorkflowStep,
} from "./workflow";

/**
 * A step and the change it ran for; a report without a change has `change: ""`, and `workflow`
 * when its command named a path with `--workflow`.
 */
export interface Step extends Invocation {
  workflow?: string;
}

/**
 * What one turn of a session started and reported: `reports` as read from its commands' text,
 * `recorded` as `mate workflow done` noted them, which win when the turn has any.
 */
export interface Turn {
  step?: Step;
  reports: Step[];
  recorded?: Step[];
}

/**
 * A hand-off as `mate workflow next --json` prints it: `handoff`, the `## Next steps` section shown
 * or sent back as printed, and `actions`, its skill actions that name a change, which a written
 * section is checked against.
 */
export interface PrintedHandoff {
  handoff: string;
  actions: Step[];
}

/** What a finished turn calls for: nothing, a hand-off shown to the user, or one send-back. */
export type TurnVerdict =
  | { kind: "pass" }
  | { kind: "notice"; text: string }
  | { kind: "sendBack"; reason: string };

/**
 * A hand-off a verdict reads: the change's, after the turn's last report for it; or, with
 * `change: ""`, the hand-off of the report `after` on the named path `workflow`.
 */
export interface HandoffQuery {
  change: string;
  after?: string;
  workflow?: string;
}

export interface FinishOptions {
  /** The Session Companion whose workflow the turn is judged by. */
  companionPath: string;
  /** The turn was already sent back once, so it only gets a notice. */
  again: boolean;
  runtime: AgentRuntime;
  /** The turn's last response; read only when a hand-off holds it to a section. */
  response: () => Promise<string>;
  fetchHandoff: (query: HandoffQuery) => Promise<PrintedHandoff | null>;
  /** Whether the runtime has the turn judged at all; asked once the workflow reads valid. */
  judges?: () => Promise<boolean>;
}

export interface FinishDeps {
  readWorkflows?: (companionPath: string) => WorkflowPathsVerdict;
}

const SKILL = "[a-z0-9][a-z0-9-]*";
const CHANGE = "[A-Za-z0-9][A-Za-z0-9._-]*";
const GAP = "[ \\t]+";
const FLAGS = `(?:${GAP}(?:--workflow(?:=|${GAP})["']?${SKILL}["']?|--?(?!workflow\\b)[A-Za-z][\\w-]*))*`;
/**
 * `mate workflow done <skill> [<change>]`, flags anywhere; the change must end its word, so a
 * redirection such as `2>&1` is no change.
 */
const REPORT = new RegExp(
  `\\bmate${GAP}workflow${GAP}done${FLAGS}${GAP}["']?(${SKILL})["']?(?:${FLAGS}${GAP}["']?(${CHANGE})(?=["']?(?:[\\s;&|)]|$)))?${FLAGS}`,
  "g",
);
const WORKFLOW_FLAG = new RegExp(`--workflow(?:=|${GAP})["']?(${SKILL})`);
const SECTION = /^##\s+Next steps\s*$/gm;
const PASS: TurnVerdict = { kind: "pass" };

export function turnHooksEnabled(env: Record<string, string | undefined>): boolean {
  return !["off", "0", "false"].includes((env.MATE_TURN_HOOKS ?? "").trim().toLowerCase());
}

/** A turn started by `prompt`, with the step it invokes, if any. */
export function startTurn(prompt: string): Turn {
  const step = invokedSkill(prompt);
  return { ...(step ? { step } : {}), reports: [] };
}

/**
 * The turn with `skill` run for `change` as its step; the same turn when `skill` is empty or
 * `change` is no change name, such as a flag from a skill's arguments.
 */
export function noteSkill(turn: Turn, skill: string, change: string): Turn {
  return skill && isInvocationChange(change) ? { ...turn, step: { skill, change } } : turn;
}

/** The turn with the steps a shell command reports; the same turn when it reports none. */
export function noteShell(turn: Turn, command: string): Turn {
  const reports = reportedSteps(command);
  return reports.length === 0 ? turn : { ...turn, reports: [...turn.reports, ...reports] };
}

/** Each `mate workflow done <skill> [<change>]` in a shell command. */
export function reportedSteps(command: string): Step[] {
  return [...command.matchAll(REPORT)].map((match) => {
    const workflow = WORKFLOW_FLAG.exec(match[0])?.[1];
    return { skill: match[1]!, change: match[2] ?? "", ...(workflow ? { workflow } : {}) };
  });
}

const SKILL_WORD = new RegExp(`^${SKILL}$`);

/**
 * The turn with the steps `mate workflow done` recorded, `recorded` as it noted them; an entry
 * that names no step or a change that is no change name is dropped.
 */
export function noteRecorded(turn: Turn, recorded: unknown): Turn {
  const steps = (Array.isArray(recorded) ? recorded : []).flatMap((value: unknown): Step[] => {
    const { skill, change, workflow } = record(value);
    const valid =
      typeof skill === "string" &&
      SKILL_WORD.test(skill) &&
      typeof change === "string" &&
      (change === "" || isInvocationChange(change));
    if (!valid) return [];
    const path = typeof workflow === "string" && SKILL_WORD.test(workflow) ? { workflow } : {};
    return [{ skill, change, ...path }];
  });
  return steps.length === 0 ? turn : { ...turn, recorded: [...(turn.recorded ?? []), ...steps] };
}

/** The turn as judged: its recorded steps as its reports when it has any. */
function judgedTurn(turn: Turn): Turn {
  const { recorded, ...rest } = turn;
  return recorded && recorded.length > 0 ? { ...rest, reports: recorded } : rest;
}

/** Whether the turn started a step or reported one; a turn without either always passes. */
export function hasNotes(turn: Turn): boolean {
  return turn.step !== undefined || turn.reports.length > 0 || (turn.recorded?.length ?? 0) > 0;
}

/**
 * The decision at the end of a turn: reads the companion's workflow, fetches the hand-offs the
 * turn reads, then judges the response. Passes without reading anything when the turn noted
 * nothing, and without fetching when the workflow declaration is invalid, the companion has no
 * workflow, or `judges` declines.
 */
export async function finishTurn(
  noted: Turn,
  options: FinishOptions,
  deps: FinishDeps = {},
): Promise<TurnVerdict> {
  if (!hasNotes(noted)) return PASS;
  const turn = judgedTurn(noted);
  const read = (deps.readWorkflows ?? readWorkflows)(options.companionPath);
  // An invalid declaration, or a companion without a workflow, has nothing to judge.
  if (!read.ok || read.paths === null || (options.judges && !(await options.judges()))) {
    return PASS;
  }
  const handoffs = await fetchHandoffs(
    handoffQueries(turn, read.paths, options.again),
    options.fetchHandoff,
  );
  return turnVerdict(turn, read.paths, (key) => handoffs.get(key) ?? null, options);
}

const allSteps = (paths: WorkflowPaths): WorkflowStep[] =>
  pathWorkflows(paths).flatMap((workflow) =>
    workflow.stages.flatMap((stage) => (stage.kind === "skill" ? stage.steps : [])),
  );

/** Whether `skill` is a step of a Delivery Path that is not a Mate stage skill. */
function companionStep(paths: WorkflowPaths, skill: string): boolean {
  return !isMateStageSkill(skill) && pathSkill(paths, skill);
}

/** Whether `skill` is a step of one of the companion's Delivery Paths; false without a valid one. */
export function isPathStep(companionPath: string, skill: string, deps: FinishDeps = {}): boolean {
  const read = (deps.readWorkflows ?? readWorkflows)(companionPath);
  return read.ok && read.paths !== null && pathSkill(read.paths, skill);
}

function pathSkill(paths: WorkflowPaths, skill: string): boolean {
  return allSteps(paths).some((step) => step.skill === skill);
}

function reportQuery(report: Step): HandoffQuery | null {
  if (report.change) return { change: report.change, after: report.skill };
  if (report.workflow && report.workflow !== DEFAULT_PATH) {
    return { change: "", after: report.skill, workflow: report.workflow };
  }
  return null;
}

const queryKey = (query: HandoffQuery): string =>
  query.change || `--workflow ${query.workflow ?? ""}`;

/** Each change's, or named path's, query after its last report; a submit after its pull request step counts as earlier. */
function lastQueries(turn: Turn): Map<string, HandoffQuery> {
  const last = new Map<string, HandoffQuery>();
  for (const report of turn.reports) {
    const query = reportQuery(report);
    if (!query) continue;
    const key = queryKey(query);
    const unorderedSubmit =
      report.skill === SUBMIT_SKILL && last.get(key)?.after === PULL_REQUEST_SKILL;
    if (!unorderedSubmit) last.set(key, query);
  }
  return last;
}

function handoffQueries(turn: Turn, paths: WorkflowPaths, again: boolean): HandoffQuery[] {
  if (turn.reports.length > 0) {
    const last = lastQueries(turn);
    const queries = [...last.values()];
    const unnamed = unnamedStep(turn);
    if (unnamed && !last.has(unnamed.change)) queries.push({ change: unnamed.change });
    return queries;
  }
  const step = turn.step;
  return !again && step && companionStep(paths, step.skill) ? [{ change: step.change }] : [];
}

function unnamedStep(turn: Turn): Step | undefined {
  const step = turn.step;
  if (!step?.change) return undefined;
  const reported = (change: string) =>
    turn.reports.some((report) => report.skill === step.skill && report.change === change);
  return reported("") && !reported(step.change) ? step : undefined;
}

async function fetchHandoffs(
  queries: readonly HandoffQuery[],
  fetch: (query: HandoffQuery) => Promise<PrintedHandoff | null>,
): Promise<Map<string, PrintedHandoff | null>> {
  return new Map(
    await Promise.all(queries.map(async (query) => [queryKey(query), await fetch(query)] as const)),
  );
}

/** The response's last `## Next steps` section, quotes dropped; null without one. */
function writtenSection(response: string): string | null {
  const matches = [...response.matchAll(SECTION)];
  const last = matches.at(-1);
  return last?.index === undefined ? null : response.slice(last.index).replace(/["'`]/g, "");
}

function namesAction(written: string, action: Step): boolean {
  if (!action.workflow) return namesInvocation(written, action);
  const flag = new RegExp(`--workflow(?:=|[ \\t]+)${action.workflow}(?![\\w-])`);
  return written.split("\n").some((line) => namesInvocation(line, action) && flag.test(line));
}

/** The hand-offs' skill actions the written section does not name, in any prefix. */
function missingActions(sections: { printed: PrintedHandoff }[], written: string): Step[] {
  return sections
    .flatMap(({ printed }) => printed.actions)
    .filter((action) => !namesAction(written, action));
}

function unprintedActions(
  paths: WorkflowPaths,
  sections: { change: string; printed: PrintedHandoff }[],
  written: string,
): Step[] {
  const key = (action: Step) => `${action.skill} ${action.change}`;
  // An action printed without a change, such as publish's, also covers it written with one.
  const printed = new Set(
    sections.flatMap(({ change, printed: handoff }) =>
      handoff.actions.map((action) => key(action.change ? action : { ...action, change })),
    ),
  );
  const changes = new Set(sections.map(({ change }) => change));
  return parseInvocations(written).filter(
    (action) =>
      changes.has(action.change) && pathSkill(paths, action.skill) && !printed.has(key(action)),
  );
}

/** The verdict over the fetched hand-offs; `next` holds those `handoffQueries` names. */
async function turnVerdict(
  turn: Turn,
  paths: WorkflowPaths,
  next: (key: string) => PrintedHandoff | null,
  { again, runtime, response }: FinishOptions,
): Promise<TurnVerdict> {
  if (turn.reports.length > 0) {
    const step = unnamedStep(turn);
    if (step && next(step.change) !== null) {
      if (again) return PASS;
      return {
        kind: "sendBack",
        reason: `\`mate workflow done ${step.skill}\` named no change, so nothing was recorded for ${step.change}. Run \`mate workflow done ${step.skill} "${step.change}"\` and end your response with a final \`## Next steps\` section listing the actions it prints, running none of them.`,
      };
    }
    const changes = [
      ...new Set(
        turn.reports.flatMap((report) => {
          const query = reportQuery(report);
          return query ? [queryKey(query)] : [];
        }),
      ),
    ];
    const sections = changes.flatMap((change) => {
      const printed = next(change);
      return printed ? [{ change, printed }] : [];
    });
    const handoff = sections
      .map(({ change, printed }) =>
        changes.length > 1 ? `${change}:\n${printed.handoff}` : printed.handoff,
      )
      .join("\n\n");
    if (!handoff) return PASS;
    const last = lastQueries(turn);
    const beforePullRequest = sections.some(
      ({ change, printed }) =>
        last.get(change)?.after === SUBMIT_SKILL &&
        printed.actions.some((action) => action.skill === PULL_REQUEST_SKILL),
    );
    if (beforePullRequest) {
      if (again) return { kind: "notice", text: `Mate hand-off:\n\n${handoff}` };
      const pullRequestStep = formatInvocation(runtime, PULL_REQUEST_SKILL);
      return {
        kind: "sendBack",
        reason: `A submit run writes the pull request itself: the hand-off after ${SUBMIT_SKILL} names ${pullRequestStep}. Continue with the ${PULL_REQUEST_SKILL} skill in this run, for the branch the checkout is on, and end your response as that skill says. If it asks the user for a forge write, stop with that question. If the checkout is not on the change's delivery branch, stop as you are.`,
      };
    }
    const written = writtenSection(await response());
    const missing = written === null ? [] : missingActions(sections, written);
    const extra = written === null ? [] : unprintedActions(paths, sections, written);
    if (written !== null && missing.length === 0 && extra.length === 0) return PASS;
    if (again) return { kind: "notice", text: `Mate hand-off:\n\n${handoff}` };
    const named = (actions: Step[]) =>
      actions
        .map((action) => formatInvocation(runtime, action.skill, action.change, action.workflow))
        .join(", ");
    const faults = [
      ...(missing.length > 0 ? [`lacks ${named(missing)}`] : []),
      ...(extra.length > 0 ? [`lists ${named(extra)}, which Mate did not print`] : []),
    ];
    const ask =
      written === null
        ? "End your response with a final `## Next steps` section"
        : `Your \`## Next steps\` section ${faults.join(" and ")}. Rewrite it as the final section`;
    return {
      kind: "sendBack",
      reason: `${ask}: required work of this run that is still open first, then exactly these actions in order, no other step of the Delivery Path, swapping only the skill prefix for your runtime; optional work goes above it, labelled optional. Run none of them.\n\n${handoff}`,
    };
  }

  const step = turn.step;
  // A Mate stage skill reports itself when it finishes; without a report it waits for the user.
  if (again || !step || !companionStep(paths, step.skill) || next(step.change) === null) {
    return PASS;
  }
  return {
    kind: "sendBack",
    reason: `${formatInvocation(runtime, step.skill)} is a step of the Delivery Path. If it has finished for ${step.change}, run \`mate workflow done ${step.skill} "${step.change}"\` and end your response with a final \`## Next steps\` section listing the actions it prints, running none of them. If it is waiting for the user, stop as you are.`,
  };
}
