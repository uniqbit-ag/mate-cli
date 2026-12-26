import semver from "semver";

import type { EngineFloor } from "./engine-floor";
import { FRAMEWORK_NAME } from "./framework";

/**
 * The `engines.mate` range raised to `>=version`, or null when the current
 * range already starts at or above it or does not parse.
 */
export function raisedEngineRange(engines: unknown, version: EngineFloor): string | null {
  const current =
    typeof engines === "object" && engines !== null
      ? (engines as Record<string, unknown>)[FRAMEWORK_NAME]
      : undefined;
  if (typeof current === "string") {
    if (semver.validRange(current) === null) return null;
    const lowest = semver.minVersion(current);
    if (lowest && semver.gte(lowest, version)) return null;
  }
  return `>=${version}`;
}
