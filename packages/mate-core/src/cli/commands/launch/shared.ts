import { FRAMEWORK_NAME } from "../../../framework";
import { FrameworkLauncher } from "../../../lib/orchestrator/launcher";
import {
  LaunchPreflightError,
  RepositoryNotSelectedError,
  ToolNotAllowedError,
  type LaunchScope,
} from "../../../lib/orchestrator/types";
import { createStartupProgress } from "../../../lib/components/startup-progress";
import { ensureUnambiguousCompanion, launchAmbiguityDeps } from "../shared/companion-selection";
import { runIndexCapCommand, type SyncCapDeps } from "../cap/index-cmd";
import type { LaunchTarget } from "../../launch-selector";
import { sandboxAccessWarning } from "./sandbox-preflight";
import { writeJsonStdout } from "../../write-json-stdout";

const STEP_LABELS = {
  sync: "Syncing mate",
  graphify: "Indexing graphify",
  tokensave: "Indexing tokensave",
} as const;

export interface ParsedLaunchArgs {
  agentArgs: string[];
  skipGit?: boolean;
  scope?: LaunchScope;
  /** Only prepare and index, then stop; a Workset session runs this before it attaches. */
  prepareOnly?: boolean;
  /** The preparation ran already: no progress, notices or index, straight to the agent. */
  prepared?: boolean;
}

const MATE_LAUNCH_OPTIONS = new Set([
  "--no-git",
  "--companion",
  "--yes",
  "--prepare-only",
  "--prepared",
]);

function parseMateLaunchArgs(agentArgs: string[]): ParsedLaunchArgs {
  const skipGit = agentArgs.includes("--no-git");
  const companion = agentArgs.includes("--companion");
  const prepareOnly = agentArgs.includes("--prepare-only");
  const prepared = agentArgs.includes("--prepared");

  return {
    agentArgs: agentArgs.filter((arg) => !MATE_LAUNCH_OPTIONS.has(arg)),
    ...(skipGit ? { skipGit: true } : {}),
    ...(companion ? { scope: "companion" as const } : {}),
    ...(prepareOnly ? { prepareOnly: true } : {}),
    ...(prepared ? { prepared: true } : {}),
  };
}

export { ensureUnambiguousCompanion, launchAmbiguityDeps };

export interface LaunchCommandDeps {
  createLauncher: () => Pick<FrameworkLauncher, "prepare">;
  createProgress: typeof createStartupProgress;
  runIndexCapCommand: typeof runIndexCapCommand;
  sandboxWarning: typeof sandboxAccessWarning;
}

export const launchCommandDeps: LaunchCommandDeps = {
  createLauncher: () => new FrameworkLauncher(),
  createProgress: createStartupProgress,
  runIndexCapCommand,
  sandboxWarning: sandboxAccessWarning,
};

export function parseDirectLaunchArgs(argv: string[]): ParsedLaunchArgs {
  const separatorIndex = argv.indexOf("--");
  if (separatorIndex < 0) return { agentArgs: argv };

  const beforeSeparator = argv.slice(0, separatorIndex);
  const afterSeparator = argv.slice(separatorIndex + 1);
  const parsed = parseMateLaunchArgs(afterSeparator);
  return {
    ...parsed,
    agentArgs: [...beforeSeparator, ...parsed.agentArgs],
  };
}

export function parseLaunchArgs(argv: string[]): ParsedLaunchArgs | null {
  const separatorIndex = argv.indexOf("--");
  const optionArgs = separatorIndex >= 0 ? argv.slice(0, separatorIndex) : argv;
  const agentArgs = separatorIndex >= 0 ? argv.slice(separatorIndex + 1) : [];

  for (const arg of optionArgs) {
    process.stderr.write(`${FRAMEWORK_NAME}: unknown launch option: ${arg}\n`);
    process.exitCode = 1;
    return null;
  }

  return parseMateLaunchArgs(agentArgs);
}

/**
 * @description Shared launch execution used by `mate claude`, `mate opencode`,
 * and the direct `mate claude` / `mate opencode` commands: resolves the launch via {@link FrameworkLauncher.prepare},
 * re-syncs capability indexes via `runIndexCapCommand`, then executes, prints the JSON result, and adopts the
 * agent's outcome as the command's exit status (128 + signal for a signalled stop).
 * @remarks Exits non-zero with a targeted message for `ToolNotAllowedError`
 * (repo policy disallows this tool) and `RepositoryNotSelectedError` (no
 * active repo — points the user at `mate companion link`); other errors propagate.
 */
export async function runLaunchToolCommand(
  tool: LaunchTarget,
  args: string[],
  options: {
    skipGit?: boolean;
    scope?: LaunchScope;
    prepareOnly?: boolean;
    prepared?: boolean;
  } = {},
): Promise<void> {
  const interactiveGit = !!(process.stdin.isTTY && process.stdout.isTTY);
  const progress =
    interactiveGit && !options.prepared
      ? launchCommandDeps.createProgress(`Starting ${tool}`)
      : undefined;

  try {
    // Git may ask for credentials and graphify/tokensave write straight to the
    // terminal, so every launch step is a labelled hand-over, never a spinner.
    progress?.handOver("sync", STEP_LABELS.sync);
    // Before prepare: a sandbox that blocks ~/.mate can make a later step throw first.
    if (tool === "pi" && !options.prepareOnly) {
      try {
        const warning = await launchCommandDeps.sandboxWarning();
        if (warning) process.stderr.write(`${warning}\n`);
      } catch {
        // The check is advisory and never blocks a launch.
      }
    }
    const prepared = await launchCommandDeps.createLauncher().prepare({
      tool,
      args,
      // The `--prepare-only` run before it synced already.
      skipGit: options.skipGit || options.prepared,
      scope: options.scope,
      interactiveGit,
      ...(options.prepared ? { quiet: true } : {}),
    });
    progress?.succeed("sync");

    if (options.scope !== "companion" && !options.prepared) {
      const indexSteps: SyncCapDeps = progress
        ? {
            onStepStart: (step) => progress.handOver(step, STEP_LABELS[step]),
            onStepDone: (step, ok) => (ok ? progress.succeed(step) : progress.fail(step)),
          }
        : {
            onStepStart: (step) => process.stdout.write(`${STEP_LABELS[step]}...\n`),
            onStepDone: (step, ok) =>
              process.stdout.write(`${ok ? "✓" : "✗"} ${STEP_LABELS[step]}\n`),
          };
      await launchCommandDeps.runIndexCapCommand([], indexSteps);
    }
    progress?.stop();

    if (options.prepareOnly) {
      // As at an ordinary launch, an index that fails never keeps the agent from starting.
      process.exitCode = 0;
      return;
    }

    const result = await prepared.execute();
    /**
     * The printed result stays useful, but the status is what a supervisor
     * reads: a failed agent must fail the launch.
     */
    await writeJsonStdout(result);
    if (result.exitCode !== 0) process.exitCode = result.exitCode;
  } catch (error) {
    progress?.failCurrent();
    progress?.stop();

    if (error instanceof ToolNotAllowedError) {
      process.stderr.write(
        `${FRAMEWORK_NAME}: \`${tool}\` is disallowed by active repository policy.\n`,
      );
      process.exitCode = 1;
      return;
    }

    if (error instanceof RepositoryNotSelectedError) {
      process.stderr.write(`${error.message}\n`);
      process.stderr.write(`Run \`${FRAMEWORK_NAME} companion link\` first.\n`);
      process.exitCode = 1;
      return;
    }

    if (error instanceof LaunchPreflightError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
      return;
    }

    throw error;
  }
}

/**
 * Builds the `mate <tool>` command handler: parses launch args (direct
 * passthrough or flagged), guards against ambiguous companions, then launches
 * via {@link runLaunchToolCommand} without an interactive confirmation.
 */
export function makeLaunchCommand(tool: LaunchTarget) {
  return async function runLaunchCommand(
    args: string[],
    options: { directPassthrough?: boolean } = {},
  ): Promise<void> {
    const parsed = options.directPassthrough ? parseDirectLaunchArgs(args) : parseLaunchArgs(args);
    if (!parsed) return;

    if (
      !(await ensureUnambiguousCompanion(
        process.cwd(),
        parsed.scope === "companion" ? { persistSelection: false } : {},
      ))
    ) {
      process.exitCode = 1;
      return;
    }

    await runLaunchToolCommand(tool, parsed.agentArgs, {
      skipGit: parsed.skipGit,
      scope: parsed.scope,
      prepareOnly: parsed.prepareOnly,
      prepared: parsed.prepared,
    });
  };
}
