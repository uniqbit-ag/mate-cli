import type { CapabilityConfig, LinkedRepository } from "../../../../lib/orchestrator/types";
import type { PublicationHoldCache } from "./openspec";

export interface FinishContext {
  companionPath: string;
  repositoryId: string;
  repository?: LinkedRepository;
  /**
   * The companion's uncommitted paths (porcelain). Without it, publication cannot tell
   * which other archives are pending and skips the shared-spec check.
   */
  changedPaths?: () => Promise<string[]>;
  /** Shared by every publication of one run; a fresh memo per call without it. */
  holdCache?: PublicationHoldCache;
}

export interface Produced {
  /** Dated/immutable anchor, e.g. `2026-07-14-my-change`. */
  anchorName: string;
  /** Pathspecs the publication commit stages — and nothing outside them. */
  commitPaths: string[];
  /** Whole commit subject; defaults to `chore(<type>): finish <anchorName>`. */
  commitSubject?: string;
  /** Commit trailers, e.g. `Mate-Artifact: openspec/<anchor>`; a `Mate-Transaction` is always added. */
  trailers?: Record<string, string>;
  /** Published anyway, but reported: e.g. a legacy archive whose merge was not checked. */
  warning?: string;
}

export type ResolveResult = { ok: true; resolved: Produced } | { ok: false; message: string };

export interface ArtifactFinisher {
  readonly type: string;
  readonly disabledReason: string;
  isEnabled(capabilities: CapabilityConfig[]): boolean;
  /**
   * Resolve a target — a dated anchor or an unambiguous artifact name — to the already
   * produced outputs. Mutates nothing a failure would have to undo.
   */
  resolve(target: string): Promise<ResolveResult>;
  /** Optional capability sync scoped to this finisher; resolves false on failure. */
  capSync?(): Promise<boolean>;
}

export type FinisherFactory = (context: FinishContext) => ArtifactFinisher;
