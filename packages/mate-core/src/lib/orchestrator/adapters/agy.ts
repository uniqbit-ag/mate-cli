import fs from "node:fs";

import { runtimeAgyGuardEntry } from "../../../runtime/runtime-directory";
import { AGENT_RUNTIME_ENV } from "../../../runtime/skill-prefix";
import { LaunchPreflightError } from "../types";
import type { PrepareResult } from "../session-prepare";
import { type AdapterContext, LaunchAdapter, prepareFailure } from "./base";
import { assertVersionFloor, probeVersion, type VersionProbe } from "./version-floor";

/** Hooks, `mcp_config.json` and plugin hook variables all predate 1.5.0. */
export const MIN_AGY_VERSION = [1, 5, 0] as const;

export const probeAgyVersion: VersionProbe = probeVersion("agy");

/**
 * Antigravity CLI has no extension API: its rules, skills and hooks are the
 * workspace files the wrap pass projects. The launch adds the companion to the
 * workspace and names the runtime for hand-offs.
 */
export class AgyAdapter extends LaunchAdapter {
  readonly toolName = "agy";
  readonly interactive = true;

  constructor(
    private readonly probe: VersionProbe = probeAgyVersion,
    /** Whether the guard entry the projected hooks run resolves; injectable for tests. */
    private readonly guardEntryExists: () => boolean = () => fs.existsSync(runtimeAgyGuardEntry()),
  ) {
    super();
  }

  /** A prepared repository reports its failure as one summary, as pi's does. */
  launchFailure(prepared: PrepareResult): unknown {
    return prepared.repositoryId
      ? new LaunchPreflightError(prepareFailure(prepared))
      : super.launchFailure(prepared);
  }

  /** A Working-Repository launch adds the companion so artifact writes need no approval. */
  buildArgs(context: AdapterContext, args: string[]): string[] {
    return context.repository ? ["--add-dir", context.companionPath, ...args] : args;
  }

  /** Always set, so a value inherited from an outer runtime's shell never leaks in. */
  extendEnvironment(_context: AdapterContext): NodeJS.ProcessEnv {
    return { [AGENT_RUNTIME_ENV]: "agy" };
  }

  async validateLaunch(_context: AdapterContext): Promise<void> {
    assertVersionFloor("agy", this.probe(), MIN_AGY_VERSION);
    // A dangling entry fails before the shim can deny, leaving agy to decide: refuse instead.
    if (!this.guardEntryExists()) {
      throw new LaunchPreflightError(
        `Mate's Antigravity CLI guard ${runtimeAgyGuardEntry()} is missing. Run \`mate\` once to refresh ~/.mate/runtime/, or reinstall Mate.`,
      );
    }
  }
}
