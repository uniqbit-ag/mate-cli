import fs from "node:fs";
import path from "node:path";

import { MATE_ENV } from "./env-names";
import { runtimeDirectoryPath, runtimeWrapperBinPath } from "./runtime-directory";
import { AGENT_RUNTIME_ENV, type AgentRuntime } from "./skill-prefix";
import { umbrellaChildrenBlock } from "./umbrella-children";

/**
 * The pieces of a resolved companion session every agent extension needs to
 * build its prompt text and shell environment. Structurally satisfied by the
 * OpenCode plugin's `CompanionContext`.
 */
export interface CompanionSessionContext {
  frameworkName: string;
  companionPath: string;
  repositoryPath: string;
  repositoryId: string;
  policyJson: string;
  graphifyEnabled: boolean;
  gitAutoModeEnabled: boolean;
  agentsMd: string;
}

/** The guidance payload fields a prompt is built from. */
export interface CompanionGuidanceText {
  companionGuidance: string;
  codebaseExplorationGuidance: string;
}

type LaunchEnvironment = Record<string, string | undefined>;

function prependPathEntry(pathValue: string | undefined, entry: string): string {
  const entries = (pathValue ?? "").split(path.delimiter).filter(Boolean);
  return [entry, ...entries.filter((value) => value !== entry)].join(path.delimiter);
}

/**
 * The launch environment first, then the runtime directory every `mate` run
 * keeps current. `null` when neither exists: guidance naming an unresolved
 * placeholder would send the model to a path that is not there.
 */
export function resolveWrapperBinPath(env: LaunchEnvironment): string | null {
  if (env.MATE_WRAPPER_BIN_PATH) return env.MATE_WRAPPER_BIN_PATH;
  const runtime = runtimeWrapperBinPath();
  return fs.existsSync(runtime) ? runtime : null;
}

export function missingRuntimeDirectoryMessage(): string {
  return `Mate runtime directory ${runtimeDirectoryPath()} is missing; run \`mate\` once to repair it.`;
}

export function materializeCompanionGuidance(
  guidance: string,
  context: CompanionSessionContext,
  wrapperBinPath: string,
): string {
  return guidance
    .replaceAll("$MATE_REPO_PATH", context.repositoryPath)
    .replaceAll("$MATE_ARTIFACT_PATH", context.companionPath)
    .replaceAll("$MATE_WRAPPER_BIN_PATH", wrapperBinPath)
    .replaceAll("$MATE_REPO_ID", context.repositoryId);
}

export function buildSystemPrompt(
  context: CompanionSessionContext,
  guidance: CompanionGuidanceText,
  wrapperBinPath: string,
): string[] {
  const lines = [materializeCompanionGuidance(guidance.companionGuidance, context, wrapperBinPath)];
  const children = context.repositoryPath ? umbrellaChildrenBlock(context.repositoryPath) : "";
  if (children) lines.push("", children);

  if (guidance.codebaseExplorationGuidance.trim()) {
    lines.push("", guidance.codebaseExplorationGuidance);
  }

  if (context.agentsMd.trim()) {
    lines.push("", `<agents.md>${context.agentsMd.trim()}</agents.md>`);
  }

  return lines;
}

/** Session-scoped variables a spawned shell sees; mutates `env` in place. */
export function applyCompanionShellEnv(
  context: CompanionSessionContext,
  env: Record<string, string | undefined>,
  wrapperBinPath: string,
  launchEnv: LaunchEnvironment,
  runtime: Extract<AgentRuntime, "opencode" | "pi">,
): void {
  env.MATE_NAME = context.frameworkName;
  env.MATE_VERSION = launchEnv.MATE_VERSION ?? "unknown";
  env.MATE_ARTIFACT_PATH = context.companionPath;
  env.MATE_WRAPPER_BIN_PATH = wrapperBinPath;
  if (context.repositoryPath) {
    env.MATE_REPO_PATH = context.repositoryPath;
    env.MATE_REPO_ID = context.repositoryId;
  } else {
    delete env.MATE_REPO_PATH;
    delete env.MATE_REPO_ID;
  }
  env.MATE_POLICY_JSON = context.policyJson;
  env.MATE_GRAPHIFY_ENABLED = context.graphifyEnabled ? "1" : "0";
  env.MATE_GIT_AUTO_MODE = context.gitAutoModeEnabled ? "1" : "0";
  // `mate workflow` hand-offs name steps in this runtime's skill syntax.
  env[AGENT_RUNTIME_ENV] = runtime;
  // Another runtime's session id outranks `PI_SESSION_ID` when `mate pi` starts from its shell,
  // which would file `mate workflow done` notes under the outer session. The `CLAUDECODE` and
  // `OPENCODE` markers stay: they keep a pi shell from confirming approvals as a person.
  if (runtime === "pi") {
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.OPENCODE_SESSION_ID;
  }
  /**
   * Session-scoped payload consumed at startup: masked so the multi-KB
   * guidance JSON never leaks into spawned shells (and a nested `mate` launch
   * can never inherit a stale copy).
   */
  env[MATE_ENV.guidanceJson] = "";
  env.PATH = prependPathEntry(process.env.PATH, wrapperBinPath);
}
