import { makeLaunchCommand } from "./shared";

/**
 * @command mate agy [-- ...agentArgs]
 * @description Launches Antigravity CLI (`agy`) for the active working repository, or the
 * Companion Repository with `-- --companion`, without an interactive confirmation.
 * @flags
 * - `-- <args>` — arguments forwarded to the launched `agy` process.
 * - `-- --no-git` — skip companion Git synchronization for this launch.
 * - `-- --companion` — launch against the Companion Repository without a Working Repository.
 * - `-- --yes` — accepted as a Mate compatibility no-op; launches are always prompt-free.
 * @remarks When invoked via `directPassthrough` (the top-level `mate agy`
 * alias), all args before `--` are treated as agent args rather than being
 * parsed as launch options.
 */
export const runLaunchAgyCommand = makeLaunchCommand("agy");
