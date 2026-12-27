import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { gitEnvironment } from "../../runtime/companion-git";
import { frameworkConfigPath } from "../../runtime/framework";
import { ConfigStore, readCompanionConfig } from "../orchestrator/config-store";
import type { CapabilityConfig, TicketFormat } from "../orchestrator/types";
import {
  readWorkflow,
  WORKFLOW_BRANCH_VERSION,
  WORKFLOW_FILE,
  type WorkflowBranch,
  type WorkflowVerdict,
} from "../workflow/declaration";
import {
  parseBranchTemplate,
  type BranchTemplate,
  type BranchTemplateSetting,
} from "../../runtime/branch-template";
import { deliveryCheckout } from "./checkout";
import { escapeRegExp } from "../../runtime/escape-regexp";

export type { TicketFormat };

const execFileAsync = promisify(execFile);

export type ProtectionReason = "default" | "pattern";

export interface BranchProtection {
  protected: boolean;
  reason: ProtectionReason | null;
}

export interface ProtectionOptions {
  defaultBranch: string;
  /** Configured glob patterns; `*` stays within one path segment, `**` crosses segments. */
  patterns: readonly string[];
}

function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("**")
    .map((part) => part.split("*").map(escapeRegExp).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

export function classifyBranch(branch: string, options: ProtectionOptions): BranchProtection {
  if (branch === options.defaultBranch) return { protected: true, reason: "default" };
  if (options.patterns.some((pattern) => globToRegExp(pattern).test(branch))) {
    return { protected: true, reason: "pattern" };
  }
  return { protected: false, reason: null };
}

export interface ProtectionSetting {
  patterns: string[];
  diagnostic: string | null;
}

/**
 * The workflow's `branch.protected` when it sets one, else the openspec capability's legacy
 * `protectedBranches`. Read from a declaration invalid elsewhere too, with a diagnostic.
 */
export function configuredProtection(
  capabilities: readonly CapabilityConfig[],
  workflow: WorkflowVerdict,
): ProtectionSetting {
  const openspec = capabilities.find((capability) => capability.name === "openspec");
  const value = openspec?.protectedBranches;
  const branch = declaredBranch(workflow);
  if (branch !== "unusable" && branch?.protected) {
    const ignored =
      value === undefined
        ? null
        : `protectedBranches on the openspec capability is ignored: ${WORKFLOW_FILE} sets branch.protected.`;
    return {
      patterns: branch.protected,
      diagnostic: joinNotes(invalidElsewhere(workflow, "branch.protected"), ignored),
    };
  }
  const patterns = Array.isArray(value)
    ? value.filter((pattern): pattern is string => typeof pattern === "string")
    : [];
  const fallback = patterns.length > 0 ? `protectedBranches ${patterns.join(", ")}` : "no pattern";
  const unusable =
    branch === "unusable" && !workflow.ok
      ? `${workflow.file} is invalid, so its branch.protected is not used; ${fallback} applies.`
      : null;
  const dropped = droppedKey(workflow, (path) => path === "branch.protected", fallback);
  return { patterns, diagnostic: unusable ?? dropped };
}

const joinNotes = (...notes: Array<string | null>): string | null =>
  notes.filter(Boolean).join(" ") || null;

export interface TicketSetting {
  format: TicketFormat;
  diagnostic: string | null;
}

function declaredBranch(workflow: WorkflowVerdict): WorkflowBranch | undefined | "unusable" {
  if (workflow.ok) return workflow.workflow?.branch;
  if (workflow.branch === undefined) return "unusable";
  return workflow.branch ?? undefined;
}

/** The `branch.ticket` the workflow declares, which overrides the openspec capability's `ticket`. */
function workflowTicketFormat(workflow: WorkflowVerdict): TicketFormat | undefined {
  const branch = declaredBranch(workflow);
  return branch === "unusable" ? undefined : branch?.ticket;
}

const breaksTemplate = (path: string): boolean =>
  path.startsWith("branch.") && path !== "branch.ticket" && path !== "branch.protected";

function droppedKey(
  workflow: WorkflowVerdict,
  dropped: (path: string) => boolean,
  fallback: string,
): string | null {
  if (workflow.ok) return null;
  const broken = workflow.problems.find(({ path }) => dropped(path));
  return broken === undefined
    ? null
    : `${workflow.file} has an invalid ${broken.path}, so it is not used; ${fallback} applies.`;
}

function invalidElsewhere(workflow: WorkflowVerdict, setting: string): string | null {
  if (workflow.ok) return null;
  return workflow.file === WORKFLOW_FILE
    ? `${workflow.file} is invalid; its ${setting} still applies, the rest of it does not.`
    : `${workflow.file} is invalid; the ${setting} in ${WORKFLOW_FILE} still applies.`;
}

/**
 * The workflow's `branch.ticket` when it sets one, else the openspec capability's legacy `ticket`;
 * absent or unknown means `none`. Read from a declaration invalid elsewhere too, with a diagnostic.
 */
export function configuredTicketFormat(
  capabilities: readonly CapabilityConfig[],
  workflow: WorkflowVerdict,
): TicketSetting {
  const value = capabilities.find((capability) => capability.name === "openspec")?.ticket;
  const branch = declaredBranch(workflow);
  const unusable =
    branch === "unusable" && !workflow.ok
      ? `${workflow.file} is invalid, so its branch.ticket is not used.`
      : null;
  const ticket = workflowTicketFormat(workflow);
  if (ticket !== undefined) {
    const ignored =
      value === undefined
        ? null
        : `ticket on the openspec capability is ignored: ${WORKFLOW_FILE} sets branch.ticket.`;
    const diagnostic = joinNotes(invalidElsewhere(workflow, "branch.ticket"), ignored);
    return { format: ticket, diagnostic };
  }
  const legacy = legacyTicket(value);
  const dropped = droppedKey(
    workflow,
    (path) => path === "branch.ticket",
    `ticket ${legacy.format}`,
  );
  return { format: legacy.format, diagnostic: joinNotes(legacy.diagnostic, unusable, dropped) };
}

function legacyTicket(value: unknown): TicketSetting {
  if (value === undefined || value === "none") return { format: "none", diagnostic: null };
  if (value === "jira") return { format: "jira", diagnostic: null };
  return {
    format: "none",
    diagnostic: `Unknown ticket setting ${JSON.stringify(value)} on the openspec capability; expected none or jira, so tickets are off.`,
  };
}

const BRANCH_FLOOR = `which needs engines.mate ">=${WORKFLOW_BRANCH_VERSION}" or later in .mate/config/framework.yaml; without the openspec capability, ${WORKFLOW_FILE} also declares its stages`;

export const TICKETS_OFF = `tickets are off for this companion; set branch.ticket: jira in ${WORKFLOW_FILE}, ${BRANCH_FLOOR}.`;

export type KindSetting = Pick<ConfiguredBranchTemplate, "kinds" | "fallbackDiagnostic">;

export function unusableKind(kind: string, { kinds, fallbackDiagnostic }: KindSetting): string {
  if (kinds.length === 0) {
    if (fallbackDiagnostic) return `--kind ${kind} names no branch: ${fallbackDiagnostic}`;
    return `--kind ${kind} names no branch: the branch template has no {kind}; set branch.template with {kind} and branch.kinds in ${WORKFLOW_FILE}, ${BRANCH_FLOOR}.`;
  }
  return `unknown kind ${kind}; the branch template's kinds are ${kinds.join(", ")}.`;
}

export async function companionTicketFormat(companionPath: string): Promise<TicketFormat> {
  const config = await readCompanionConfig(companionPath);
  return configuredTicketFormat(config.capabilities ?? [], readWorkflow(companionPath)).format;
}

/**
 * {@link companionTicketFormat} for a command that writes nothing: a missing `framework.yaml` is
 * not created, and one that cannot be read leaves the workflow's `branch.ticket` alone to decide.
 */
export async function readOnlyTicketFormat(companionPath: string): Promise<TicketFormat> {
  const store = new ConfigStore(frameworkConfigPath(companionPath));
  const config = await store.loadForSetup().catch(() => null);
  return configuredTicketFormat(config?.capabilities ?? [], readWorkflow(companionPath)).format;
}

export interface StepModelSetting {
  on: boolean;
  diagnostic: string | null;
}

/** The openspec capability's `stepModels` setting; only `true` turns recording on. */
export function configuredStepModels(capabilities: readonly CapabilityConfig[]): StepModelSetting {
  const value = capabilities.find((capability) => capability.name === "openspec")?.stepModels;
  if (value === true) return { on: true, diagnostic: null };
  if (value === undefined || value === false) return { on: false, diagnostic: null };
  return {
    on: false,
    diagnostic: `Unknown stepModels setting ${JSON.stringify(value)} on the openspec capability; only true records Step Models.`,
  };
}

export interface ConfiguredBranchTemplate extends BranchTemplateSetting {
  /**
   * Set when a configured template is invalid or unreadable and a fallback applies; it explains
   * empty `kinds` on a `--kind` refusal. Null when the configured template applies.
   */
  fallbackDiagnostic: string | null;
  /** The openspec capability's template the workflow's replaces; its branches are still found. */
  replaced?: BranchTemplate;
}

/**
 * The workflow's `branch` naming when it sets one, else the openspec capability's legacy
 * `branchTemplate`, else the default. Read from a declaration invalid elsewhere too, with a
 * diagnostic; an invalid `branch` section is not used, with a diagnostic.
 */
export function configuredBranchTemplate(
  capabilities: readonly CapabilityConfig[],
  workflow: WorkflowVerdict,
): ConfiguredBranchTemplate {
  const openspec = capabilities.find((capability) => capability.name === "openspec");
  const legacy = parseBranchTemplate(openspec?.branchTemplate);
  const branch = declaredBranch(workflow);
  const fellBack = (note: string | null): ConfiguredBranchTemplate => {
    const diagnostic = joinNotes(legacy.diagnostic, note);
    return { ...legacy, diagnostic, fallbackDiagnostic: diagnostic };
  };
  if (branch === "unusable") {
    const file = workflow.ok ? WORKFLOW_FILE : workflow.file;
    return fellBack(
      `${file} is invalid, so its branch naming is not used; ${legacy.template} applies.`,
    );
  }
  if (branch?.template === undefined) {
    return fellBack(droppedKey(workflow, breaksTemplate, legacy.template));
  }
  const ignored =
    openspec?.branchTemplate === undefined
      ? null
      : `branchTemplate on the openspec capability is ignored for new branches: ${WORKFLOW_FILE} sets branch.template. Existing branches are still found by it; keep it until they are recorded or merged.`;
  return {
    template: branch.template,
    kinds: [...branch.kinds],
    diagnostic: joinNotes(invalidElsewhere(workflow, "branch naming"), ignored),
    fallbackDiagnostic: null,
    ...(openspec?.branchTemplate !== undefined && legacy.template !== branch.template
      ? { replaced: legacy.template }
      : {}),
  };
}

export async function companionBranchTemplate(
  companionPath: string,
): Promise<ConfiguredBranchTemplate> {
  const config = await readCompanionConfig(companionPath);
  return configuredBranchTemplate(config.capabilities ?? [], readWorkflow(companionPath));
}

/** {@link companionBranchTemplate} for a command that writes nothing, as {@link readOnlyTicketFormat}. */
export async function readOnlyBranchTemplate(
  companionPath: string,
): Promise<ConfiguredBranchTemplate> {
  const store = new ConfigStore(frameworkConfigPath(companionPath));
  const config = await store.loadForSetup().catch(() => null);
  return configuredBranchTemplate(config?.capabilities ?? [], readWorkflow(companionPath));
}

/** Read-only local Git queries against a Working Repository. Nothing here touches the network. */
export interface WorkingRepoGit {
  /** Checked-out branch, or null in a detached HEAD. */
  currentBranch(): Promise<string | null>;
  /** `origin/HEAD`, then an existing `origin/main` or `origin/master`, then `init.defaultBranch`, then `main`. */
  defaultBranch(): Promise<string>;
  /** The `origin` remote URL, or null without one. */
  remoteUrl(): Promise<string | null>;
  /** One-line summaries of commits on HEAD that no remote-tracking branch contains. */
  unpushedCommits(): Promise<string[]>;
  /** True when the branch exists locally or as `origin/<branch>`. */
  branchExists(branch: string): Promise<boolean>;
  /** True when the ref (`refs/heads/<b>`, `refs/remotes/origin/<b>`) resolves. */
  hasRef(ref: string): Promise<boolean>;
  /** Full names of the refs under the given prefixes; empty when Git fails. */
  listRefs?(prefixes: string[]): Promise<string[]>;
}

export function workingRepoGit(repoPath: string): WorkingRepoGit {
  const run = async (...args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd: repoPath,
        env: gitEnvironment(),
      });
      return stdout.trim();
    } catch {
      return null;
    }
  };

  const { hasRef, listRefs, defaultBranch } = deliveryCheckout(repoPath);

  const currentBranch = async (): Promise<string | null> =>
    (await run("symbolic-ref", "--quiet", "--short", "HEAD")) || null;

  return {
    currentBranch,
    defaultBranch,
    async remoteUrl() {
      return (await run("remote", "get-url", "origin")) || null;
    },
    async unpushedCommits() {
      const log = await run("log", "--oneline", "HEAD", "--not", "--remotes");
      return log ? log.split("\n").filter(Boolean) : [];
    },
    async branchExists(branch: string) {
      return (
        (await hasRef(`refs/heads/${branch}`)) || (await hasRef(`refs/remotes/origin/${branch}`))
      );
    },
    hasRef,
    listRefs,
  };
}
