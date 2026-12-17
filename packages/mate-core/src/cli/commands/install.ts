import { existsSync } from "node:fs";
import path from "node:path";

import { confirm } from "../confirm";
import { getActiveDistribution } from "../../distribution";
import { FRAMEWORK_NAME } from "../../framework";
import {
  buildInstallPlan,
  inspectInstallPlan,
  reconcileInstalledCompanion,
  runInstallPlan,
  saveCompleteInstallState,
  resolveInstallContext,
  type InstallContext,
  type InstallExecution,
  type InstallPlan,
} from "../../lib/install";
import { installLiveProgress } from "../../lib/live-progress";
import { holdToolNotices } from "../../lib/tool-manifest";
import {
  errorText,
  firstLine,
  formatFailure,
  formatNotices,
  formatPluginFailures,
  formatSummary,
  groupPluginFailures,
  installHeader,
  parseNotice,
  pluginStepResult,
  requirementAction,
  type FailureInput,
  type Notice,
} from "../install-output";
import {
  createPlainReporter,
  createTtyReporter,
  type InstallReporter,
  type StepReport,
} from "../install-steps";
import {
  MemberChoicesStore,
  type MemberChoice,
  type MemberChoices,
} from "../../lib/member-choices";
import {
  blocksProfileScripts,
  completionTargets,
  currentShellEnvironment,
  ensureCompletionBlock,
  hasCompletionTarget,
  removeCompletion,
  writeCompletionScripts,
  type CompletionShell,
  type CompletionTarget,
  type ShellEnvironment,
} from "../../lib/shell-completion-install";
import { commandTree } from "../command-tree";
import { renderCompletionScript } from "../completion/render";
import { renderInstallExecution } from "../install-plan";
import {
  describeUnknownAudience,
  readAudienceSelection,
  resolveAudience,
} from "../../tools/setup/dynamic-plugins/audiences";
import { hydrateDynamicPlugins } from "../../tools/setup/dynamic-plugins/hydrate";
import { localPluginsFilePath } from "../../tools/setup/dynamic-plugins/paths";
import type { PluginInstallResult } from "../../tools/setup/dynamic-plugins/install";
import { FrozenInstallError } from "../../tools/setup/dynamic-plugins/frozen";
import { verifyDeclaredPlugins } from "../../tools/setup/dynamic-plugins/verify";
import {
  AUDIENCE_WORKSPACES_VERSION,
  describeRemovedAudience,
  installPluginWorkspaces,
  type PluginWorkspacesOutcome,
} from "../../tools/setup/dynamic-plugins/workspaces";

/**
 * Prints each installed plugin and each failure once per distinct npm error, naming the
 * packages it affected; the registry hint only for npm auth or not-found errors.
 */
export function reportPluginInstallResults(results: PluginInstallResult[]): boolean {
  for (const result of results) {
    if (result.status === "installed") {
      console.log(`  installed plugin ${result.package}@${result.resolvedVersion}`);
    }
  }
  const groups = groupPluginFailures(results);
  for (const line of formatPluginFailures(groups)) process.stderr.write(`${line}\n`);
  return groups.length === 0;
}

/** Names what the plugin step removed or migrated, beyond the per-plugin results. */
export function reportPluginWorkspaces(
  outcome: Pick<PluginWorkspacesOutcome, "removed" | "migrated">,
): void {
  for (const audience of outcome.removed) console.log(`  ${describeRemovedAudience(audience)}`);
  if (outcome.migrated) {
    console.log(
      `  moved audience plugins out of the shared plugin workspace and raised engines.${FRAMEWORK_NAME} to >=${AUDIENCE_WORKSPACES_VERSION}; commit .${FRAMEWORK_NAME}/plugins/ and framework.yaml`,
    );
  }
}

export interface InstallCommandDeps {
  memberChoicesStore?: MemberChoicesStore;
  confirm?: typeof confirm;
  isTTY?: boolean;
  renderExecution?: typeof renderInstallExecution;
  /** Plan inspection and non-TTY execution; tests stub them instead of shelling out to installers. */
  inspectPlan?: typeof inspectInstallPlan;
  runPlan?: typeof runInstallPlan;
  /** Renders the non-requirement steps; defaults to live rows in a TTY, plain lines otherwise. */
  reporter?: InstallReporter;
  reconcile?: typeof reconcileInstalledCompanion;
  shellEnvironment?: ShellEnvironment;
}

/** The member's machine-wide answer to tab completion is kept under this id. */
const COMPLETION = "completion";

function completionScripts(): Record<CompletionShell, string> {
  const tree = commandTree();
  return {
    zsh: renderCompletionScript("zsh", tree, FRAMEWORK_NAME),
    bash: renderCompletionScript("bash", tree, FRAMEWORK_NAME),
    powershell: renderCompletionScript("powershell", tree, FRAMEWORK_NAME),
  };
}

const targetLabel = (target: CompletionTarget) => target.host ?? target.shell;

function homeRelative(file: string, home: string): string {
  return file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}

export function isFrozenPluginInstall(argv: string[]): boolean {
  return argv.includes("--frozen-plugins");
}

/** `--with <id>` / `--without <id>`, repeatable, also as `--with=<id>[,<id>]`. */
export function parseMemberChoiceFlags(argv: string[]): MemberChoices | { error: string } {
  const choices: MemberChoices = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const match = /^--(with|without)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const value = match[2] ?? argv[++index];
    if (!value || value.startsWith("--"))
      return { error: `--${match[1]} requires a capability id` };
    for (const id of value.split(",").filter(Boolean)) {
      choices[id] = match[1] === "with" ? "accepted" : "declined";
    }
  }
  return choices;
}

function capabilityLabel(id: string): string {
  return (
    getActiveDistribution()
      .registry.getAll()
      .find((plugin) => plugin.id === id)?.label ?? id
  );
}

/** Capabilities with a deferred requirement the member has not answered yet, in plan order. */
function undecidedCapabilities(plan: InstallPlan): string[] {
  const choices = plan.context.choices ?? {};
  const ids = plan.deferred
    .filter((item) => item.choice === "undecided")
    .flatMap((item) => item.recommendedBy ?? [])
    .filter((id) => choices[id] === undefined);
  return [...new Set(ids)];
}

function deferredCapabilities(plan: InstallPlan, choice: "declined" | "undecided"): string[] {
  const choices = plan.context.choices ?? {};
  const ids = plan.deferred
    .filter((item) => item.choice === choice)
    .flatMap((item) => item.recommendedBy ?? [])
    .filter((id) => (choice === "declined" ? choices[id] === "declined" : !choices[id]));
  return [...new Set(ids)];
}

/** Summary lines for the recommended tools this run did not install. */
function deferredLines(plan: InstallPlan): string[] {
  const undecided = deferredCapabilities(plan, "undecided");
  const declined = deferredCapabilities(plan, "declined");
  if (undecided.length === 0 && declined.length === 0) return [];
  const lines = ["Recommended by this companion, not installed for you:"];
  for (const id of undecided) {
    lines.push(`  ${capabilityLabel(id)}: not chosen yet`);
    lines.push(
      `    \`${FRAMEWORK_NAME} install --with ${id}\` installs it, \`--without ${id}\` stops asking`,
    );
  }
  for (const id of declined) {
    lines.push(`  ${capabilityLabel(id)}: declined`);
    lines.push(`    \`${FRAMEWORK_NAME} install --with ${id}\` installs it`);
  }
  return lines;
}

async function recordChoices(
  context: InstallContext,
  store: MemberChoicesStore,
  updates: MemberChoices,
): Promise<void> {
  if (Object.keys(updates).length === 0 || !context.companionPath) return;
  context.choices = await store.record(context.companionPath, updates);
}

/** Each requirement with its status, and the command a missing one runs. */
function planLines(plan: InstallPlan, onlyMissing = false): string[] {
  const lines: string[] = [];
  for (const group of ["core", "companion"] as const) {
    const items = plan.requirements.filter(
      (item) => item.group === group && (!onlyMissing || !item.satisfied),
    );
    if (items.length === 0) continue;
    lines.push(`${group === "core" ? "Core" : "Companion"} requirements:`);
    for (const item of items) {
      lines.push(
        onlyMissing ? `  ${item.label}` : `  ${item.satisfied ? "ok" : "missing"} ${item.label}`,
      );
      if (!item.satisfied) lines.push(`    ${item.command}`);
    }
  }
  return lines;
}

/** Whether the companion, an audience or this machine's local file declares a plugin. */
function declaresPlugins(config: InstallContext["config"], companionPath: string): boolean {
  if ((config.plugins ?? []).length > 0) return true;
  if (
    Object.values(config.audiences ?? {}).some((audience) => (audience.plugins ?? []).length > 0)
  ) {
    return true;
  }
  return existsSync(localPluginsFilePath(companionPath));
}

/**
 * @command mate install
 * @description Installs and verifies the core runtime and dependencies selected by the current companion.
 * @flags
 * - `--yes` — skip confirmation; required for non-TTY execution. Tools the companion only recommends are not installed by `--yes` alone.
 * - `--with <capability>` — install a tool the companion recommends (RTK, Context Mode) and remember the choice. Repeatable.
 * - `--without <capability>` — decline a recommended tool and remember the choice. Repeatable.
 * - `--with completion` / `--without completion` — enable or remove tab completion for zsh and bash on this machine, without asking.
 * - `--frozen-plugins` — deployment restore: install the base plugins and the selected audience's exactly from their committed lockfiles, never rewrite a plugin manifest or lockfile. Local plugins are ignored. The checkout's plugin-generated files are written, not committed.
 */
export async function runInstallCommand(
  argv: string[],
  cwd = process.cwd(),
  deps: InstallCommandDeps = {},
): Promise<boolean> {
  const skipConfirm = argv.includes("--yes");
  const frozen = isFrozenPluginInstall(argv);
  const flagChoices = parseMemberChoiceFlags(argv);
  if ("error" in flagChoices) {
    process.stderr.write(`${FRAMEWORK_NAME}: ${flagChoices.error}\n`);
    process.exitCode = 1;
    return false;
  }
  const { [COMPLETION]: completionFlag, ...flagAnswers } = flagChoices;
  const choicesStore = deps.memberChoicesStore ?? new MemberChoicesStore();
  const askConfirm = deps.confirm ?? confirm;
  const inspectPlan = deps.inspectPlan ?? inspectInstallPlan;
  const runPlan = deps.runPlan ?? runInstallPlan;
  const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
  const shellEnvironment = deps.shellEnvironment ?? currentShellEnvironment();
  const reporter = deps.reporter ?? (isTTY ? createTtyReporter() : createPlainReporter());
  // Installers append to PATH for this process; the user's shell only has this one.
  const originalPath = process.env.PATH;
  const startedAt = Date.now();

  // Notices raised anywhere in the run print once, as a block after the steps.
  const notices: Notice[] = [];
  const releaseNotices = holdToolNotices((text) => notices.push(parseNotice(text)));
  const restoreLive = installLiveProgress({
    warn: (message) => notices.push(parseNotice(message)),
    releaseTerminal: () => {},
  });
  const flushNotices = () => {
    releaseNotices();
    restoreLive();
    for (const line of formatNotices(notices.splice(0))) process.stderr.write(`${line}\n`);
  };

  const completed: string[] = [];
  let running = "install";
  const step = async <T>(
    label: string,
    run: () => Promise<T>,
    describe: (value: T) => StepReport,
  ): Promise<T> => {
    running = label;
    let failed = false;
    const value = await reporter.step(label, run, (result: T) => {
      const report = describe(result);
      failed = report.status === "fail";
      return report;
    });
    if (!failed) completed.push(label);
    return value;
  };
  const fail = (input: Omit<FailureInput, "completed">): false => {
    flushNotices();
    for (const line of formatFailure({ ...input, completed })) process.stderr.write(`${line}\n`);
    process.exitCode = 1;
    return false;
  };

  try {
    return await runInstall();
  } catch (error) {
    return fail({
      failures: [
        {
          label: running,
          error: errorText(error),
          action: "fix the cause named above",
        },
      ],
    });
  } finally {
    flushNotices();
  }

  async function runInstall(): Promise<boolean> {
    const context = await resolveInstallContext(cwd, { memberChoicesStore: choicesStore });
    if (frozen && context.kind !== "companion") {
      process.stderr.write(`${FRAMEWORK_NAME}: --frozen-plugins requires a companion context.\n`);
      process.exitCode = 1;
      return false;
    }
    if (context.kind === "ambiguous") {
      process.stderr.write(`${context.message}\n`);
      process.exitCode = 1;
      return false;
    }
    let audience: string | null = null;
    if (context.kind === "companion") {
      const resolved = resolveAudience(context.config, readAudienceSelection(process.env));
      if (!resolved.ok) {
        process.stderr.write(`${FRAMEWORK_NAME}: ${describeUnknownAudience(resolved)}\n`);
        process.exitCode = 1;
        return false;
      }
      audience = resolved.active;
    }
    reporter.line(installHeader(context, audience));
    if (context.message) reporter.line(context.message);

    // Root-declared plugins (companion or hub) install first and hydrate into
    // the registry before the plan is built, so one run goes install → load →
    // plan and their own install requirements are part of the plan. The base
    // plugins and the selected audience's install; no other audience does.
    let pluginResults: PluginInstallResult[] = [];
    if ((context.kind === "companion" || context.kind === "hub") && context.companionPath) {
      const companionPath = context.companionPath;
      let outcome: PluginWorkspacesOutcome;
      try {
        const installPlugins = async () => {
          const installed = await installPluginWorkspaces(companionPath, context.config, audience, {
            frozen,
          });
          const failed = installed.results.some((result) => result.status === "failed");
          if (installed.declared && !failed) {
            await hydrateDynamicPlugins({ companionPath, includeLocal: !frozen });
          }
          return installed;
        };
        // Without a declaration the step only prunes, so it gets no row.
        if (declaresPlugins(context.config, companionPath)) {
          outcome = await step("plugins", installPlugins, (installed: PluginWorkspacesOutcome) =>
            pluginStepResult(installed.results),
          );
        } else {
          running = "plugins";
          outcome = await installPlugins();
        }
      } catch (error) {
        if (!(error instanceof FrozenInstallError)) throw error;
        process.stderr.write(
          `${FRAMEWORK_NAME}: frozen plugin install refused: ${error.message}\n`,
        );
        process.exitCode = 1;
        return false;
      }
      pluginResults = outcome.results;
      reportPluginWorkspaces(outcome);
      const groups = groupPluginFailures(outcome.results);
      if (groups.length > 0) {
        return fail({
          failures: groups.map((group) => ({
            label: `plugin ${group.packages.join(", ")}`,
            error: group.error,
            action: group.hint ?? "fix the error above",
            count: group.packages.length,
          })),
          note: "No requirement was installed.",
        });
      }
      if (outcome.declared && frozen) {
        const failures = await verifyDeclaredPlugins(companionPath);
        if (failures.length > 0) {
          for (const failure of failures) {
            process.stderr.write(
              `${FRAMEWORK_NAME}: plugin ${failure.package}: ${failure.reason}\n`,
            );
          }
          process.exitCode = 1;
          return false;
        }
      }
    }
    await recordChoices(context, choicesStore, flagAnswers);
    let plan = await step(
      "checking requirements",
      () => inspectPlan(buildInstallPlan(context)),
      (inspected: InstallPlan) => {
        const all = [...inspected.requirements, ...inspected.deferred];
        const broken = all.filter((item) => item.error);
        return {
          status: broken.length > 0 ? "warn" : "ok",
          result: `${all.length} checked`,
          details: broken.map((item) => `${item.label}: check failed: ${firstLine(item.error)}`),
        };
      },
    );

    // A member answers once per recommended tool; `--yes` alone never accepts one.
    const acceptedNow = new Set<string>();
    running = "recording choices";
    if (isTTY && !skipConfirm) {
      const answers: MemberChoices = {};
      for (const id of undecidedCapabilities(plan)) {
        const accepted = await askConfirm(
          `This companion recommends ${capabilityLabel(id)}. Install it for you? [y/N] `,
        );
        answers[id] = accepted ? "accepted" : "declined";
        if (accepted) acceptedNow.add(id);
      }
      if (Object.keys(answers).length > 0) {
        await recordChoices(context, choicesStore, answers);
        plan = await inspectPlan(buildInstallPlan(context));
      }
    }

    running = "shell completion";
    const completion = await decideCompletion();

    const missing = plan.requirements.filter((item) => !item.satisfied);
    let execution: InstallExecution;

    running = "requirements";
    if (isTTY) {
      const onlyJustAccepted = missing.every((item) =>
        (item.recommendedBy ?? []).some((id) => acceptedNow.has(id)),
      );
      if (missing.length > 0 && !skipConfirm && !onlyJustAccepted) {
        for (const line of planLines(plan, true)) console.log(line);
        const ok = await askConfirm("Install the missing requirements? [y/N] ");
        if (!ok) {
          process.stderr.write(
            `Installation declined. Run \`${FRAMEWORK_NAME} install --yes\` to continue.\n`,
          );
          for (const line of deferredLines(plan)) process.stderr.write(`${line}\n`);
          process.exitCode = 1;
          return false;
        }
      }
      execution = await (deps.renderExecution ?? renderInstallExecution)(plan);
    } else {
      if (!skipConfirm) {
        for (const line of planLines(plan)) console.log(line);
        process.stderr.write(
          `${FRAMEWORK_NAME}: installation requires confirmation in a TTY. Re-run with \`${FRAMEWORK_NAME} install --yes\`.\n`,
        );
        for (const line of deferredLines(plan)) process.stderr.write(`${line}\n`);
        process.exitCode = 1;
        return false;
      }
      execution = await runPlan(plan, {
        onUpdatesEnd: (warnings) => {
          for (const warning of warnings) {
            console.log(`${warning.label}: warning: update failed: ${firstLine(warning.error)}`);
          }
        },
        onProgress: (item, result) => {
          const message =
            result.status === "skipped"
              ? "present"
              : result.status === "installed"
                ? "installed"
                : `failed: ${firstLine(result.error)}`;
          console.log(`${item.label}: ${message}`);
        },
      });
    }
    const byId = new Map(plan.requirements.map((item) => [item.id, item]));
    const failures: FailureInput["failures"] = [];
    for (const result of execution.results) {
      const item = byId.get(result.id);
      if (result.status !== "failed") {
        completed.push(item?.label ?? result.id);
        continue;
      }
      const error = result.error ?? "unknown error";
      failures.push({
        label: item?.label ?? result.id,
        error,
        action: item ? requirementAction(item) : "fix the cause named above",
      });
    }
    if (!execution.ok) return fail({ failures, deferred: deferredLines(plan) });

    if (plan.context.kind === "companion") {
      try {
        // The sync's report lists every managed file it deployed, changed or not: no change count.
        await step(
          "syncing companion files",
          () => (deps.reconcile ?? reconcileInstalledCompanion)(plan),
          () => ({ status: "ok", result: "synced" }),
        );
      } catch (error) {
        return fail({
          failures: [
            {
              label: "companion file sync",
              error: errorText(error),
              action:
                "the requirements are installed; only the companion file sync failed: fix the cause named above",
            },
          ],
          deferred: deferredLines(plan),
        });
      }
    }
    await applyCompletion(completion);
    running = "saving install state";
    await saveCompleteInstallState(plan, execution.results);

    flushNotices();
    for (const line of formatSummary({
      context: plan.context,
      durationMs: Date.now() - startedAt,
      requirements: plan.requirements,
      results: execution.results,
      plugins: pluginResults,
      originalPath,
      deferred: deferredLines(plan),
      warnings: execution.warnings?.length ?? 0,
    })) {
      console.log(line);
    }
    return true;
  }

  /** A flag records its answer; a terminal asks once per machine, Yes preselected. */
  async function decideCompletion(): Promise<MemberChoice | undefined> {
    if (completionFlag) {
      await choicesStore.recordMachine({ [COMPLETION]: completionFlag });
      return completionFlag;
    }
    const recorded = (await choicesStore.readMachine())[COMPLETION];
    if (recorded || !isTTY || skipConfirm || !hasCompletionTarget(shellEnvironment)) {
      return recorded;
    }
    const answer: MemberChoice = (await askConfirm(
      `Enable tab completion for \`${FRAMEWORK_NAME}\` commands in your shell?`,
      { defaultYes: true },
    ))
      ? "accepted"
      : "declined";
    await choicesStore.recordMachine({ [COMPLETION]: answer });
    return answer;
  }

  /**
   * Accepted completion refreshes the scripts on every install; only a terminal or the flag edits
   * a startup file. `--without completion` removes it. A failure warns and never fails the install.
   */
  async function applyCompletion(answer: MemberChoice | undefined): Promise<void> {
    running = "shell completion";
    if (answer === "accepted") {
      await step("shell completion", ensureShellCompletion, (report) => report);
    } else if (completionFlag === "declined") {
      await step(
        "shell completion",
        async (): Promise<StepReport> => {
          try {
            const changed = await removeCompletion(shellEnvironment, FRAMEWORK_NAME);
            return { status: "ok", result: changed.length > 0 ? "removed" : "off" };
          } catch (error) {
            return { status: "warn", result: `not removed: ${errorText(error)}` };
          }
        },
        (report) => report,
      );
    }
  }

  async function ensureShellCompletion(): Promise<StepReport> {
    const editStartupFile = isTTY || completionFlag !== undefined;
    const home = shellEnvironment.home;
    try {
      const { targets, unreached } = await completionTargets(shellEnvironment);
      const warnings = unreached.map((host) => `${host} did not report its profile; skipped`);
      if (targets.length === 0) {
        return {
          status: "warn",
          result: "not set up: no zsh, bash or PowerShell found",
          details: warnings,
        };
      }
      await writeCompletionScripts(shellEnvironment, completionScripts(), FRAMEWORK_NAME);
      const results: string[] = [];
      for (const target of targets) {
        const outcome = await ensureCompletionBlock(target, FRAMEWORK_NAME, { editStartupFile });
        const file = homeRelative(target.startupFile, home);
        if (outcome.status === "failed") {
          warnings.push(`${targetLabel(target)}: ${file} not written: ${firstLine(outcome.error)}`);
          continue;
        }
        results.push(
          outcome.status === "loaded"
            ? `${targetLabel(target)}, loaded from ${file}`
            : `${targetLabel(target)}, scripts updated`,
        );
        if (blocksProfileScripts(target.policy)) {
          warnings.push(
            `${targetLabel(target)}: execution policy ${target.policy} keeps the profile from loading it; run \`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned\``,
          );
        }
      }
      return {
        status: warnings.length > 0 ? "warn" : "ok",
        result: results.length > 0 ? results.join("; ") : "not set up",
        details: warnings,
      };
    } catch (error) {
      return { status: "warn", result: `not set up: ${firstLine(errorText(error))}` };
    }
  }
}
