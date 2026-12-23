import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { defaultConfig } from "./orchestrator/config-store";
import { checkEngineRequirement } from "./orchestrator/engine-guard";
import type { GlobalConfigStore } from "./orchestrator/global-config-store";
import { resolveRootContext } from "./orchestrator/root-context";
import { YamlFileStore } from "./orchestrator/yaml-file-store";
import { FRAMEWORK_NAME } from "../framework";
import type { FrameworkConfig } from "./orchestrator/types";
import { getActiveDistribution } from "../distribution";
import { MemberChoicesStore, type MemberChoices } from "./member-choices";
import { createBunPlugin } from "../tools/setup/package-managers/bun";
import type { InstallRequirement } from "../tools/setup/install-contract";
import type { Plugin } from "../tools/setup/plugin";
import { errorMessage } from "../runtime/error-message";
import { errnoCode } from "../runtime/errno";

export const REQUIREMENT_STILL_UNAVAILABLE = "requirement is still unavailable after installation";

export const INSTALL_CONTRACT_REVISION = 1;

export interface InstallContext {
  kind: "core" | "working" | "companion" | "hub" | "ambiguous" | "unavailable";
  companionPath?: string;
  config: FrameworkConfig;
  fingerprint: string;
  message?: string;
  /** The member's answers to the companion's recommended tools; empty outside a companion or hub. */
  choices?: MemberChoices;
}

export type InstallStateScope = Pick<InstallContext, "kind" | "companionPath">;

export interface InstallPlanItem extends InstallRequirement {
  satisfied: boolean;
  error?: string;
}

/** A recommended requirement left out of the plan: the member declined it or has not decided. */
export interface DeferredInstallItem extends InstallPlanItem {
  choice: "declined" | "undecided";
}

export interface InstallPlan {
  context: InstallContext;
  /** What this run installs and verifies: the mandatory requirements and the accepted recommendations. */
  requirements: InstallPlanItem[];
  /** Filled by {@link inspectInstallPlan}; nothing in it is installed or blocks a launch. */
  deferred: DeferredInstallItem[];
  fingerprint: string;
}

export interface InstallRequirementResult {
  id: string;
  status: "installed" | "skipped" | "failed";
  verified: boolean;
  error?: string;
}

export interface InstallState {
  contractRevision: number;
  mateVersion: string;
  completedAt: string;
  contextFingerprint: string;
  requirementFingerprint: string;
  requirements: InstallRequirementResult[];
}

function defaultInstallStateRoot(): string {
  return path.join(os.homedir(), `.${FRAMEWORK_NAME}`, "install-state");
}

export function getInstallStatePath(
  scope: InstallStateScope,
  stateRoot = defaultInstallStateRoot(),
): string {
  if (scope.kind === "ambiguous" || scope.kind === "unavailable") {
    throw new Error(`cannot resolve install state for an ${scope.kind} companion context`);
  }
  const key =
    (scope.kind === "companion" || scope.kind === "hub") && scope.companionPath
      ? fingerprint({ kind: scope.kind, companionPath: path.resolve(scope.companionPath) })
      : "core";
  return path.join(stateRoot, `${key}.yaml`);
}

export function installStateStoreForContext(
  context: InstallStateScope,
  stateRoot?: string,
): InstallStateStore {
  return new InstallStateStore(getInstallStatePath(context, stateRoot));
}

export class InstallStateStore extends YamlFileStore<InstallState> {
  constructor(configPath = getInstallStatePath({ kind: "core" })) {
    super(configPath);
  }

  protected onMissing(): Promise<InstallState> {
    return Promise.reject(Object.assign(new Error("install state is missing"), { code: "ENOENT" }));
  }
}

export interface InstallContextDeps {
  globalConfigStore?: GlobalConfigStore;
  memberChoicesStore?: MemberChoicesStore;
}

function fingerprint(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function coreContext(): InstallContext {
  const config = defaultConfig();
  return {
    kind: "core",
    config: { ...config, packageManagers: [], capabilities: [] },
    fingerprint: fingerprint({ kind: "core" }),
  };
}

function workingContext(): InstallContext {
  const context = coreContext();
  return { ...context, kind: "working" };
}

export async function resolveInstallContext(
  cwd = process.cwd(),
  deps: InstallContextDeps = {},
): Promise<InstallContext> {
  const root = await resolveRootContext(cwd, deps);
  if (root.resolution.ambiguousMatches.length > 1) {
    return {
      ...coreContext(),
      kind: "ambiguous",
      message: [
        "multiple companions match the current working repository.",
        ...root.resolution.ambiguousMatches.map((match) => `  - ${match.companionPath}`),
        "Run `mate install` from an explicit companion context or set MATE_ARTIFACT_PATH.",
      ].join("\n"),
    };
  }
  if (root.unavailable) {
    return {
      ...coreContext(),
      kind: "unavailable",
      companionPath: root.origin === "local" ? undefined : root.rootPath,
      message: root.unavailable,
    };
  }
  if (root.kind === "working") return workingContext();
  if (root.kind === "core" || !root.rootPath || !root.config) return coreContext();

  const { hub: _hub, ...installConfig } = root.config;

  return {
    kind: root.kind,
    companionPath: root.rootPath,
    config: root.config,
    choices: await (deps.memberChoicesStore ?? new MemberChoicesStore()).read(root.rootPath),
    fingerprint: fingerprint({
      kind: root.kind,
      companionPath: root.rootPath,
      config: installConfig,
    }),
  };
}

export function buildInstallPlan(
  context: InstallContext,
  plugins: Plugin[] = getActiveDistribution().registry.getAll(),
): InstallPlan {
  const requirements: InstallRequirement[] = [];
  const bunPlugin = createBunPlugin();
  const rest = plugins.filter((plugin) => plugin.id !== bunPlugin.id);
  const allPlugins = [
    bunPlugin,
    ...rest.filter((plugin) => plugin.kind === "packageManager"),
    ...rest.filter((plugin) => plugin.kind !== "packageManager"),
  ];
  for (const plugin of allPlugins) {
    if (plugin.id !== "bun" && !plugin.isEnabled(context.config)) continue;
    requirements.push(
      ...(plugin.getInstallRequirements?.({
        companionPath: context.companionPath,
        config: context.config,
      }) ?? []),
    );
  }

  const unique = [
    ...new Map(requirements.map((requirement) => [requirement.id, requirement])).values(),
  ];
  const items: InstallPlanItem[] = unique.map((requirement) => ({
    ...requirement,
    satisfied: false,
  }));
  return { context, requirements: items, deferred: [], fingerprint: planFingerprint(items) };
}

function planFingerprint(requirements: InstallRequirement[]): string {
  return fingerprint(
    requirements.map((requirement) => ({
      id: requirement.id,
      command: requirement.command,
      fingerprint: requirement.fingerprint,
    })),
  );
}

/** How the member answered for a recommended requirement; undefined for a mandatory one. */
export function recommendationChoice(
  requirement: Pick<InstallRequirement, "recommendedBy">,
  choices: MemberChoices = {},
): "accepted" | "declined" | "undecided" | undefined {
  const capabilities = requirement.recommendedBy;
  if (!capabilities?.length) return undefined;
  if (capabilities.some((id) => choices[id] === "accepted")) return "accepted";
  if (capabilities.every((id) => choices[id] === "declined")) return "declined";
  return "undecided";
}

/**
 * Detect every requirement, then defer the recommended ones the member has
 * not accepted. An undecided recommendation whose tool is already present
 * stays in the plan.
 */
export async function inspectInstallPlan(plan: InstallPlan): Promise<InstallPlan> {
  const all = [...plan.requirements, ...(plan.deferred ?? [])];
  await Promise.all(
    all.map(async (item) => {
      try {
        item.satisfied = await item.detect();
        if (item.satisfied && item.verify) item.satisfied = await item.verify();
      } catch (error) {
        item.satisfied = false;
        item.error = errorMessage(error);
      }
    }),
  );
  const requirements: InstallPlanItem[] = [];
  const deferred: DeferredInstallItem[] = [];
  for (const item of all) {
    const choice = recommendationChoice(item, plan.context.choices);
    if (choice === "declined" || (choice === "undecided" && !item.satisfied)) {
      deferred.push(Object.assign(item, { choice }));
    } else {
      requirements.push(item);
    }
  }
  plan.requirements = requirements;
  plan.deferred = deferred;
  plan.fingerprint = planFingerprint(requirements);
  return plan;
}

export async function readInstallState(
  store = new InstallStateStore(),
): Promise<InstallState | null> {
  try {
    return await store.load();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

export async function invalidateInstallState(
  scopeOrStore: InstallStateScope | InstallStateStore = { kind: "core" },
  store?: InstallStateStore,
): Promise<void> {
  const stateStore =
    scopeOrStore instanceof InstallStateStore
      ? scopeOrStore
      : (store ?? installStateStoreForContext(scopeOrStore));
  await fs.rm(stateStore.configPath, { force: true });
}

/** A present requirement whose update rejected; never fails the run. */
export interface InstallUpdateWarning {
  id: string;
  label: string;
  error: string;
}

export interface InstallExecution {
  ok: boolean;
  results: InstallRequirementResult[];
  warnings?: InstallUpdateWarning[];
}

export async function runInstallPlan(
  plan: InstallPlan,
  options: {
    stateStore?: InstallStateStore;
    /** Called before the present requirements update, with how many have an update. */
    onUpdatesStart?: (count: number) => void;
    onUpdatesEnd?: (warnings: InstallUpdateWarning[]) => void;
    onStart?: (item: InstallPlanItem) => void;
    onProgress?: (item: InstallPlanItem, result: InstallRequirementResult) => void;
  } = {},
): Promise<InstallExecution> {
  const results: InstallRequirementResult[] = [];
  let ok = true;
  const updating = plan.requirements.filter((item) => item.satisfied && item.update);
  const warnings: InstallUpdateWarning[] = [];
  if (updating.length > 0) {
    options.onUpdatesStart?.(updating.length);
    await Promise.all(
      updating.map((item) =>
        item.update!().catch((error: unknown) => {
          warnings.push({
            id: item.id,
            label: item.label,
            error: errorMessage(error),
          });
        }),
      ),
    );
    options.onUpdatesEnd?.(warnings);
  }
  for (const item of plan.requirements) {
    options.onStart?.(item);
    if (item.satisfied) {
      const result = { id: item.id, status: "skipped" as const, verified: true };
      results.push(result);
      options.onProgress?.(item, result);
      continue;
    }
    let result: InstallRequirementResult;
    try {
      await item.install();
      const verified = item.verify ? await item.verify() : await item.detect();
      if (!verified) throw new Error(REQUIREMENT_STILL_UNAVAILABLE);
      result = { id: item.id, status: "installed", verified: true };
    } catch (error) {
      ok = false;
      result = {
        id: item.id,
        status: "failed",
        verified: false,
        error: errorMessage(error),
      };
    }
    results.push(result);
    options.onProgress?.(item, result);
  }
  return warnings.length > 0 ? { ok, results, warnings } : { ok, results };
}

export async function saveCompleteInstallState(
  plan: InstallPlan,
  results: InstallRequirementResult[],
  store?: InstallStateStore,
): Promise<void> {
  await (store ?? installStateStoreForContext(plan.context)).save({
    contractRevision: INSTALL_CONTRACT_REVISION,
    mateVersion: getActiveDistribution().config.version,
    completedAt: new Date().toISOString(),
    contextFingerprint: plan.context.fingerprint,
    requirementFingerprint: plan.fingerprint,
    requirements: results,
  });
}

export interface InstallPreflightResult {
  ok: boolean;
  reason?: string;
  /** The reason names its own remedies; `mate install` is none of them. */
  installCannotFix?: true;
  plan?: InstallPlan;
}

export function isRepairableInstallPreflight(result: InstallPreflightResult): boolean {
  return Boolean(
    !result.ok &&
    result.plan &&
    result.plan.context.kind !== "ambiguous" &&
    result.plan.requirements.every((requirement) => requirement.satisfied),
  );
}

export async function inspectInstallPreflight(
  cwd = process.cwd(),
  deps: InstallContextDeps & { stateStore?: InstallStateStore } = {},
): Promise<InstallPreflightResult> {
  const context = await resolveInstallContext(cwd, deps);
  if (context.kind === "unavailable") {
    return { ok: false, reason: context.message, installCannotFix: true };
  }
  const distribution = getActiveDistribution().config;
  const engineCheck = checkEngineRequirement(context.config, FRAMEWORK_NAME, distribution.version);
  if (!engineCheck.ok) return { ok: false, reason: engineCheck.reason };
  const plan = await inspectInstallPlan(buildInstallPlan(context));
  if (context.kind === "ambiguous") return { ok: false, reason: context.message, plan };
  const state = await readInstallState(deps.stateStore ?? installStateStoreForContext(context));
  if (!state) {
    const missing = plan.requirements.filter((requirement) => !requirement.satisfied);
    return {
      ok: false,
      reason:
        missing.length > 0
          ? `mate has not been installed for this environment. Missing: ${missing.map((item) => item.label).join(", ")}.`
          : "mate has not been installed for this environment.",
      plan,
    };
  }
  if (state.contractRevision !== INSTALL_CONTRACT_REVISION) {
    return { ok: false, reason: "mate's install contract has changed.", plan };
  }
  if (state.contextFingerprint !== context.fingerprint) {
    return { ok: false, reason: "The active companion installation context has changed.", plan };
  }
  if (state.requirementFingerprint !== plan.fingerprint) {
    return { ok: false, reason: "The required dependency plan has changed.", plan };
  }
  const missing = plan.requirements.filter((requirement) => !requirement.satisfied);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `Missing required dependency: ${missing.map((item) => item.label).join(", ")}.`,
      plan,
    };
  }
  return { ok: true, plan };
}

export async function reconcileInstalledCompanion(plan: InstallPlan): Promise<void> {
  if (plan.context.kind !== "companion" || !plan.context.companionPath) {
    return;
  }

  const { syncCompanionFiles } = await import("../tools/setup");
  await syncCompanionFiles(plan.context.companionPath, plan.context.config);
}

export async function repairInstallState(plan: InstallPlan): Promise<void> {
  const results = plan.requirements.map((requirement) => ({
    id: requirement.id,
    status: "skipped" as const,
    verified: true,
  }));
  await reconcileInstalledCompanion(plan);

  const store = installStateStoreForContext(plan.context);
  const state = await readInstallState(store);
  const version = getActiveDistribution().config.version;
  if (
    state?.contractRevision === INSTALL_CONTRACT_REVISION &&
    state.mateVersion === version &&
    state.contextFingerprint === plan.context.fingerprint &&
    state.requirementFingerprint === plan.fingerprint &&
    JSON.stringify(state.requirements) === JSON.stringify(results)
  ) {
    return;
  }

  await saveCompleteInstallState(plan, results, store);
}
