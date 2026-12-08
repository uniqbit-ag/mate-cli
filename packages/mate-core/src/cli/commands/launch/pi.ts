import { makeLaunchCommand } from "./shared";

/**
 * @command mate pi [-- ...agentArgs]
 * @description Launches pi for the active working repository, or the
 * Companion Repository with `-- --companion`, without an interactive confirmation.
 * @flags
 * - `-- <args>` — arguments forwarded to the launched `pi` process.
 * - `-- --no-git` — skip companion Git synchronization for this launch.
 * - `-- --companion` — launch against the Companion Repository without a Working Repository.
 * - `-- --yes` — accepted as a Mate compatibility no-op; launches are always prompt-free.
 * @remarks When invoked via `directPassthrough` (the top-level `mate pi`
 * alias), all args before `--` are treated as agent args rather than being
 * parsed as launch options.
 */
export const runLaunchPiCommand = makeLaunchCommand("pi");
