import path from "node:path";

import type { CapabilityConfig, TicketFormat } from "../../lib/orchestrator/types";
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
  type GitModeSelection,
  keepCapabilitySettings,
  listSetupCapabilityCompatibilities,
  savedOpenspecLeftOut,
  withTicketSetting,
} from "../../lib/orchestrator/setup-compatibilities";
import { confirm } from "../confirm";
import { selectCompanion } from "../companion-selector";
import { selectSetupCompatibilities } from "../setup-selector";
import { facts, success, suggestions, type Fact } from "../output";
import { CommandFailure } from "../command-failure";
import { print } from "../print";
import { type Options, readOptions } from "../options";
import { frameworkConfigPath } from "../../runtime/framework";
import { companionChosenAtDispatch } from "./shared/companion-selection";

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

export async function runSetupCommand(argv: string[]): Promise<void> {
  return setupCommandDeps.runSetupCommandWithDeps(argv);
}

/**
 * @command mate companion setup
 * @description Sets up the companion in the current directory; in a linked
 * Working Repository, sets up its companion.
 * @flags
 * - `--allowed-agent <agent>` — repeatable.
 * - `--package-manager <name>` — repeatable.
 * - `--capability <name>` — repeatable; a saved openspec stays when no flag names it.
 * - `--git-mode <auto|default>`
 * - `--ticket <none|jira>` — the openspec capability's ticket setting; needs openspec saved or
 *   selected.
 * @remarks Any flag above skips the interactive picker; an omitted one keeps the saved value.
 */
export async function runSetupCommandWithDeps(
  argv: string[],
  deps: SetupCommandDependencies = {},
): Promise<void> {
  const { cwdIsLinkedWorkingRepo } = await runSetupFlow(path.resolve(process.cwd()), argv, deps);
  if (cwdIsLinkedWorkingRepo) return;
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

interface SetupFlowResult {
  cwdIsLinkedWorkingRepo: boolean;
}

async function runSetupFlow(
  cwd: string,
  argv: string[],
  deps: SetupCommandDependencies = {},
): Promise<SetupFlowResult> {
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
      throw new CommandFailure("Aborted.");
    }
  }

  let targetCwd = cwd;
  if (preflight.kind === "linked-working-repo") {
    let companion = preflight.match;
    const ambiguousMatches = preflight.ambiguousMatches ?? [];
    if (ambiguousMatches.length > 1) {
      const pinnedPath = companionChosenAtDispatch(process.env);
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
          throw new CommandFailure("Aborted.");
        }
        companion = selected;
      }
    }
    targetCwd = path.resolve(companion.companionPath);
  }

  const choices = setupChoices(options);
  if ("error" in choices) {
    throw new CommandFailure(choices.error);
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

  // A workflow's branch.ticket overrides the capability's `ticket`, so setup cannot change it.
  const savedTicket = currentSelections.selectedTicket;
  const declaredTicket =
    preflight.kind === "unrecognized" ? undefined : workflowTicketFormat(readWorkflow(targetCwd));
  if (declaredTicket !== undefined) {
    if (flagTicket !== undefined && flagTicket !== declaredTicket) {
      throw new CommandFailure(
        `${WORKFLOW_FILE} sets branch.ticket: ${declaredTicket}, which --ticket cannot override; change branch.ticket there.`,
      );
    }
    currentSelections.selectedTicket = declaredTicket;
  }

  const keptOpenspec =
    flagCapabilities && savedOpenspecLeftOut(flagCapabilities, currentSelections.capabilities);
  if (keptOpenspec) {
    print.note(
      `Keeping the saved openspec capability. To remove it, run \`${FRAMEWORK_NAME} companion setup\` without options and deselect it.`,
    );
  }

  const selections = hasExplicitSelections
    ? {
        allowedAgents: flagAllowedAgents ?? currentSelections.allowedAgents,
        packageManagers: flagPackageManagers ?? currentSelections.packageManagers,
        capabilities: [
          ...(flagCapabilities ?? currentSelections.capabilities),
          ...(keptOpenspec ? [keptOpenspec] : []),
        ],
        git: flagGitMode ?? currentSelections.selectedGitMode,
        selectedGitMode: flagGitMode ?? currentSelections.selectedGitMode,
        selectedTicket: flagTicket ?? currentSelections.selectedTicket,
      }
    : await selectCompatibilities({ initialSelections: currentSelections });

  if (!selections) {
    throw new CommandFailure("Aborted.");
  }
  if (
    flagTicket !== undefined &&
    !selections.capabilities.some((capability) => capability.name === "openspec")
  ) {
    throw new CommandFailure(
      "--ticket configures the openspec capability; save or select openspec (--capability openspec).",
    );
  }

  let ticket = selections.selectedTicket ?? "none";
  if (declaredTicket !== undefined) {
    if (ticket !== declaredTicket) {
      print.warning(
        `tickets ${ticket} is not saved: ${WORKFLOW_FILE} sets branch.ticket: ${declaredTicket}; change it there.`,
      );
    }
    ticket = savedTicket ?? "none";
  }

  const progress = createProgress("Setting up companion");
  let result: Awaited<ReturnType<typeof executeSetup>>;
  try {
    result = await runExecuteSetup(
      {
        allowedAgents: selections.allowedAgents,
        packageManagers: selections.packageManagers,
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
  const rows: Fact[] = [];

  rows.push(["allowedAgents", (config.allowedAgents ?? []).join(", ") || "(none)"]);

  const capabilities = withoutRetiredCapabilities(config.capabilities ?? []);
  const packageManagers = withoutRetiredPackageManagers(config.packageManagers ?? ["bun"]);
  rows.push(["packageManagers", packageManagers.join(", ") || "(none)"]);
  rows.push(["capabilities", capabilities.map((c) => c.name).join(", ") || "(none)"]);

  print.info(`\n${success("Companion is set up")}\n${facts(rows)}\n`);
  return { cwdIsLinkedWorkingRepo: preflight.kind === "linked-working-repo" };
}
