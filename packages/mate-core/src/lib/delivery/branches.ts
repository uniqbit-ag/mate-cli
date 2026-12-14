import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readCompanionConfig } from "../orchestrator/config-store";
import type { CapabilityConfig, TicketFormat } from "../orchestrator/types";
import {
  readWorkflow,
  WORKFLOW_FILE,
  type WorkflowBranch,
  type WorkflowVerdict,
} from "../workflow/declaration";
import { parseBranchTemplate, type BranchTemplateSetting } from "../../runtime/branch-template";
import { deliveryCheckout } from "./checkout";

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
    .map((part) =>
      part
        .split("*")
        .map((literal) => literal.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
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

/** Protected-branch patterns from the companion's openspec capability config. */
export function configuredProtectedPatterns(capabilities: readonly CapabilityConfig[]): string[] {
  const openspec = capabilities.find((capability) => capability.name === "openspec");
  const patterns = openspec?.protectedBranches;
  return Array.isArray(patterns)
    ? patterns.filter((pattern): pattern is string => typeof pattern === "string")
    : [];
}

export interface TicketSetting {
  format: TicketFormat;
  diagnostic: string | null;
}

/**
 * The workflow's `branch` section, also from a declaration invalid elsewhere; `unusable` when the
 * declaration is invalid and the section is too, or cannot be read.
 */
function declaredBranch(workflow: WorkflowVerdict): WorkflowBranch | undefined | "unusable" {
  if (workflow.ok) return workflow.workflow?.branch;
  if (workflow.branch === undefined) return "unusable";
  return workflow.branch ?? undefined;
}

/** The `branch.ticket` the workflow declares, which overrides the openspec capability's `ticket`. */
export function workflowTicketFormat(workflow: WorkflowVerdict): TicketFormat | undefined {
  const branch = declaredBranch(workflow);
  return branch === "unusable" ? undefined : branch?.ticket;
}

/** Diagnostic for a `branch` key the declaration sets but that is invalid and so dropped. */
function droppedKey(
  workflow: WorkflowVerdict,
  keys: readonly string[],
  fallback: string,
): string | null {
  if (workflow.ok) return null;
  const broken = keys.find((key) =>
    workflow.problems.some(({ path }) => path.startsWith(`branch.${key}`)),
  );
  return broken === undefined
    ? null
    : `${workflow.file} has an invalid branch.${broken}, so it is not used; ${fallback} applies.`;
}

/** Diagnostic for an invalid declaration whose `branch` section is still read. */
function invalidElsewhere(workflow: WorkflowVerdict, setting: string): string | null {
  return workflow.ok
    ? null
    : `${workflow.file} is invalid; its ${setting} still applies, the rest of it does not.`;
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
    const diagnostic = [invalidElsewhere(workflow, "branch.ticket"), ignored].filter(Boolean);
    return { format: ticket, diagnostic: diagnostic.join(" ") || null };
  }
  const legacy = legacyTicket(value);
  const dropped = droppedKey(workflow, ["ticket"], `ticket ${legacy.format}`);
  const diagnostic = [legacy.diagnostic, unusable, dropped].filter(Boolean).join(" ") || null;
  return { format: legacy.format, diagnostic };
}

function legacyTicket(value: unknown): TicketSetting {
  if (value === undefined || value === "none") return { format: "none", diagnostic: null };
  if (value === "jira") return { format: "jira", diagnostic: null };
  return {
    format: "none",
    diagnostic: `Unknown ticket setting ${JSON.stringify(value)} on the openspec capability; expected none or jira, so tickets are off.`,
  };
}

/** Why `--ticket` is refused while the companion's tickets are off. */
export const TICKETS_OFF = `tickets are off for this companion; set branch.ticket: jira in ${WORKFLOW_FILE}, or, when it sets no branch.ticket, run mate companion setup --ticket jira.`;

/**
 * The kinds `--kind` may take; `diagnostic` is the setting's `fallbackDiagnostic`, set only when a
 * configured template is not used.
 */
export type KindSetting = Pick<BranchTemplateSetting, "kinds" | "diagnostic">;

/**
 * Why `--kind` is refused: the effective template has no `{kind}` (`kinds` empty), named by the
 * diagnostic when a configured template fell back, or does not list the kind.
 */
export function unusableKind(kind: string, { kinds, diagnostic }: KindSetting): string {
  if (kinds.length === 0) {
    if (diagnostic) return `--kind ${kind} names no branch: ${diagnostic}`;
    return `--kind ${kind} names no branch: the branch template has no {kind}; set branch.template with {kind} and branch.kinds in ${WORKFLOW_FILE} to use one. Without that file, copy the built-in workflow, src/templates/workflows/openspec.yaml in @uniqbit/mate-core, there first.`;
  }
  return `unknown kind ${kind}; the branch template's kinds are ${kinds.join(", ")}.`;
}

/** The ticket format a companion configures, as `mate artifact link` reads it. */
export async function companionTicketFormat(companionPath: string): Promise<TicketFormat> {
  const config = await readCompanionConfig(companionPath);
  return configuredTicketFormat(config.capabilities ?? [], readWorkflow(companionPath)).format;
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

/** The openspec capability's `branchTemplate`; absent or invalid means the default. */

/** A branch template setting, with why a configured one fell back. */
export interface ConfiguredBranchTemplate extends BranchTemplateSetting {
  /**
   * Set when a configured template is invalid or unreadable and a fallback applies; it explains
   * empty `kinds` on a `--kind` refusal. Null when the configured template applies.
   */
  fallbackDiagnostic: string | null;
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
    const diagnostic = [legacy.diagnostic, note].filter(Boolean).join(" ") || null;
    return { ...legacy, diagnostic, fallbackDiagnostic: diagnostic };
  };
  if (branch === "unusable") {
    const file = workflow.ok ? WORKFLOW_FILE : workflow.file;
    return fellBack(
      `${file} is invalid, so its branch naming is not used; ${legacy.template} applies.`,
    );
  }
  if (branch?.template === undefined) {
    return fellBack(droppedKey(workflow, ["template", "kinds"], legacy.template));
  }
  const ignored =
    openspec?.branchTemplate === undefined
      ? null
      : `branchTemplate on the openspec capability is ignored: ${WORKFLOW_FILE} sets branch.template.`;
  const diagnostic = [invalidElsewhere(workflow, "branch naming"), ignored].filter(Boolean);
  return {
    template: branch.template,
    kinds: [...branch.kinds],
    diagnostic: diagnostic.join(" ") || null,
    fallbackDiagnostic: null,
  };
}

/** The Delivery Branch template and kinds a companion configures, with its diagnostic. */
export async function companionBranchTemplate(
  companionPath: string,
): Promise<ConfiguredBranchTemplate> {
  const config = await readCompanionConfig(companionPath);
  return configuredBranchTemplate(config.capabilities ?? [], readWorkflow(companionPath));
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
      const { stdout } = await execFileAsync("git", args, { cwd: repoPath });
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
