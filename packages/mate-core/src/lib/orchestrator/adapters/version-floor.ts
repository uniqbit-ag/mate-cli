import { spawnSync } from "node:child_process";

import { LaunchPreflightError } from "../types";

/** Raw `<binary> --version` output, or `undefined` when the binary cannot run. */
export type VersionProbe = () => string | undefined;

export function probeVersion(binary: string): VersionProbe {
  return () => {
    const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000 });
    return result.status === 0 ? `${result.stdout}${result.stderr}`.trim() : undefined;
  };
}

/** The first `major.minor.patch` in a version output. */
function parseVersion(output: string | undefined): number[] | undefined {
  const match = output?.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : undefined;
}

function meetsFloor(version: readonly number[], floor: readonly number[]): boolean {
  for (const [index, minimum] of floor.entries()) {
    const part = version[index] ?? 0;
    if (part !== minimum) return part > minimum;
  }
  return true;
}

/** How a probed binary stands against its floor. */
export type VersionStatus =
  | { status: "ok"; version: string }
  | { status: "missing" }
  | { status: "unsupported"; version: string };

export function versionStatus(output: string | undefined, floor: readonly number[]): VersionStatus {
  if (output === undefined) return { status: "missing" };
  const version = parseVersion(output);
  return version && meetsFloor(version, floor)
    ? { status: "ok", version: version.join(".") }
    : { status: "unsupported", version: version ? version.join(".") : output };
}

/** Refuses a launch whose binary is missing or older than `floor`. */
export function assertVersionFloor(
  name: string,
  output: string | undefined,
  floor: readonly number[],
): void {
  if (versionStatus(output, floor).status === "ok") return;
  throw new LaunchPreflightError(
    [
      output === undefined
        ? `${name} is not installed or \`${name} --version\` failed.`
        : `${name} ${output} is not supported.`,
      `Mate requires ${name} ${floor.join(".")} or newer. Upgrade ${name} and retry.`,
    ].join("\n"),
  );
}
