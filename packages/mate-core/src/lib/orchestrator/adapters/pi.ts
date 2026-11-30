import { spawnSync } from "node:child_process";

import { MATE_ENV } from "../../../runtime/env";
import type { MateGuidanceFile } from "../../../runtime/guidance";
import { resolveSecretPolicy } from "../../../runtime/policy";
import { runtimePiExtensionEntry } from "../../../runtime/runtime-directory";
import { validatePiExtensionAssets } from "../../package-paths";
import { buildOpenCodeGuidance } from "../opencode-guidance";
import { LaunchPreflightError } from "../types";
import type { PrepareResult } from "../session-prepare";
import { type AdapterContext, LaunchAdapter, prepareFailure } from "./base";

/** The extension API the Mate extension is written against first shipped in this pi release. */
const MIN_PI_VERSION = [1, 4, 0] as const;
const MIN_PI_VERSION_TEXT = MIN_PI_VERSION.join(".");

/** Raw `pi --version` output, or `undefined` when the binary cannot run. */
export type PiVersionProbe = () => string | undefined;

const probePiVersion: PiVersionProbe = () => {
  const result = spawnSync("pi", ["--version"], { encoding: "utf8", timeout: 10_000 });
  return result.status === 0 ? `${result.stdout}${result.stderr}`.trim() : undefined;
};

function parsePiVersion(output: string | undefined): number[] | undefined {
  const match = output?.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : undefined;
}

function isSupported(version: number[]): boolean {
  for (const [index, minimum] of MIN_PI_VERSION.entries()) {
    const part = version[index] ?? 0;
    if (part !== minimum) return part > minimum;
  }
  return true;
}

export class PiAdapter extends LaunchAdapter {
  readonly toolName = "pi";
  readonly interactive = true;

  constructor(private readonly probeVersion: PiVersionProbe = probePiVersion) {
    super();
  }

  /** A prepared repository reports its failure as one summary, as OpenCode's does. */
  launchFailure(prepared: PrepareResult): unknown {
    return prepared.repositoryId
      ? new LaunchPreflightError(prepareFailure(prepared))
      : super.launchFailure(prepared);
  }

  /** The extension carries rules, skills and guards; pi has no config channel for them. */
  buildArgs(_context: AdapterContext, args: string[]): string[] {
    return ["-e", runtimePiExtensionEntry(), ...args];
  }

  /**
   * Built fresh per launch from the live capability config and always set, so a
   * value inherited from an outer Mate session never leaks in. The extension
   * masks it again in every shell pi spawns.
   */
  extendEnvironment(context: AdapterContext): NodeJS.ProcessEnv {
    return { [MATE_ENV.guidanceJson]: JSON.stringify(this.buildGuidance(context)) };
  }

  private buildGuidance(context: AdapterContext): MateGuidanceFile {
    return buildOpenCodeGuidance(context.capabilities, {
      companionScoped: !context.repository,
      secretGuardrails: resolveSecretPolicy(context.companionPath).guardrails,
    });
  }

  async validateLaunch(_context: AdapterContext): Promise<void> {
    this.validatePiVersion();
    try {
      validatePiExtensionAssets();
    } catch (error) {
      throw new LaunchPreflightError((error as Error).message);
    }
  }

  private validatePiVersion(): void {
    const output = this.probeVersion();
    const version = parsePiVersion(output);
    if (version && isSupported(version)) return;
    throw new LaunchPreflightError(
      [
        output === undefined
          ? "pi is not installed or `pi --version` failed."
          : `pi ${output} is not supported.`,
        `Mate requires pi ${MIN_PI_VERSION_TEXT} or newer. Upgrade pi and retry.`,
      ].join("\n"),
    );
  }
}
