import path from "node:path";

import { FRAMEWORK_NAME } from "../framework";
import { AGENT_RUNTIMES } from "../runtime/agent-runtimes";
import { declaredAllowedAgents } from "../runtime/policy";
import type { PluginInstallResult } from "../tools/setup/dynamic-plugins/install";
import { registryConfigHint } from "../tools/setup/dynamic-plugins/registry-hint";
import { heading } from "./output";
import type { InstallContext, InstallPlanItem, InstallRequirementResult } from "../lib/install";

export type StepStatus = "ok" | "warn" | "fail";

export interface StepOutcome {
  status: StepStatus;
  /** Short result shown after the label, e.g. `2 unchanged, 1 installed`. */
  result?: string;
}

/** Durations under a second are noise; show whole seconds above it. */
export function formatDuration(ms: number): string | undefined {
  if (ms < 1000) return undefined;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function firstLine(text: string | undefined): string {
  return (text ?? "unknown error").split("\n", 1)[0].trim();
}

/** `mate install · companion acme · audience web`. */
export function installHeader(context: InstallContext, audience: string | null): string {
  const kind = context.kind === "working" ? "core" : context.kind;
  const parts = [`${FRAMEWORK_NAME} install`, kind];
  if (context.companionPath && (context.kind === "companion" || context.kind === "hub")) {
    parts[1] = `${kind} ${path.basename(context.companionPath)}`;
  }
  if (audience) parts.push(`audience ${audience}`);
  return parts.join(" · ");
}

export interface Notice {
  headline: string;
  detail: string[];
}

/** First non-empty line is the headline; the remaining lines are detail. */
export function parseNotice(text: string): Notice {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { headline: lines[0] ?? "", detail: lines.slice(1) };
}

export function formatNotices(notices: readonly Notice[]): string[] {
  if (notices.length === 0) return [];
  const lines = ["Notices"];
  for (const notice of notices) {
    lines.push(`  ! ${notice.headline}`);
    for (const detail of notice.detail) lines.push(`      ${detail}`);
  }
  return lines;
}

/** Whether `dir` is one of the `PATH` entries. */
function isOnPath(dir: string, pathValue: string | undefined): boolean {
  const target = path.resolve(dir);
  return (pathValue ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .some((entry) => path.resolve(entry) === target);
}

export function pluginStepResult(results: readonly PluginInstallResult[]): StepOutcome {
  const count = (status: PluginInstallResult["status"]) =>
    results.filter((result) => result.status === status).length;
  const parts: string[] = [];
  for (const status of ["installed", "unchanged", "failed"] as const) {
    const n = count(status);
    if (n > 0) parts.push(`${n} ${status}`);
  }
  return {
    status: count("failed") > 0 ? "fail" : "ok",
    result: parts.length > 0 ? parts.join(", ") : "none declared",
  };
}

/** npm auth or not-found errors: the only failures a private-registry setup explains. */
function registryHintApplies(error: string): boolean {
  return /\bE40[134]\b|\b40[134]\b|404 Not Found/.test(error);
}

/**
 * npm's error without its stack trace and object dump: the code, the reason, its advice and
 * the path to its full log stay.
 */
export function condenseNpmError(error: string): string {
  const kept: string[] = [];
  let inObject = false;
  for (const line of error.split("\n")) {
    const body = line.replace(/^npm error\s?/, "");
    if (inObject) {
      if (body.trim() === "}") inObject = false;
      continue;
    }
    const stack = /^\s+at /.test(body);
    if (body.trimEnd().endsWith("{")) {
      if (!stack) kept.push(line.replace(/\s*\{\s*$/, ""));
      inObject = true;
      continue;
    }
    if (stack) continue;
    if (body.trim() === "") continue;
    kept.push(line);
  }
  return kept.join("\n");
}

export interface PluginFailureGroup {
  error: string;
  packages: string[];
  hint?: string;
}

/**
 * One group per distinct error: one npm run fails every package it installs with the same
 * text, so the error prints once with the packages it affected.
 */
export function groupPluginFailures(results: readonly PluginInstallResult[]): PluginFailureGroup[] {
  const groups = new Map<string, PluginFailureGroup>();
  for (const result of results) {
    if (result.status !== "failed") continue;
    const error = result.error ?? "unknown error";
    const group = groups.get(error) ?? { error: condenseNpmError(error), packages: [] };
    group.packages.push(result.package);
    if (!result.refused && registryHintApplies(error)) {
      // The hint names the package's scope: one per distinct scope in the group.
      const hint = registryConfigHint(result.package);
      if (!group.hint) group.hint = hint;
      else if (!group.hint.includes(hint)) group.hint = `${group.hint}\n${hint}`;
    }
    groups.set(error, group);
  }
  return [...groups.values()];
}

export function formatPluginFailures(groups: readonly PluginFailureGroup[]): string[] {
  const lines: string[] = [];
  for (const group of groups) {
    lines.push(`  plugin install failed for ${group.packages.join(", ")}:`);
    for (const line of group.error.split("\n")) lines.push(`    ${line}`);
    if (group.hint) for (const line of group.hint.split("\n")) lines.push(`  ${line}`);
  }
  return lines;
}

/**
 * The commands that start a session after install: `mate companion link` without a companion,
 * the allowed managed runtimes in one; none at a hub, or when the companion allows none.
 */
export function nextStepCommands(context: InstallContext): string[] {
  if (context.kind === "hub") return [];
  if (context.kind !== "companion") return [`${FRAMEWORK_NAME} companion link`];
  const declared = declaredAllowedAgents(context.config);
  const allowed = new Set(Array.isArray(declared) ? declared : []);
  return AGENT_RUNTIMES.filter(
    (runtime) => runtime.tier === "managed" && allowed.has(runtime.id),
  ).map((runtime) => `${FRAMEWORK_NAME} ${runtime.id}`);
}

export interface SummaryInput {
  context: InstallContext;
  durationMs: number;
  requirements: readonly InstallPlanItem[];
  results: readonly InstallRequirementResult[];
  plugins: readonly PluginInstallResult[];
  /** `PATH` as the command started, before installers appended to it. */
  originalPath: string | undefined;
  /** Lines for recommended capabilities not installed. */
  deferred: string[];
  warnings: number;
}

function durationText(ms: number): string {
  return formatDuration(ms) ?? "<1s";
}

export function formatSummary(input: SummaryInput): string[] {
  const count = (status: InstallRequirementResult["status"]) =>
    input.results.filter((result) => result.status === status).length;
  const installed = count("installed");
  const pluginChanges = input.plugins.filter((plugin) => plugin.status === "installed");
  const next = nextStepCommands(input.context)
    .map((command) => heading(command))
    .join(" or ");
  const nextSuffix = next ? ` · next: ${next}` : "";
  const time = durationText(input.durationMs);

  if (
    installed === 0 &&
    pluginChanges.length === 0 &&
    input.deferred.length === 0 &&
    input.warnings === 0
  ) {
    const total = input.results.length;
    const present = total === 1 ? "1 requirement present" : `All ${total} requirements present`;
    return [`${present} · nothing changed · ${time}${nextSuffix}`];
  }

  const lines = [
    `Done in ${time} · ${count("skipped")} present · ${installed} installed · 0 failed`,
  ];
  for (const plugin of pluginChanges) {
    lines.push(`  plugin   ${plugin.package}@${plugin.resolvedVersion ?? "?"} installed`);
  }
  const byId = new Map(input.requirements.map((requirement) => [requirement.id, requirement]));
  for (const result of input.results) {
    if (result.status !== "installed") continue;
    const item = byId.get(result.id);
    if (!item?.installDir) continue;
    const onPath = isOnPath(item.installDir, input.originalPath);
    lines.push(
      `  ${item.label} installed to ${item.installDir}` +
        (onPath ? "" : ` (not on PATH: add it to PATH or open a new shell)`),
    );
  }
  lines.push(...input.deferred);
  if (next) lines.push(`Next: ${next}`);
  return lines;
}

export interface FailureInput {
  /** Steps that finished before the failure, by label. */
  completed: string[];
  /** `count`: items one failure covers, e.g. plugins failed by one npm run; default 1. */
  failures: { label: string; error: string; action: string; count?: number }[];
  /** A line after the failures on what the failure left undone. */
  note?: string;
  /** Lines for recommended capabilities not installed. */
  deferred?: string[];
}

export function formatFailure(input: FailureInput): string[] {
  const total = input.failures.reduce((sum, failure) => sum + (failure.count ?? 1), 0);
  const lines = [`Install incomplete · ${total} failed`];
  for (const failure of input.failures) {
    lines.push(`  ✗ ${failure.label}`);
    for (const line of failure.error.split("\n")) lines.push(`      ${line}`);
    for (const line of failure.action.split("\n")) lines.push(`    ${line}`);
  }
  if (input.note) lines.push(`  ${input.note}`);
  if (input.completed.length > 0) lines.push(`  done: ${input.completed.join(", ")}`);
  lines.push(...(input.deferred ?? []));
  lines.push(`Then re-run: ${FRAMEWORK_NAME} install`);
  return lines;
}

/**
 * The next action for a failed requirement: its manual command. Verification already looks in
 * the install folder, so a `PATH` hint would never help here.
 */
export function requirementAction(item: Pick<InstallPlanItem, "command">): string {
  return `run it yourself: ${item.command}`;
}
