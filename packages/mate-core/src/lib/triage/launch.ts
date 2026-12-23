import { spawn, spawnSync } from "node:child_process";

import { runtimesWith, type RuntimeWith } from "../../runtime/agent-runtimes";
import { executableInvocation, invocationEnv } from "../../runtime/session-prepare-runner";
import { withoutCurrentFolderGuard } from "../../runtime/windows-programs";
import { resolveCommandOnPath } from "../../tools/setup/utils";
import { withoutMateWrapperDirs } from "../package-paths";

export const TRIAGE_AGENTS = runtimesWith("triage");
export type TriageAgent = RuntimeWith<"triage">;

export const TRIAGE_AGENT_NAMES: Record<TriageAgent, string> = {
  claude: "Claude Code",
  opencode: "OpenCode",
};

export interface FoundAgent {
  agent: TriageAgent;
  binary: string;
  /** First line of `--version`, or null when it fails. */
  version: string | null;
}

function probeVersion(binary: string): string | null {
  let invocation: ReturnType<typeof executableInvocation>;
  try {
    invocation = executableInvocation(binary, ["--version"]);
  } catch {
    return null;
  }
  const result = spawnSync(invocation.command, invocation.args, {
    env: invocationEnv(invocation, process.env),
    encoding: "utf8",
    timeout: 5_000,
    windowsVerbatimArguments: invocation.verbatim,
  });
  if (result.status !== 0) return null;
  return result.stdout.trim().split("\n")[0]?.trim() || null;
}

export function findAgents(pathValue: string): FoundAgent[] {
  const searchPath = withoutMateWrapperDirs(pathValue);
  return TRIAGE_AGENTS.flatMap((agent) => {
    const binary = resolveCommandOnPath(agent, searchPath);
    return binary ? [{ agent, binary, version: probeVersion(binary) }] : [];
  });
}

/** Verified against Claude Code 2.1 (`claude [prompt]`) and OpenCode 2.2 (`opencode --prompt`). */
const AGENT_ARGS: Record<TriageAgent, (prompt: string) => string[]> = {
  claude: (prompt) => [prompt],
  opencode: (prompt) => ["--prompt", prompt],
};

function agentArgs(agent: TriageAgent, prompt: string): string[] {
  return AGENT_ARGS[agent](prompt);
}

/** Starts the agent's own CLI, never a Mate launch. */
export function launchAgent(
  options: Pick<FoundAgent, "agent" | "binary"> & { sessionDir: string; prompt: string },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const invocation = executableInvocation(
      options.binary,
      agentArgs(options.agent, options.prompt),
    );
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.sessionDir,
      env: invocationEnv(invocation, withoutCurrentFolderGuard(process.env)),
      stdio: "inherit",
      windowsVerbatimArguments: invocation.verbatim,
    });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
