import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { workflowTicketFormat } from "../../lib/delivery/branches";
import { ConfigStore, defaultConfig } from "../../lib/orchestrator/config-store";
import { readWorkflow, WORKFLOW_FILE } from "../../lib/workflow/declaration";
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
  keepCapabilitySettings,
  withTicketSetting,
} from "../../lib/orchestrator/setup-compatibilities";
import { confirm } from "../confirm";
import { selectCompanion } from "../companion-selector";
import { selectSetupCompatibilities } from "../setup-selector";
import {
  parseAllowedAgents,
  parseCapabilities,
  parseGitMode,
  parseFlags,
  parsePackageManagers,
  parseTicket,
} from "../parse-flags";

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
  return runSetupFlow(path.resolve(process.cwd()), argv, deps);
}

export async function runSetupFlowAtPath(
  cwd: string,
  deps: SetupCommandDependencies = {},
): Promise<void> {
  return runSetupFlow(path.resolve(cwd), [], deps);
}

async function runSetupFlow(
  cwd: string,
  argv: string[],
  deps: SetupCommandDependencies = {},
): Promise<void> {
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
      process.stderr.write(
        `Warning: this directory looks like a working repository (project files detected).\n` +
          `Initializing it as a ${FRAMEWORK_NAME} companion here may not be what you want.\n`,
      );
    }
    const ok = await askConfirm("Initialize this directory as a Mate companion repository? [y/N] ");
    if (!ok) {
      process.stderr.write("Aborted.\n");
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
          process.stderr.write("Aborted.\n");
          process.exit(1);
        }
        companion = selected;
      }
    }
    targetCwd = path.resolve(companion.companionPath);
  }

  const flags = parseFlags(argv);
  const flagAllowedAgents = parseAllowedAgents(flags);
  const flagPackageManagers = parsePackageManagers(flags);
  const flagCapabilities = parseCapabilities(flags);
  const flagGitMode = parseGitMode(flags);
  const flagTicket = parseTicket(flags);
  if (typeof flagTicket === "object") {
    process.stderr.write(`mate: --ticket expects none or jira, not ${flagTicket.invalid}.\n`);
    process.exit(1);
  }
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
          await new ConfigStore(
            path.join(targetCwd, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
          ).loadForSetup(),
        );

  // A workflow's branch.ticket overrides the capability's `ticket`, so setup cannot change it.
  const savedTicket = currentSelections.selectedTicket;
  const declaredTicket =
    preflight.kind === "unrecognized" ? undefined : workflowTicketFormat(readWorkflow(targetCwd));
  if (declaredTicket !== undefined) {
    if (flagTicket !== undefined && flagTicket !== declaredTicket) {
      process.stderr.write(
        `mate: ${WORKFLOW_FILE} sets branch.ticket: ${declaredTicket}, which --ticket cannot override; change branch.ticket there.\n`,
      );
      process.exit(1);
    }
    currentSelections.selectedTicket = declaredTicket;
  }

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
    process.stderr.write("Aborted.\n");
    process.exit(1);
  }
  if (
    flagTicket !== undefined &&
    !selections.capabilities.some((capability) => capability.name === "openspec")
  ) {
    process.stderr.write(
      "mate: --ticket configures the openspec capability; save or select openspec (--capability openspec).\n",
    );
    process.exit(1);
  }

  let ticket = selections.selectedTicket ?? "none";
  if (declaredTicket !== undefined) {
    if (ticket !== declaredTicket) {
      process.stderr.write(
        `mate: tickets ${ticket} is not saved: ${WORKFLOW_FILE} sets branch.ticket: ${declaredTicket}; change it there.\n`,
      );
    }
    ticket = savedTicket ?? "none";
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
          ticket,
        ),
        git: selections.selectedGitMode,
      },
      { cwd: targetCwd, progress },
    );
  } finally {
    progress.stop();
  }

  const { config } = result;
  const rows: [string, string][] = [];

  rows.push(["allowedAgents", (config.allowedAgents ?? []).join(", ") || "(none)"]);

  const capabilities = withoutRetiredCapabilities(config.capabilities ?? []);
  const packageManagers = withoutRetiredPackageManagers(config.packageManagers ?? ["bun"]);
  rows.push(["packageManagers", packageManagers.join(", ") || "(none)"]);
  rows.push(["capabilities", capabilities.map((c) => c.name).join(", ") || "(none)"]);

  const keyWidth = Math.max(...rows.map(([k]) => k.length));
  console.log();
  for (const [key, value] of rows) {
    console.log(`  ${key.padEnd(keyWidth)}  ${value}`);
  }
  console.log();
}
