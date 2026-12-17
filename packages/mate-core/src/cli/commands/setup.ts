import path from "node:path";

import type { CapabilityConfig, TicketFormat } from "../../lib/orchestrator/types";
import { FRAMEWORK_NAME } from "../../framework";
import { ConfigStore, defaultConfig } from "../../lib/orchestrator/config-store";
import { executeSetup } from "../../tools/setup";
import {
  withoutRetiredCapabilities,
  withoutRetiredPackageManagers,
} from "../../tools/setup/retired-capabilities";
import { createStartupProgress } from "../../lib/components/startup-progress";
import {
  inspectSetupPreflight,
  looksLikeWorkingRepo,
} from "../../lib/orchestrator/setup-preflight";
import {
  getSetupSelectionsFromConfig,
  type GitModeSelection,
  keepCapabilitySettings,
  listSetupCapabilityCompatibilities,
  withTicketSetting,
} from "../../lib/orchestrator/setup-compatibilities";
import { confirm } from "../confirm";
import { selectCompanion } from "../companion-selector";
import { selectSetupCompatibilities } from "../setup-selector";
import { facts, success, suggestions, type Fact } from "../output";
import { print } from "../print";
import { type Options, readOptions } from "../options";
import { frameworkConfigPath } from "../../runtime/framework";

interface SetupCommandDependencies {
  confirm?: typeof confirm;
  inspectSetupPreflight?: typeof inspectSetupPreflight;
  looksLikeWorkingRepo?: typeof looksLikeWorkingRepo;
  selectCompanion?: typeof selectCompanion;
  selectSetupCompatibilities?: typeof selectSetupCompatibilities;
  executeSetup?: typeof executeSetup;
  createProgress?: typeof createStartupProgress;
}

export const setupCommandDeps = {
  runSetupCommandWithDeps: (argv: string[]) => runSetupCommandWithDeps(argv),
};

/**
 * @command mate companion setup
 * @description Entry point for `mate companion setup`. Delegates to
 * {@link runSetupCommandWithDeps} through the `setupCommandDeps` indirection so
 * tests can inject fake dependencies without mocking module imports.
 */
export async function runSetupCommand(argv: string[]): Promise<void> {
  return setupCommandDeps.runSetupCommandWithDeps(argv);
}

/**
 * @description Drives the `mate companion setup` flow. Detects what kind of directory the
 * command is run in (unrecognized, existing companion, or linked working repo) via
 * {@link inspectSetupPreflight}, prompting to confirm initialization for an
 * unrecognized directory. A linked working repo delegates to its companion —
 * prompting with the companion selector first when multiple companions link the
 * repo — and then runs the exact same flow as running inside that companion.
 * Resolves agent/package-manager/capability selections either from CLI flags
 * (non-interactive) or from the interactive `selectSetupCompatibilities` picker,
 * seeded from the existing config when one exists. Writes the resulting config
 * via `setup.execute` and prints a summary table of allowed agents, package managers,
 * and capabilities.
 * @flags
 * - `--allowed-agent <agent>` — repeatable; parsed via `parseAllowedAgents`.
 * - `--package-manager <name>` — repeatable; parsed via `parsePackageManagers`.
 * - `--capability <name>` — repeatable; parsed via `parseCapabilities`.
 * - `--git-mode <auto|default>` — parsed via `parseGitMode`.
 * - `--ticket <none|jira>` — the openspec capability's ticket setting; needs openspec saved or
 *   selected.
 * @remarks When any flag above is present, the whole selection is treated as
 * explicit and the interactive picker is skipped.
 */
export async function runSetupCommandWithDeps(
  argv: string[],
  deps: SetupCommandDependencies = {},
): Promise<void> {
  const linked = await runSetupFlow(path.resolve(process.cwd()), argv, deps);
  if (linked) return;
  print.info(
    `${suggestions([
      [`${FRAMEWORK_NAME} companion link`, "run it in a repository to connect it"],
    ])}\n`,
  );
}

export async function runSetupFlowAtPath(
  cwd: string,
  deps: SetupCommandDependencies = {},
): Promise<void> {
  await runSetupFlow(path.resolve(cwd), [], deps);
}

interface SetupChoices {
  allowedAgents?: string[];
  packageManagers?: string[];
  capabilities?: CapabilityConfig[];
  gitMode?: GitModeSelection;
  ticket?: TicketFormat;
}

const oneOf = <T extends string>(values: readonly T[], value: string): value is T =>
  (values as readonly string[]).includes(value);

/** What the options choose; a choice without its option is absent. */
function setupChoices(options: Options): SetupChoices | { error: string } {
  const given = (name: string): string[] | undefined =>
    options.has(name) ? options.values(name) : undefined;
  const gitMode = options.value("--git-mode");
  if (gitMode !== undefined && !oneOf(["auto", "default"] as const, gitMode)) {
    return { error: `--git-mode expects auto or default, not ${gitMode}.` };
  }
  const ticket = options.value("--ticket");
  if (ticket !== undefined && !oneOf(["none", "jira"] as const, ticket)) {
    return { error: `--ticket expects none or jira, not ${ticket}.` };
  }
  const known = new Map(
    listSetupCapabilityCompatibilities().map(({ capability }) => [capability.name, capability]),
  );
  return {
    allowedAgents: given("--allowed-agent"),
    packageManagers: given("--package-manager"),
    capabilities: given("--capability")?.map((name) => known.get(name) ?? { name }),
    gitMode,
    ticket,
  };
}

/** Returns whether `cwd` is a Working Repository that is linked already. */
async function runSetupFlow(
  cwd: string,
  argv: string[],
  deps: SetupCommandDependencies = {},
): Promise<boolean> {
  const options = readOptions("companion setup", argv);
  const inspect = deps.inspectSetupPreflight ?? inspectSetupPreflight;
  const checkWorkingRepo = deps.looksLikeWorkingRepo ?? looksLikeWorkingRepo;
  const askConfirm = deps.confirm ?? confirm;
  const chooseCompanion = deps.selectCompanion ?? selectCompanion;
  const selectCompatibilities = deps.selectSetupCompatibilities ?? selectSetupCompatibilities;
  const runExecuteSetup = deps.executeSetup ?? executeSetup;
  const createProgress = deps.createProgress ?? createStartupProgress;

  const preflight = await inspect(cwd);
  if (preflight.kind === "unrecognized") {
    if (await checkWorkingRepo(cwd)) {
      print.warning("this directory looks like a working repository (project files detected).");
      print.note(`Initializing it as a ${FRAMEWORK_NAME} companion here may not be what you want.`);
    }
    const ok = await askConfirm("Initialize this directory as a mate companion repository? [y/N] ");
    if (!ok) {
      print.error("Aborted.");
      process.exit(1);
    }
  }

  // A linked working repo delegates setup to its companion and then follows
  // the exact same flow as running inside that companion directory.
  let targetCwd = cwd;
  if (preflight.kind === "linked-working-repo") {
    let companion = preflight.match;
    const ambiguousMatches = preflight.ambiguousMatches ?? [];
    if (ambiguousMatches.length > 1) {
      // `main` pins the user's choice into MATE_ARTIFACT_PATH via
      // ensureUnambiguousCompanion before commands run; honor that pin so the
      // user is not prompted a second time.
      const pinnedPath = process.env.MATE_ARTIFACT_PATH;
      const pinned = pinnedPath
        ? ambiguousMatches.find(
            (match) => path.resolve(match.companionPath) === path.resolve(pinnedPath),
          )
        : undefined;
      if (pinned) {
        companion = pinned;
      } else {
        const selected = await chooseCompanion(ambiguousMatches);
        if (!selected) {
          print.error("Aborted.");
          process.exit(1);
        }
        companion = selected;
      }
    }
    targetCwd = path.resolve(companion.companionPath);
  }

  const choices = setupChoices(options);
  if ("error" in choices) {
    print.error(choices.error);
    process.exit(1);
  }
  const {
    allowedAgents: flagAllowedAgents,
    packageManagers: flagPackageManagers,
    capabilities: flagCapabilities,
    gitMode: flagGitMode,
    ticket: flagTicket,
  } = choices;
  const hasExplicitSelections =
    flagAllowedAgents !== undefined ||
    flagPackageManagers !== undefined ||
    flagCapabilities !== undefined ||
    flagGitMode !== undefined ||
    flagTicket !== undefined;

  const currentSelections =
    preflight.kind === "unrecognized"
      ? getSetupSelectionsFromConfig(defaultConfig())
      : getSetupSelectionsFromConfig(
          await new ConfigStore(frameworkConfigPath(targetCwd)).loadForSetup(),
        );

  const selections = hasExplicitSelections
    ? {
        allowedAgents: flagAllowedAgents ?? currentSelections.allowedAgents,
        packageManagers: flagPackageManagers ?? currentSelections.packageManagers,
        capabilities: flagCapabilities ?? currentSelections.capabilities,
        git: flagGitMode ?? currentSelections.selectedGitMode,
        selectedGitMode: flagGitMode ?? currentSelections.selectedGitMode,
        selectedTicket: flagTicket ?? currentSelections.selectedTicket,
      }
    : await selectCompatibilities({ initialSelections: currentSelections });

  if (!selections) {
    print.error("Aborted.");
    process.exit(1);
  }
  if (
    flagTicket !== undefined &&
    !selections.capabilities.some((capability) => capability.name === "openspec")
  ) {
    print.error(
      "--ticket configures the openspec capability; save or select openspec (--capability openspec).",
    );
    process.exit(1);
  }

  // Created only now: the wizard and every prompt above must own the terminal.
  const progress = createProgress("Setting up companion");
  let result: Awaited<ReturnType<typeof executeSetup>>;
  try {
    result = await runExecuteSetup(
      {
        allowedAgents: selections.allowedAgents,
        packageManagers: selections.packageManagers,
        // The ticket choice wins over the saved setting `keepCapabilitySettings` restores.
        capabilities: withTicketSetting(
          keepCapabilitySettings(selections.capabilities, currentSelections.capabilities),
          selections.selectedTicket ?? "none",
        ),
        git: selections.selectedGitMode,
      },
      { cwd: targetCwd, progress },
    );
  } finally {
    progress.stop();
  }

  const { config } = result;
  const rows: Fact[] = [];

  rows.push(["allowedAgents", (config.allowedAgents ?? []).join(", ") || "(none)"]);

  const capabilities = withoutRetiredCapabilities(config.capabilities ?? []);
  const packageManagers = withoutRetiredPackageManagers(config.packageManagers ?? ["bun"]);
  rows.push(["packageManagers", packageManagers.join(", ") || "(none)"]);
  rows.push(["capabilities", capabilities.map((c) => c.name).join(", ") || "(none)"]);

  print.info(`\n${success("Companion is set up")}\n${facts(rows)}\n`);
  return preflight.kind === "linked-working-repo";
}
