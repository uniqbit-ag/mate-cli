import { getActiveDistribution } from "../distribution";
import { FRAMEWORK_NAME } from "../framework";
import {
  enforceUpdateIfRequired,
  scheduleBackgroundCheck,
  showUpdateBannerIfAvailable,
  UpdateStateStore,
} from "../lib/update-checker";
import { runArtifactCommand } from "./commands/artifact/artifact";
import { runCapCommand } from "./commands/cap";
import { runCompanionCommand } from "./commands/companion/companion";
import { runHubCommand } from "./commands/companion/hub";
import { runConfigCommand } from "./commands/config";
import { runDoctorCommand } from "./commands/doctor";
import { runFrictionCommand } from "./commands/friction";
import { runLaunchClaudeCommand } from "./commands/launch/claude";
import { runLaunchOpenCodeCommand } from "./commands/launch/opencode";
import { runLaunchAgyCommand } from "./commands/launch/agy";
import { runLaunchPiCommand } from "./commands/launch/pi";
import { runPluginCommand } from "./commands/plugin/plugin";
import { runReportCommand } from "./commands/report";
import { runSessionContextCommand } from "./commands/session/context";
import { runSessionCommand } from "./commands/session/prepare";
import { parseStudioServeArgs, runStudioCommand } from "./commands/studio";
import { runTriageCommand } from "./commands/triage";
import { runUpdateCommand } from "./commands/update";
import { runUnwrapCommand } from "./commands/unwrap";
import { runVscodeCommand } from "./commands/vscode/setup";
import { parseWrapArgs, runWrapCommand } from "./commands/wrap";
import { runWorkingCommand } from "./commands/working/working";
import { runWorkflowCommand } from "./commands/workflow/workflow";
import { isFrozenPluginInstall, runInstallCommand } from "./commands/install";
import { parseDirectLaunchArgs } from "./commands/launch/shared";
import {
  inspectInstallPreflight,
  isRepairableInstallPreflight,
  repairInstallState,
} from "../lib/install";
import { resolveRootContext } from "../lib/orchestrator/root-context";
import {
  ensureUnambiguousCompanion,
  takeCompanionFlag,
  type CompanionSelectionOptions,
} from "./commands/shared/companion-selection";
import { ensureRuntimeDirectory, refreshRuntimeDirectory } from "../lib/runtime-directory-refresh";
import { hydrateDynamicPlugins } from "../tools/setup/dynamic-plugins/hydrate";
import { findPluginCliCommand } from "./plugin-commands";
import { findServiceCommand } from "../tools/setup/service-registry";
import { usage } from "./usage";

export interface GateNeeds {
  /** Block the command while an enforced update is pending. */
  updateGuard?: boolean;
  /** Block the command when the current directory resolves to a hub root. */
  notHubRoot?: boolean;
  /** Block the command when the current directory resolves to a companion root. */
  notCompanionRoot?: boolean;
  /**
   * Require an unambiguous companion (selection wizard on ambiguity) before
   * dispatch. Options select a companion explicitly or force the wizard past a
   * recorded answer.
   */
  companion?: boolean | CompanionSelectionOptions;
  /** Require a complete installation (install preflight) before dispatch. */
  install?: boolean;
}

export interface MainDeps {
  ensureUnambiguousCompanion: typeof ensureUnambiguousCompanion;
  inspectInstallPreflight: typeof inspectInstallPreflight;
  repairInstallState?: typeof repairInstallState;
  hydrateDynamicPlugins: typeof hydrateDynamicPlugins;
  resolveRootContext: typeof resolveRootContext;
  refreshRuntimeDirectory?: typeof refreshRuntimeDirectory;
}

const mainDeps: MainDeps = {
  ensureUnambiguousCompanion,
  inspectInstallPreflight,
  repairInstallState,
  hydrateDynamicPlugins,
  resolveRootContext,
  refreshRuntimeDirectory,
};

function printPreflightErrorDocument(message: string): void {
  console.log(
    JSON.stringify({ kind: "error", version: 1, error: { code: "PREFLIGHT_FAILED", message } }),
  );
}

/**
 * Built-in commands whose `--help` or `-h` main answers with the usage before any gate.
 * `workflow` and `plugin install` print their own usage, `cap` its plugin's, and `claude` and
 * `opencode` pass it to the agent.
 */
const MAIN_ANSWERS_HELP = new Set([
  "install",
  "plugin",
  "artifact",
  "companion",
  "hub",
  "report",
  "studio",
  "config",
  "doctor",
  "friction",
  "update",
  "working",
  "wrap",
  "session",
  "vscode",
  "unwrap",
  "triage",
]);

/** True when `args` ask for help before a `--`, which passes what follows on untouched. */
function asksForHelp(command: string, args: readonly string[]): boolean {
  if (command === "cap") return args[0] === "--help" || args[0] === "-h";
  if (!MAIN_ANSWERS_HELP.has(command) || (command === "plugin" && args[0] === "install")) {
    return false;
  }
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some((arg) => arg === "--help" || arg === "-h");
}

const FRICTION_GATE_NEEDS = new Map<string | undefined, GateNeeds>([
  ["list", { updateGuard: true, companion: true, install: true }],
  ["report", { companion: true }],
]);

export async function main(argv = process.argv, deps: MainDeps = mainDeps): Promise<void> {
  const [, , command, subcommand, ...rest] = argv;
  const helpRequest = command !== undefined && asksForHelp(command, argv.slice(3));

  /**
   * A Claude plugin asks this on every mention of a plain session. It changes
   * nothing and prints only its answer, so it skips the runtime refresh,
   * plugin loading, the update checks and every gate.
   */
  if (command === "session" && subcommand === "context" && !helpRequest) {
    await runSessionContextCommand(rest);
    return;
  }

  if (command === "triage" && !helpRequest) {
    await runTriageCommand(argv.slice(3));
    return;
  }

  // Help needs no runtime paths, so a failed refresh only warns, as for `mate help`.
  if (
    !(await ensureRuntimeDirectory(helpRequest ? "help" : command, deps.refreshRuntimeDirectory))
  ) {
    process.exitCode = 1;
    return;
  }

  if (command === "-v" || command === "--version") {
    console.log(getActiveDistribution().config.version);
    return;
  }

  // Dynamic plugins register before cap-command detection and before help
  // text is printed, so their commands route like compiled-in ones
  // (including MCP servers whose command is their own cap subcommand) and
  // show up in `mate help`. Diagnostics stay on stderr; a missing or
  // ambiguous companion makes this a no-op. A frozen verification ignores
  // local plugins.
  const ignoresLocalPlugins = command === "doctor" && isFrozenPluginInstall(argv);
  // A package registers once per process, so a load here would pin the
  // pre-install version for the install's own sync; both installs load after their plugin step.
  if (!(command === "install" || (command === "plugin" && subcommand === "install"))) {
    const served =
      command === "studio" && subcommand === "serve"
        ? parseStudioServeArgs(rest, process.env)
        : undefined;
    const companionPath =
      served && "launchCompanion" in served ? served.launchCompanion : undefined;
    await deps.hydrateDynamicPlugins({
      includeLocal: !ignoresLocalPlugins,
      ...(companionPath ? { companionPath } : {}),
    });
  }

  if (!command || command === "help" || command === "--help" || command === "-h" || helpRequest) {
    console.log(usage());
    return;
  }

  // Plugin commands (`mate cap <namespace> <command>`) own their stdout (an
  // MCP server speaks JSON-RPC over it), so banners and background chatter
  // are suppressed for them.
  const isPluginCommand =
    command === "cap" && findPluginCliCommand(subcommand, rest[0]) !== undefined;

  // Plugin commands are the only stdout owners: the un-awaited
  // scheduleBackgroundCheck() has been observed to race a large final stdout
  // write against process exit, truncating it.
  const ownsStdout = isPluginCommand;
  const printsJsonContract =
    command === "report" || command === "friction" || command === "workflow";
  const skipsBackgroundCheck = ownsStdout || printsJsonContract;

  // Every dispatch case opens with a gate() call declaring what the command
  // needs before it may run. Declared gates run in fixed order — update
  // enforcement, companion selection, install preflight — and a blocked gate
  // sets the exit code, so callers only need `if (!(await gate(...))) return`.
  let installRepairAttempted = false;
  const gate = async (needs: GateNeeds): Promise<boolean> => {
    if (!ownsStdout) {
      const updateStore = new UpdateStateStore();
      if (!skipsBackgroundCheck) scheduleBackgroundCheck(updateStore);
      if (needs.updateGuard && (await enforceUpdateIfRequired(updateStore))) {
        process.exitCode = 1;
        return false;
      }
      await showUpdateBannerIfAvailable(updateStore);
    }

    if (needs.notHubRoot || needs.notCompanionRoot) {
      const kind = (await deps.resolveRootContext()).kind;
      if (needs.notHubRoot && kind === "hub") {
        console.error(
          `${FRAMEWORK_NAME}: this directory resolves to a companion hub root; companion commands are not available here. Use \`${FRAMEWORK_NAME} hub ...\` to manage the hub.`,
        );
        process.exitCode = 1;
        return false;
      }
      if (needs.notCompanionRoot && kind === "companion") {
        console.error(
          `${FRAMEWORK_NAME}: this directory resolves to a companion root; hub commands are not available here. Run them from a hub root.`,
        );
        process.exitCode = 1;
        return false;
      }
    }

    const companionOptions = typeof needs.companion === "object" ? needs.companion : {};
    if (
      needs.companion &&
      !(await deps.ensureUnambiguousCompanion(process.cwd(), companionOptions))
    ) {
      process.exitCode = 1;
      return false;
    }

    if (needs.install) {
      const preflight = await deps.inspectInstallPreflight();
      if (!preflight.ok) {
        if (!installRepairAttempted && isRepairableInstallPreflight(preflight)) {
          installRepairAttempted = true;
          try {
            await (deps.repairInstallState ?? repairInstallState)(preflight.plan!);
            process.stderr.write(`${FRAMEWORK_NAME}: repaired installation state; continuing.\n`);
            if ((await deps.inspectInstallPreflight()).ok) return true;
          } catch {}
        }
        console.error(`${FRAMEWORK_NAME}: ${preflight.reason ?? "installation is incomplete"}`);
        console.error(`Run \`${FRAMEWORK_NAME} install\` before continuing.`);
        process.exitCode = 1;
        return false;
      }
    }

    return true;
  };

  switch (command) {
    case "install":
      // Builds a companion-scoped context, so it needs an unambiguous
      // companion — but must stay runnable when installation is incomplete.
      if (!(await gate({ companion: true }))) return;
      await runInstallCommand(argv.slice(3));
      return;
    case "plugin":
      // Declares into framework.yaml and installs on the spot, so it needs
      // the same gating as `install` — an unambiguous companion (hubs pass
      // trivially), but must stay runnable when installation is otherwise
      // incomplete.
      if (!(await gate({ companion: true }))) return;
      await runPluginCommand(subcommand, rest);
      return;
    case "artifact":
    case "workflow": {
      const taken = takeCompanionFlag(argv.slice(3));
      if ("error" in taken) {
        console.error(`${FRAMEWORK_NAME}: ${taken.error}`);
        process.exitCode = 1;
        return;
      }
      const [sub, ...subArgs] = taken.args;
      const companion = taken.companion
        ? { companion: taken.companion, sessionRepository: true }
        : true;
      const runByTurnHooks = command === "workflow" && sub === "next";
      if (!(await gate({ updateGuard: !runByTurnHooks, companion, install: true }))) return;
      await (command === "artifact" ? runArtifactCommand : runWorkflowCommand)(sub, subArgs);
      return;
    }
    case "companion":
      switch (subcommand) {
        // setup/link are recovery paths and must never be gated on the
        // state they exist to repair — but hubs are never companions.
        case "setup":
        case "link":
          if (!(await gate({ notHubRoot: true }))) return;
          break;
        // Registration names its target explicitly, so it needs no companion
        // context and no root classification of the current directory.
        case "register":
        // Preparation names its bundle and its target explicitly, and runs
        // before a companion is usable at all.
        case "prepare":
          if (!(await gate({ updateGuard: true }))) return;
          break;
        // open lists every Linked Companion itself instead of selecting one.
        case "open":
          if (!(await gate({ updateGuard: true, notHubRoot: true }))) return;
          break;
        // tui/sync/update consume a companion context.
        case "tui":
        case "sync":
        case "update":
          if (!(await gate({ updateGuard: true, notHubRoot: true, companion: true }))) return;
          break;
        // list and unknown subcommands (which fail inside the command).
        default:
          if (!(await gate({ updateGuard: true, notHubRoot: true }))) return;
      }
      await runCompanionCommand(subcommand, rest);
      return;
    case "hub":
      // Hubs are never companions: hub commands are blocked in companion roots.
      if (!(await gate({ updateGuard: true, notCompanionRoot: true }))) return;
      await runHubCommand(subcommand ? [subcommand, ...rest] : []);
      return;
    case "claude":
      if (
        !(await gate({
          updateGuard: true,
          companion:
            parseDirectLaunchArgs(argv.slice(3)).scope === "companion"
              ? { persistSelection: false }
              : true,
          install: true,
        }))
      )
        return;
      await runLaunchClaudeCommand(argv.slice(3), { directPassthrough: true });
      return;
    case "opencode":
      if (
        !(await gate({
          updateGuard: true,
          companion:
            parseDirectLaunchArgs(argv.slice(3)).scope === "companion"
              ? { persistSelection: false }
              : true,
          install: true,
        }))
      )
        return;
      await runLaunchOpenCodeCommand(argv.slice(3), { directPassthrough: true });
      return;
    case "pi":
      if (
        !(await gate({
          updateGuard: true,
          companion:
            parseDirectLaunchArgs(argv.slice(3)).scope === "companion"
              ? { persistSelection: false }
              : true,
          install: true,
        }))
      )
        return;
      await runLaunchPiCommand(argv.slice(3), { directPassthrough: true });
      return;
    case "agy":
      if (
        !(await gate({
          updateGuard: true,
          companion:
            parseDirectLaunchArgs(argv.slice(3)).scope === "companion"
              ? { persistSelection: false }
              : true,
          install: true,
        }))
      )
        return;
      await runLaunchAgyCommand(argv.slice(3), { directPassthrough: true });
      return;
    case "report":
      if (!(await gate({ updateGuard: true, install: true }))) {
        printPreflightErrorDocument(
          "Mate must be updated or installed before reporting; see stderr",
        );
        return;
      }
      await runReportCommand(argv.slice(3));
      return;
    case "studio":
      /**
       * Serves the machine-wide inventory without companion context, so it
       * stays runnable from any directory. Writes remain opt-in.
       */
      if (!(await gate({ updateGuard: true }))) return;
      await runStudioCommand(argv.slice(3));
      return;
    case "config":
      if (!(await gate({ updateGuard: true }))) return;
      await runConfigCommand(argv.slice(3));
      return;
    case "doctor":
      if (!(await gate({}))) return;
      await runDoctorCommand(argv.slice(3));
      return;
    case "friction": {
      if (!(await gate(FRICTION_GATE_NEEDS.get(subcommand) ?? {}))) {
        if (rest.includes("--json")) {
          printPreflightErrorDocument(
            "Mate must be updated, installed or given one companion; see stderr",
          );
        }
        return;
      }
      await runFrictionCommand(subcommand, rest);
      return;
    }
    case "cap":
      if (!(await gate({ updateGuard: true, companion: true, install: true }))) return;
      await runCapCommand(subcommand, rest);
      return;
    case "update":
      if (!(await gate({}))) return;
      await runUpdateCommand(argv.slice(3));
      return;
    case "working":
      if (!(await gate({}))) return;
      await runWorkingCommand(subcommand, rest);
      return;
    case "wrap": {
      // Recording the answer is the point, so a recorded one must not suppress
      // the wizard; a bad flag is reported without prompting first.
      const wrapArgs = argv.slice(3);
      const parsedWrap = parseWrapArgs(wrapArgs);
      if ("error" in parsedWrap) {
        await runWrapCommand(wrapArgs);
        return;
      }
      const needs = { ignoreProjection: true, companion: parsedWrap.companion };
      if (!(await gate({ updateGuard: true, companion: needs, install: true }))) return;
      await runWrapCommand(wrapArgs);
      return;
    }
    case "session":
      /**
       * Spawned by the OpenCode plugin for a bare session and by editor plugins
       * for the session registry: no update prompt, no companion picker, no
       * install repair may block it.
       */
      if (!(await gate({}))) return;
      await runSessionCommand(subcommand, rest);
      return;
    case "vscode":
      // Installs an editor extension: needs no companion, repository, or installation.
      if (!(await gate({}))) return;
      await runVscodeCommand(subcommand, rest);
      return;
    case "unwrap":
      // A recovery path: it withdraws what a wrap placed, so it must never be
      // gated on a companion or an installation it does not consult.
      if (!(await gate({}))) return;
      await runUnwrapCommand(argv.slice(3));
      return;
    default: {
      // A service's own command, e.g. a daemon started by its supervisor: no
      // companion, no installation, no prompt may block it.
      const serviceCommand = findServiceCommand(command);
      if (serviceCommand) {
        if (!(await gate({}))) return;
        await serviceCommand.run(argv.slice(3));
        return;
      }
      // Unknown commands fail fast: no case matched, so no gate ever ran.
      console.error(`Unknown command: ${command}`);
      console.error(usage());
      process.exitCode = 1;
    }
  }
}
