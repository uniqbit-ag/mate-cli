import { guardLaunchEnvironment } from "../runtime/launch-env-guard";
import { buildProjectedGuidance } from "../runtime/projected-guidance";
import { hookFolder, hookOutcome, runHook, type HookEnv, type HookOutcome } from "./hook-io";

/**
 * Claude Code has no settings key for `--append-system-prompt`, so a settings-declared
 * `SessionStart` hook delivers the guidance as `additionalContext`. Emits nothing when no
 * companion resolves.
 */
export function buildSessionGuidance(env: HookEnv, cwd: string = process.cwd()): HookOutcome {
  const guidance = buildProjectedGuidance(env, cwd);
  if (!guidance) return hookOutcome(null);

  return hookOutcome({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: guidance,
    },
  });
}

/** Plugin-shim entry; emits nothing when it fails, as when no companion resolves. */
export function run(): Promise<number> {
  guardLaunchEnvironment(process.env, process.cwd());
  return runHook(
    (input) => buildSessionGuidance(process.env, hookFolder(input, process.env, process.cwd())),
    () => hookOutcome(null),
  );
}
