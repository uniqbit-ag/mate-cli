import { MATE_ENV } from "../../../runtime/env";
import { runtimePiExtensionEntry } from "../../../runtime/runtime-directory";
import { validatePiExtensionAssets } from "../../package-paths";
import { LaunchPreflightError } from "../types";
import type { PrepareResult } from "../session-prepare";
import { type AdapterContext, LaunchAdapter, buildLaunchGuidance, prepareFailure } from "./base";
import {
  assertVersionFloor,
  probeVersion as probeBinary,
  type VersionProbe,
} from "./version-floor";

/** The oldest pi the extension is tested against. */
const MIN_PI_VERSION = [1, 7, 0] as const;

/** Raw `pi --version` output, or `undefined` when the binary cannot run. */
export type PiVersionProbe = VersionProbe;

const probePiVersion: PiVersionProbe = probeBinary("pi");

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
    return { [MATE_ENV.guidanceJson]: JSON.stringify(buildLaunchGuidance(context)) };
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
    assertVersionFloor("pi", this.probeVersion(), MIN_PI_VERSION);
  }
}
