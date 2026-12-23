import fs from "node:fs";
import { sessionIdVariables, type ManagedRuntimeId, type SessionIdRuntime } from "./agent-runtimes";
import path from "node:path";

import { wrapperCommand } from "./companion-guidance";
import { MATE_ENV } from "./env-names";
import { runtimeDirectoryPath, runtimeWrapperBinPath } from "./runtime-directory";
import { AGENT_RUNTIME_ENV } from "./skill-prefix";
import { umbrellaChildrenBlock } from "./umbrella-children";

export interface CompanionSessionContext {
  frameworkName: string;
  companionPath: string;
  repositoryPath: string;
  repositoryId: string;
  policyJson: string;
  gitAutoModeEnabled: boolean;
  agentsMd: string;
}

export interface CompanionGuidanceText {
  companionGuidance: string;
  codebaseExplorationGuidance: string;
}

type LaunchEnvironment = Record<string, string | undefined>;

function prependPathEntry(pathValue: string | undefined, entry: string): string {
  const entries = (pathValue ?? "").split(path.delimiter).filter(Boolean);
  return [entry, ...entries.filter((value) => value !== entry)].join(path.delimiter);
}

/** The launch environment first, then the runtime directory; `null` when neither exists. */
export function resolveWrapperBinPath(env: LaunchEnvironment): string | null {
  if (env.MATE_WRAPPER_BIN_PATH) return env.MATE_WRAPPER_BIN_PATH;
  const runtime = runtimeWrapperBinPath();
  return fs.existsSync(runtime) ? runtime : null;
}

export function missingRuntimeDirectoryMessage(): string {
  return `mate runtime directory ${runtimeDirectoryPath()} is missing; run \`mate\` once to repair it.`;
}

export function materializeCompanionGuidance(
  guidance: string,
  context: CompanionSessionContext,
  wrapperBinPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return guidance
    .replaceAll("$MATE_REPO_PATH", context.repositoryPath)
    .replaceAll("$MATE_ARTIFACT_PATH", context.companionPath)
    .replaceAll("$MATE_WRAPPER_BIN_PATH/", wrapperCommand(wrapperBinPath, "", platform))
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

function sessionIdVariablesRankedBefore(runtime: SessionIdRuntime): string[] {
  const variables = sessionIdVariables();
  const rank = variables.findIndex(([, id]) => id === runtime);
  return variables.slice(0, rank).map(([variable]) => variable);
}

/** Session-scoped variables a spawned shell sees; mutates `env` in place. */
export function applyCompanionShellEnv(
  context: CompanionSessionContext,
  env: Record<string, string | undefined>,
  wrapperBinPath: string,
  launchEnv: LaunchEnvironment,
  runtime: ManagedRuntimeId,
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
  env.MATE_GIT_AUTO_MODE = context.gitAutoModeEnabled ? "1" : "0";
  env[AGENT_RUNTIME_ENV] = runtime;
  if (runtime === "pi") {
    for (const variable of sessionIdVariablesRankedBefore("pi")) delete env[variable];
  }
  env[MATE_ENV.guidanceJson] = "";
  env.PATH = prependPathEntry(process.env.PATH, wrapperBinPath);
}
