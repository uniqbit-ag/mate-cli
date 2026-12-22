import type { GlobalConfigStore } from "./global-config-store";
import type { ProjectionFile } from "../../runtime/projection";
import type { RenderedRuntimeDocument, WrapRuntime } from "../../runtime/runtime-document-manifest";
import type { ExcludeEditResult } from "../../tools/setup/working-repo-local-state";
import type { CompanionSource, FrameworkConfig, LinkedRepository } from "./types";

/**
 * `owned` — Mate created the whole path; removal deletes it. `merged` — Mate
 * maintains a marked region inside a path a human may also author; removal
 * strips exactly that region and rewrites nothing else.
 */
export type ProjectionEntryKind = "owned" | "merged";

/** What the caller is doing, not which files it wants. */
export type ProjectionScope = "link" | "session" | "launch" | "workspace" | "wrap";

export type ProjectionEntryId =
  | "git-excludes"
  | "projection-root"
  | "companion-link"
  | "repo-local-framework"
  | "repo-local-registry"
  | "projection-pair"
  | "openspec-store-exclude"
  | "openspec-store-pointer"
  | "claude-skill-links"
  | "claude-command-links"
  | "workspace-document"
  | "capability-excludes"
  | "claude-working-settings"
  | "legacy-tokensave-claude-md"
  | "claude-runtime-document"
  | "claude-local-mcp-document"
  | "mcp-runtime-document"
  | "opencode-runtime-document"
  | "agy-hooks-document"
  | "agy-mcp-document"
  | "pi-extension-shim"
  | "agy-companion-copies"
  | "opencode-companion-copies";

export interface ProjectionInput {
  repoPath: string;
  companionPath?: string;
  /** Every companion folder the workspace document lists, in order; `[companionPath]` when absent. */
  workspaceCompanionPaths?: string[];
  repository?: LinkedRepository;
  source?: CompanionSource;
  config?: FrameworkConfig;
  /** Which companion paths Mate registered. */
  globalConfigStore?: GlobalConfigStore;
  /** Rendered by the active Runtime Surfaces; placed by the `wrap` scope's entries. */
  runtimeDocuments?: readonly RenderedRuntimeDocument[];
  /** Restricts runtime-tagged entries to these runtimes; every runtime when absent. */
  runtimes?: readonly WrapRuntime[];
}

export interface ProjectionRemovalInput {
  repoPath: string;
  /** Companion paths Mate registered; only those are Mate's to strip. */
  registeredCompanionPaths?: string[];
}

export type ProjectionWriteState = "written" | "current" | "skipped";
export type ProjectionRemoveState = "removed" | "absent" | "retained" | "covered";

/** Repo-relative paths an entry maintaining several files wrote or withdrew. */
export interface ProjectionChangedPaths {
  written: string[];
  removed: string[];
}

/**
 * What a write may return instead of a bare state, when it has something to
 * tell the operator. The entry reports; it never prints — the caller presents
 * warnings and changed paths without knowing which entry produced them.
 */
export interface ProjectionWriteReport {
  state: ProjectionWriteState;
  warnings?: string[];
  changed?: ProjectionChangedPaths;
}

/**
 * What a `self` removal may return instead of a bare state, when it kept
 * shared exclude lines another Checkout of the clone still needs: `retained`
 * when it kept everything it would have removed, `removed` when only part.
 * Also how a removal that has only warnings reports them.
 */
export interface ProjectionRemovalReport {
  state: "removed" | "retained" | "absent";
  kept: string[];
  /** Paths of the Checkouts that still need them. */
  keptFor: string[];
  warnings?: string[];
}

export type ProjectionSelfRemoval = "removed" | "absent" | ProjectionRemovalReport;

/** A write state carrying warnings; the bare state when there are none. */
export function writeWithWarnings(
  written: ProjectionWriteState | ProjectionWriteReport,
  warnings: readonly string[],
): ProjectionWriteState | ProjectionWriteReport {
  if (warnings.length === 0) return written;
  if (typeof written === "string") return { state: written, warnings: [...warnings] };
  return { ...written, warnings: [...(written.warnings ?? []), ...warnings] };
}

/** A removal state carrying warnings; the bare state when there are none. */
export function removalWithWarnings(
  removed: ProjectionSelfRemoval,
  warnings: readonly string[],
): ProjectionSelfRemoval {
  if (warnings.length === 0) return removed;
  if (typeof removed === "string") {
    return { state: removed, kept: [], keptFor: [], warnings: [...warnings] };
  }
  return { ...removed, warnings: [...(removed.warnings ?? []), ...warnings] };
}

export function excludeRemovalReport(result: ExcludeEditResult): ProjectionSelfRemoval {
  if (result.kept.length === 0) return result.changed ? "removed" : "absent";
  return {
    state: result.changed ? "removed" : "retained",
    kept: result.kept,
    keptFor: result.keptFor,
  };
}

/**
 * Every entry names its inverse. `self` removes its own path, `entry` is covered
 * by another entry's removal, `retained` is deliberately left behind and says
 * why — so a path is never merely absent from removal.
 */
export type ProjectionEntryRemoval =
  | {
      readonly by: "self";
      remove(input: ProjectionRemovalInput): Promise<ProjectionSelfRemoval>;
      /** What removing this path deliberately leaves outside the repository, named in the outcome. */
      readonly retains?: string;
    }
  | { readonly by: "entry"; readonly entry: ProjectionEntryId }
  | { readonly by: "retained"; readonly because: string };

export interface ProjectionEntry {
  readonly id: ProjectionEntryId;
  readonly kind: ProjectionEntryKind;
  /** Repo-relative, POSIX separators. An entry spanning siblings names its primary. */
  readonly path: string;
  readonly scopes: readonly ProjectionScope[];
  /** Set on entries that belong to one Agent Runtime; see {@link ProjectionInput.runtimes}. */
  readonly runtime?: WrapRuntime;
  /** `skipped` when an input this entry needs was not supplied. */
  write(input: ProjectionInput): Promise<ProjectionWriteState | ProjectionWriteReport>;
  /**
   * Whether a failed write is reported without failing the operation that
   * triggered the projection. Only for an entry something else already covers.
   */
  readonly degradable?: boolean;
  readonly removal: ProjectionEntryRemoval;
  /** Whether `unwrap` withdraws this entry in addition to recorded documents. */
  readonly removeOnUnwrap?: boolean;
  /**
   * Whether the entry is on disk. Defaults to `path` existing, which is only
   * the truth for an `owned` entry: a `merged` entry shares its host path with
   * the human and must answer for its region alone.
   */
  present?(repoPath: string): Promise<boolean>;
}

export interface ProjectionEntryOutcome {
  id: ProjectionEntryId;
  path: string;
  kind: ProjectionEntryKind;
  state: ProjectionWriteState | ProjectionRemoveState | "failed";
  error?: Error;
  degradable?: boolean;
  /** The entry's runtime tag; absent for runtime-neutral entries. */
  runtime?: WrapRuntime;
  warnings?: string[];
  /** Present only when the entry wrote or withdrew paths it reports one by one. */
  changed?: ProjectionChangedPaths;
  /** Present only on a removal that leaves something outside the repository behind. */
  retains?: string;
  /** Present only on a removal that kept shared exclude lines for other Checkouts. */
  kept?: string[];
  /** The paths of those Checkouts. */
  keptFor?: string[];
}

export interface ProjectionResult {
  root: string;
  scope: ProjectionScope;
  outcomes: ProjectionEntryOutcome[];
  /** About the pass rather than one entry, such as records the manifest had ignored. */
  warnings: string[];
}

export interface ProjectionRemovalResult {
  root: string;
  outcomes: ProjectionEntryOutcome[];
  /** About the pass rather than one entry, such as records the manifest had ignored. */
  warnings: string[];
}

export interface ProjectionEntryPresence {
  id: ProjectionEntryId;
  path: string;
  kind: ProjectionEntryKind;
  present: boolean;
}

export interface ProjectionDescription {
  root: string;
  entries: ProjectionEntryPresence[];
  projection: ProjectionFile | null;
}

/** Skips a degradable entry's failure: it never fails a pass, only shows in the outcomes. */
export function firstFailure(outcomes: ProjectionEntryOutcome[]): ProjectionEntryOutcome | null {
  return outcomes.find((outcome) => outcome.state === "failed" && !outcome.degradable) ?? null;
}

export function entryFailureMessage(outcome: ProjectionEntryOutcome, repositoryId: string): string {
  const reason = outcome.error?.message ?? "projection failed";
  const target = outcome.id === "projection-pair" ? "the projection" : outcome.path;
  return `failed to write ${target} for ${repositoryId}: ${reason}`;
}
