import type { StudioConnection } from "../../cli/commands/studio/connection";

/** Service API version this contract describes. Grows only on breaking changes. */
export type ServiceApiVersion = 1;

export type ServiceConnection = { kind: "socket"; path: string } | { kind: "url"; url: string };

/** A top-level command, `<distribution> <name> …`. Built-in commands always win. */
export interface ServiceCommand {
  name: string;
  /** One line per usage form for `mate help`, without the distribution name. */
  usage: string[];
  /** Receives every argument after the command name. Runs without companion or install gates. */
  run(argv: string[]): Promise<void>;
}

export interface PluginService {
  apiVersion: ServiceApiVersion;
  /** Namespace of its routes (`/api/plugins/<id>/`) and views; lowercase kebab-case. */
  id: string;
  label: string;
  command?: ServiceCommand;
  /**
   * The daemon's connection, read from the environment Studio starts in. `null` means the
   * daemon is not there: Studio then leaves the service out. Absent: the service has no daemon.
   */
  connection?(env: NodeJS.ProcessEnv): ServiceConnection | null;
  /** Called once per Studio server after the connection resolved; `null` contributes nothing. */
  studio?(
    host: StudioServiceHost,
  ): StudioServiceContribution | null | Promise<StudioServiceContribution | null>;
}

export interface StudioServiceHost {
  apiVersion: ServiceApiVersion;
  /** The resolved daemon connection; `null` for a service without one. */
  connection: ServiceConnection | null;
  /**
   * Studio binds a loopback address with no public origin and no allowed hosts. A port forward
   * or proxy in front of it stays invisible. Absent in a Mate older than this field: treat as
   * not local.
   */
  localOnly?: boolean;
  /**
   * Digests of the registered companions that hold this service's package. Absent on an older
   * Mate and for a service whose package Studio cannot tell.
   */
  heldBy?: readonly string[];
  /** Always `true`; an older Mate reports `false` for a Studio started read-only. */
  writable: boolean;
  /** Launches a service starts skip companion Git synchronization (`--no-git`). */
  noGit: boolean;
  /** The companion Studio was started for, when pinned. */
  launchCompanion: string | null;
  /** The Mate invocation prefix (e.g. `[bun, cli.mjs]`), for commands a service starts. */
  mateCommand: string[];
  env: NodeJS.ProcessEnv;
  /** Path of the registered companion with this digest; throws when none is registered. */
  companionPath(digest: string): Promise<string>;
  /**
   * The registered companion with this digest as Studio's own views read it; `refresh`
   * collects it again first. Throws when none is registered.
   */
  companionSnapshot(
    digest: string,
    options?: { refresh?: boolean },
  ): Promise<StudioCompanionSnapshot>;
  /** The digest Studio addresses a companion path by. */
  companionDigest(companionPath: string): string;
  /** The companion a launch for `digest` targets (the pinned one first); `null` when none. */
  launchTarget(digest: string | null): Promise<string | null>;
  /** Tells open Studio pages that the companion's Workset board changed. */
  boardChanged(companionPath: string): void;
  /** The companion's hosted reports. */
  reports: {
    /** Rejects without a string title and HTML, or above 10 MiB of HTML; cuts the title to 200 characters. */
    publish(
      companionPath: string,
      report: { title: string; html: string },
    ): Promise<{ id: string }>;
    ids(companionPath: string): Promise<string[]>;
  };
  /** Studio has no terminal any more; an older Mate reports its sessions here. */
  terminal: StudioTerminalHost;
}

export interface StudioCompanionSnapshot {
  /**
   * The collected payload, `StudioCompanionPayload` of `@uniqbit/mate-core/studio`; `null`
   * when collecting failed.
   */
  payload: object | null;
  /** Why collecting failed; `null` when it did not. */
  error: string | null;
  /** When it was collected, in ms since the epoch; `null` when it never was. */
  collectedAt: number | null;
}

export type WorksetSessionCloseReason = "returned" | "deleted";

/** Inert: kept so that a service written for an older Mate keeps working. */
export interface StudioTerminalHost {
  /** Always `false`; an older Mate reports `true` for a Studio with a terminal. */
  enabled: boolean;
  /** Absent; an older Mate reports whether it starts terminals for plugins. */
  pluginTerminals?: boolean;
  /** Always empty. */
  sessions(): { id: string; companionPath: string; workset?: { id: string; title: string } }[];
  /** Always empty. */
  busy(): ReadonlySet<string>;
  /** Never calls `listener`. */
  onEnded(listener: (worksetId: string) => void): () => void;
  /** Ends nothing. */
  close(companionPath: string, worksetId: string, reason: WorksetSessionCloseReason): Promise<void>;
}

export interface StudioServiceContribution {
  /** Served below `/api/plugins/<id>/`. */
  routes?: StudioRoute[];
  /** Listed in Studio's navigation. */
  views?: StudioView[];
  /** Adds companions Studio could not reach itself; the first service that offers it owns it. */
  companions?: StudioCompanionSource;
  /** Companions Studio refuses to delete while the service runs for them. */
  pinnedCompanions?: string[];
  /** Called when Studio stops. */
  close?(): Promise<void>;
}

/**
 * How a route is guarded, decided before it runs. `read`: Studio's token where reading needs
 * it; with `private`, always Studio's token and a request from Studio's own page, as for the
 * chat (an older Mate ignores `private`). `write`: same origin and the save token; `writable`
 * is ignored, and an older Mate refuses with that text when Studio is read-only. `socket`: a
 * WebSocket, guarded like a write.
 */
export type StudioRouteAccess =
  | { kind: "read"; private?: boolean }
  | { kind: "write"; writable?: string }
  | { kind: "socket" };

export type StudioRouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface StudioRouteContext {
  /** The path below the service's prefix, starting with `/`. */
  path: string;
  url: URL;
  /** Lifts the idle timeout for a long-lived answer such as server-sent events. */
  keepOpen(): void;
}

/** One route. `HEAD` follows `GET`. */
export interface StudioRoute {
  /** Below the service prefix, starting with `/`; a trailing `/*` also matches every deeper path. */
  path: string;
  methods: Partial<Record<StudioRouteMethod, StudioRouteAccess>>;
  /** Answers an HTTP request; a `socket` method is answered by `socket` instead. */
  handle?(request: Request, context: StudioRouteContext): Promise<Response>;
  /** Accepts a WebSocket upgrade; `null` refuses it. */
  socket?(request: Request, context: StudioRouteContext): StudioSocketHandler | null;
}

export interface StudioSocketPeer {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface StudioSocketHandler {
  open(peer: StudioSocketPeer): void;
  message(data: string | Uint8Array): void;
  close(): void;
}

/**
 * A view in Studio's navigation. With `module`, Studio serves `module.dir` below
 * `/studio/plugins/<id>/` and mounts `module.entry` (an ES module whose `mount` export is
 * {@link StudioViewMount}) at `/plugins/<id>/<view id>`.
 */
export interface StudioView {
  id: string;
  label: string;
  description?: string;
  module?: { dir: string; entry: string };
  /**
   * Path of a `read` GET route of the service (below its prefix) that answers
   * `{ count: number }` for `?companion=<digest>`: how many things in the view wait on the
   * person. Studio shows a count above zero on the view's navigation entry.
   */
  attention?: string;
  /**
   * `"workspace"`: the view fills Studio's main area edge to edge, without Studio's page header
   * (the view shows its own). Default `"page"`.
   */
  layout?: StudioViewLayout;
}

export type StudioViewLayout = "page" | "workspace";

/** What a view module's `mount` export receives in the browser. */
export interface StudioViewMountContext {
  /** Digest of the selected companion; `null` when none is selected. */
  companion: string | null;
  /** The service's route prefix, e.g. `/api/plugins/acme`. */
  apiBase: string;
  /** Always `true`; an older Mate passes `false` when Studio is read-only. */
  writable: boolean;
  /** Studio's connection state; absent in a Studio older than this field. */
  connection?: StudioConnection;
}

/** A view module's `mount` export; returns its unmount. */
export type StudioViewMount = (element: HTMLElement, context: StudioViewMountContext) => () => void;

/** A refusal is an answer; `tokenKey` names the Git token (`host/org`) that would unlock it. */
export type CompanionSourceResult =
  | { ok: true; path: string; existing: boolean }
  | { ok: false; reason: string; tokenKey?: string };

export interface StudioCompanionSource {
  /** Where the service keeps companions it fetched; Studio deletes folders only inside it. */
  folder: string;
  /** Fetches a companion by Git URL into `folder`; core registers it. */
  addByUrl(url: string): Promise<CompanionSourceResult>;
}
