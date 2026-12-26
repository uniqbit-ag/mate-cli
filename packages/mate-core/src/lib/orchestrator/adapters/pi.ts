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

const MIN_PI_VERSION = [1, 7, 0] as const;

export type PiVersionProbe = VersionProbe;

const probePiVersion: PiVersionProbe = probeBinary("pi");

export class PiAdapter extends LaunchAdapter {
  readonly toolName = "pi";
  readonly interactive = true;

  constructor(private readonly probeVersion: PiVersionProbe = probePiVersion) {
    super();
  }

  launchFailure(prepared: PrepareResult): unknown {
    return prepared.repositoryId
      ? new LaunchPreflightError(prepareFailure(prepared))
      : super.launchFailure(prepared);
  }

  /** The extension carries rules, skills and guards; pi has no config channel for them. */
  buildArgs(_context: AdapterContext, args: string[]): string[] {
    return ["-e", runtimePiExtensionEntry(), ...args];
  }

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
