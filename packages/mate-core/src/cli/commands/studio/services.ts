import type { FrictionView, FrictionViewDays } from "../../../lib/friction/view/model";
import type { FrictionState, MarkState } from "../../../runtime/friction-vocabulary";
import type { UsageRequest } from "../../../lib/usage/cache";
import type { UsageResponse } from "../../../lib/usage/types";
import type { StudioSpecGraph } from "./graph";
import type {
  McpManagerPreview,
  McpManagerSaveResult,
  McpManagerState,
  McpManagerView,
} from "./mcp-manager";
import type { StoredReport } from "./reports";
import type { StudioServiceSummary } from "./service-host";
import type { SkillAgent, SkillPreview } from "./skill-files";
import type { StudioModePolicy } from "./selection";
import type { VaultConflict, VaultSaved } from "./vault";
import type { StudioPage } from "./views/model";
import type { MdNode } from "./views/vault/markdown-tree";
import type { VaultEntry, VaultView, VaultViewRequest } from "./views/vault/view";
import type { StudioWorkPayload, WorkRequest, WorkResult } from "./work";

/**
 * What Studio's application may ask of the server it runs in. Core creates one
 * instance per server and hands it to every application request as context, so
 * Studio never constructs a service, reads a companion or starts a process itself.
 */
export interface StudioServices {
  /** Whether saves and Workset changes are enabled (`--writable`). */
  readonly writable: boolean;
  /** The plugin services this Studio mounted, with their views. */
  services(): StudioServiceSummary[];
  /**
   * Whether removing the companion only unregisters it: with a service's companion source,
   * Studio deletes only folders inside that source's folder.
   */
  keepsFolder(companionPath: string): boolean;
  /** The companion's path with links followed, as the chat's sandbox resolves it. */
  physicalPath(companionPath: string): string;
  /** Whether a mounted service adds companions by Git URL (its `companions` source). */
  addsCompanions(): boolean;
  /** The startup profile's Studio modes; every page selection is resolved through it. */
  readonly modePolicy: StudioModePolicy;
  /** Everything one view is derived from, for the address that asked for it. */
  page(url: URL): Promise<StudioPage>;
  /**
   * A plugin service's route (`/api/plugins/<id>/…`), called from a server function. The
   * caller's own guard stands for origin and token; the route's `writable` refusal applies.
   */
  callService(request: Request): Promise<Response>;
  /** The Work view's model for a registered companion; reads local Git refs only. */
  work(companionDigest: string): Promise<StudioWorkPayload>;
  /**
   * One Work action, rechecked on the server: write mode, Workset and ownership. A refusal
   * is a typed result, never a partial write.
   */
  workAction(companionDigest: string, request: WorkRequest): Promise<WorkResult>;
  /** The vault page: the bounded tree and the open folder or file. */
  vault(companionDigest: string, request: VaultViewRequest): Promise<VaultView>;
  /** A folder's entries, when first expanded; `null` when the listed tree lacks it. */
  vaultChildren(
    companionDigest: string,
    dir: string,
  ): Promise<{ entries: VaultEntry[]; generation: number } | null>;
  /** Files matching a name filter over the whole listed tree, bounded. */
  vaultMatches(
    companionDigest: string,
    query: string,
  ): Promise<{ shown: VaultEntry[]; total: number; generation: number }>;
  /** Unsaved editor text rendered as the file at `path` would be; reads and writes nothing. */
  vaultPreview(companionDigest: string, path: string, content: string): Promise<MdNode[]>;
  /** Saves (or, without a token, creates) a markdown file; a stale token is a conflict, not an error. */
  vaultSave(
    companionDigest: string,
    path: string,
    content: string,
    token?: string,
  ): Promise<VaultSaved | VaultConflict>;
  /** The companion's MCP servers, groups and audience selections; variables by name and set state, never a value. */
  mcpManager(companionDigest: string): Promise<McpManagerView>;
  /** Effective sets and variable states for unsaved state, or core's validation error; reads and writes nothing. */
  mcpManagerPreview(companionDigest: string, next: McpManagerState): Promise<McpManagerPreview>;
  /** Saves the whole next state; needs `writable`. A stale token is a conflict, not an error. */
  mcpManagerSave(
    companionDigest: string,
    next: McpManagerState,
    token: string,
  ): Promise<McpManagerSaveResult>;
  /** The spec graph of the companion's canonical specs and archives; read-only, rebuilt when they change. */
  graph(companionDigest: string): Promise<StudioSpecGraph>;
  /** A registered companion's published reports, newest first; no paths or content. */
  reports(companionDigest: string): Promise<StoredReport[]>;
  /** Read-only, explicitly refreshed usage; never collected for unrelated views. */
  usage(companionDigest: string, request: UsageRequest): Promise<UsageResponse>;
  /** The friction recorded for a registered companion on this machine; read-only. */
  friction(companionDigest: string, request: { days: FrictionViewDays }): Promise<FrictionView>;
  /** This machine's Friction Switch alone: reads no Friction Log and writes nothing. */
  frictionRecording(): Promise<{ recording: boolean }>;
  /**
   * Sets this machine's Friction Switch. Needs no `writable`: it writes only the switch's
   * settings file, never a companion, repository, registry or log.
   */
  setFrictionRecording(recording: boolean): Promise<{ recording: boolean }>;
  /**
   * Sets or, with `open`, clears a fingerprint's or Free Report's Friction State, as
   * `mate friction mark` does, by `studio`. Needs no `writable`: it writes only the state file.
   * A refusal is an answer, not an error.
   */
  markFriction(
    target: string,
    state: MarkState,
    input: { note?: string; link?: string },
  ): Promise<FrictionMarkResult>;
  /** One installed skill's files and one of them rendered (SKILL.md by default); read-only. */
  skillPreview(
    companionDigest: string,
    agent: SkillAgent,
    name: string,
    file?: string,
  ): Promise<SkillPreview>;
  /**
   * Deletes a registered companion's folder and unregisters it, or only unregisters a stale
   * one whose folder is gone; not recoverable. Needs `writable`, and refuses the companion
   * Studio was started for.
   */
  deleteCompanion(companionDigest: string): Promise<{ deletedFolder: boolean }>;
  /**
   * Adds a companion to Studio's registry, by Git URL (a service's companion source fetches it)
   * or by the absolute path of a folder Studio can read (registered in place). Needs `writable`
   * and a service's companion source.
   * A refusal is an answer, not an error; `tokenKey` names the Git token that would unlock a
   * private URL.
   */
  addCompanion(input: CompanionAddInput): Promise<CompanionAddResult>;
}

export type FrictionMarkResult =
  | { ok: true; state: FrictionState | null }
  | { ok: false; reason: string };

export type CompanionAddInput = { kind: "url"; url: string } | { kind: "path"; path: string };

export type CompanionAddResult =
  | { ok: true; digest: string; existing: boolean }
  | { ok: false; reason: string; tokenKey?: string };

/** The request context Studio's application receives from core on every request. */
export interface StudioRequestContext {
  studio: StudioServices;
}
