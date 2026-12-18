import { errorMessage } from "../runtime/error-message";
import { planClaudeInstructions } from "../runtime/claude-delivery-plan";
import {
  COMPANION_INSTRUCTIONS_BUDGET,
  buildCompanionInstructions,
  companionInstructionsUnavailableLine,
  type CompanionInstructions,
  type CompanionInstructionsInput,
  type InstructionReader,
} from "../runtime/companion-instructions";
import { MATE_ENV, hasLaunchEnvironment } from "../runtime/env";
import { FRAMEWORK_NAME } from "../runtime/framework";
import { PROJECTED_FLAG } from "../runtime/projected-flag";
import { checkoutServedFrom } from "../runtime/git-layout";
import { projectionCheckout, resolveProjection } from "../runtime/projection";
import { managedSessionKind, type SessionKind } from "../runtime/session-kind";
import { hookFolder, hookOutcome, runHook, type HookCall, type HookEnv } from "./hook-io";

export interface InstructionHookPayload {
  hookSpecificOutput?: { hookEventName: InstructionEvent; additionalContext: string };
  systemMessage?: string;
}

export interface InstructionHookInput {
  hook_event_name?: string;
  agent_type?: string;
  cwd?: string;
}

export interface InstructionHookCall extends Omit<HookCall, "argv"> {
  projected: boolean;
  directory?: string;
}

export interface InstructionHookDeps {
  read?: InstructionReader;
  resolveProjection?: typeof resolveProjection;
}

const SKIPPED_AGENTS = new Set(["Explore", "Plan", "fork"]);

type InstructionEvent = "SessionStart" | "SubagentStart";

const INPUT_FIELDS = ["hook_event_name", "agent_type", "cwd"] as const;

function normalizeInput(raw: unknown): InstructionHookInput {
  const input: InstructionHookInput = {};
  if (!raw || typeof raw !== "object") return input;
  for (const field of INPUT_FIELDS) {
    const value = (raw as Record<string, unknown>)[field];
    if (typeof value === "string") input[field] = value;
  }
  return input;
}

function sessionKind(env: HookEnv): SessionKind {
  if (!hasLaunchEnvironment(env)) return "unmanaged";
  return managedSessionKind(Boolean(env[MATE_ENV.repositoryPath]));
}

const WRAPPED_SINCE_THIS_COPY_RUNS = true;

function ownsEvent(event: InstructionEvent, kind: SessionKind, projected: boolean): boolean {
  const owners = planClaudeInstructions(kind, WRAPPED_SINCE_THIS_COPY_RUNS);
  if (event === "SessionStart") return owners.main === "wrap-session-hook" && projected;
  if (owners.subagents === "plugin-subagent-hook") return !projected;
  if (owners.subagents === "wrap-subagent-hook") return projected;
  return false;
}

type Unavailable = Extract<CompanionInstructions, { kind: "unavailable" }>;

type RepositoryLaunchEnv = HookEnv &
  Record<typeof MATE_ENV.companionPath | typeof MATE_ENV.repositoryPath, string>;

function isRepositoryLaunch(env: HookEnv): env is RepositoryLaunchEnv {
  return Boolean(env[MATE_ENV.companionPath] && env[MATE_ENV.repositoryPath]);
}

function launchReaderInput(
  env: RepositoryLaunchEnv,
  folder: string,
): CompanionInstructionsInput | Unavailable {
  const companionPath = env[MATE_ENV.companionPath];
  const id = env[MATE_ENV.repositoryId];
  const repoPath = env[MATE_ENV.repositoryPath];
  const wrapperBinPath = env[MATE_ENV.wrapperBinPath];
  if (!id || !wrapperBinPath) {
    const missing = [!id && MATE_ENV.repositoryId, !wrapperBinPath && MATE_ENV.wrapperBinPath];
    return {
      kind: "unavailable",
      source: "the Mate launch environment",
      reason: `lacks ${missing.filter(Boolean).join(", ")}`,
    };
  }
  return {
    companionPath,
    repository: { id, path: checkoutServedFrom(repoPath, folder) },
    wrapperBinPath,
  };
}

function readerInput(
  env: HookEnv,
  kind: SessionKind,
  folder: string,
  resolve: typeof resolveProjection,
): CompanionInstructionsInput | Unavailable | null {
  if (kind !== "unmanaged") return isRepositoryLaunch(env) ? launchReaderInput(env, folder) : null;
  const projection = resolve(folder);
  if (!projection) return null;
  return {
    companionPath: projection.companionPath,
    repository: { id: projection.repositoryId, path: projectionCheckout(projection) },
    wrapperBinPath: projection.wrapperBinPath,
  };
}

function oversizeMessage(source: string): string {
  const marker = FRAMEWORK_NAME.toUpperCase();
  const budget = COMPANION_INSTRUCTIONS_BUDGET.toLocaleString("en-US");
  return `${FRAMEWORK_NAME}: the ${marker}:COMPANION block in ${source} leaves no room within the ${budget}-character budget, so the instructions exceed it; Claude Code may deliver them as a file preview. Shorten the block.`;
}

function evaluate(
  { env, cwd, projected, directory }: InstructionHookCall,
  input: InstructionHookInput,
  deps: InstructionHookDeps,
): InstructionHookPayload | null {
  const resolve = deps.resolveProjection ?? resolveProjection;
  const read = deps.read ?? buildCompanionInstructions;
  const event = input.hook_event_name;
  if (event !== "SessionStart" && event !== "SubagentStart") return null;
  if (event === "SubagentStart" && SKIPPED_AGENTS.has(input.agent_type ?? "")) return null;

  const kind = sessionKind(env);
  if (!ownsEvent(event, kind, projected)) return null;

  const reader = readerInput(env, kind, directory || hookFolder(input, env, cwd), resolve);
  if (!reader) return null;

  const result = "kind" in reader ? reader : read(reader);
  if (result.kind === "unavailable") {
    const line = companionInstructionsUnavailableLine(result);
    return instructionOutput(event, line, line);
  }
  const warning = result.oversized ? oversizeMessage(result.source) : undefined;
  return instructionOutput(event, result.text, warning);
}

function instructionOutput(
  event: InstructionEvent,
  additionalContext: string,
  systemMessage?: string,
): InstructionHookPayload {
  return {
    hookSpecificOutput: { hookEventName: event, additionalContext },
    ...(systemMessage ? { systemMessage } : {}),
  };
}

function failure(error: unknown): InstructionHookPayload {
  return {
    systemMessage: `${FRAMEWORK_NAME}: companion instructions hook failed: ${errorMessage(error)}`,
  };
}

/**
 * Its own hook output, apart from the Agent Guidance's: Claude Code caps each hook output at
 * 10,000 characters. A missing `AGENTS.md` is stated as a fact, never as an instruction to stop:
 * a `SessionStart` hook cannot block, and a pause would stall a `-p` or SDK session.
 */
export function instructionHookPayload(
  call: InstructionHookCall,
  deps: InstructionHookDeps = {},
): InstructionHookPayload | null {
  try {
    return evaluate(call, normalizeInput(call.input), deps);
  } catch (error) {
    return failure(error);
  }
}

/** Plugin-shim entry; exits zero even when reading its input fails. */
export function run(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runHook(
    (input) =>
      hookOutcome(
        instructionHookPayload({
          env: process.env,
          cwd: process.cwd(),
          projected: argv.includes(PROJECTED_FLAG),
          input,
        }),
      ),
    (error) => hookOutcome(failure(error)),
  );
}
