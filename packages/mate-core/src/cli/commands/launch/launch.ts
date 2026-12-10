import type { ManagedRuntimeId } from "../../../runtime/agent-runtimes";
import { makeLaunchCommand } from "./shared";

/**
 * @command mate <runtime> [-- ...agentArgs]
 * @description Launches a managed Agent Runtime (`claude`, `opencode`, `pi`, `agy`; see the
 * registry) for the active working repository, or the Companion Repository with
 * `-- --companion`, without an interactive confirmation.
 * @flags
 * - `-- <args>` — arguments forwarded to the launched runtime process.
 * - `-- --no-git` — skip companion Git synchronization for this launch.
 * - `-- --companion` — launch against the Companion Repository without a Working Repository.
 * - `-- --yes` — accepted as a Mate compatibility no-op; launches are always prompt-free.
 * - `-- --prepare-only` — prepare and index, then stop without launching; meant for Workset
 *   sessions of `mate claude`.
 * - `-- --prepared` — launch without progress, notices or indexing, after `--prepare-only` ran;
 *   meant for Workset sessions of `mate claude`.
 * @remarks Invoked via `directPassthrough` (the top-level `mate <runtime>`), all args before `--`
 * are agent args rather than launch options.
 */
export function runLaunchCommand(
  runtime: ManagedRuntimeId,
  args: string[],
  options: { directPassthrough?: boolean } = {},
): Promise<void> {
  return makeLaunchCommand(runtime)(args, options);
}
