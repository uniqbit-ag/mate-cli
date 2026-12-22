import path from "node:path";

import { executableInvocation } from "../runtime/session-prepare-runner";
import { npmShimTarget, type ShimTarget } from "../runtime/windows-command-shim";
import { resolveCommandOnPath } from "./fs-utils";

/**
 * How to start the command `command` without a shell: as named outside Windows; on Windows
 * resolved on `pathValue` through `PATHEXT` first, so an npm command shim is started directly.
 */
export function commandInvocation(
  command: string,
  args: readonly string[],
  pathValue: string,
  platform: NodeJS.Platform = process.platform,
  shimTarget: (shim: string) => ShimTarget | null = npmShimTarget,
): { command: string; args: string[]; verbatim: boolean } {
  if (platform !== "win32") return { command, args: [...args], verbatim: false };
  const binary = path.win32.isAbsolute(command)
    ? command
    : resolveCommandOnPath(command, pathValue, { platform });
  if (!binary) return { command, args: [...args], verbatim: false };
  return executableInvocation(binary, args, platform, shimTarget, {
    ...process.env,
    PATH: pathValue,
  });
}
