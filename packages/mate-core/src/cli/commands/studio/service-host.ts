import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { logger } from "../../logger";
import { errorMessage } from "../../../runtime/error-message";
import { SERVICE_API_VERSION } from "../../../tools/setup/service-registry";
import type {
  PluginService,
  ServiceConnection,
  StudioCompanionSource,
  StudioRoute,
  StudioRouteAccess,
  StudioServiceContribution,
  StudioServiceHost,
  StudioSocketHandler,
  StudioSocketPeer,
  StudioViewLayout,
  StudioPluginTerminals,
  StudioWorksetSessions,
} from "../../../tools/setup/service";
import { SERVICE_ASSET_PREFIX, SERVICE_ROUTE_PREFIX } from "./routes";

/** A service's view as Studio's navigation lists it; carries no path. */
export interface StudioServiceViewSummary {
  id: string;
  label: string;
  description?: string;
  /** Where the view's module is served from, when the service ships one. */
  moduleUrl?: string;
  /** The service route answering the view's attention count, when it declares one. */
  attentionUrl?: string;
  layout?: StudioViewLayout;
}

/** A mounted service as Studio's application sees it. */
export interface StudioServiceSummary {
  id: string;
  label: string;
  /** Digests of the companions that hold the service's package; absent when unknown. */
  heldBy?: readonly string[];
  views: StudioServiceViewSummary[];
}

export interface MountableService {
  service: PluginService;
  heldBy?: readonly string[];
}

interface MountedService extends MountableService {
  contribution: StudioServiceContribution;
}

/** A route of a mounted service matched to a request. */
export interface MatchedServiceRoute {
  route: StudioRoute;
  /** The path below the service prefix. */
  path: string;
  /** `null`: the route does not serve the method. */
  access: StudioRouteAccess | null;
  methods: string[];
}

/** The services one Studio server mounted, with what core asks of them. */
export interface MountedServices {
  summaries(): StudioServiceSummary[];
  /** The route of `/api/plugins/<id>/…` a pathname names; `null` when none does. */
  match(pathname: string, method: string): MatchedServiceRoute | null;
  /** A file of a view module, `/studio/plugins/<id>/<view>/<file>`; `null` when none. */
  asset(pathname: string): Promise<Response | null>;
  worksetSessions: StudioWorksetSessions | null;
  /** Every service's terminal kinds, each owned by the first service naming it. */
  pluginTerminals: PluginTerminalKinds;
  companions: StudioCompanionSource | null;
  pinnedCompanions(): string[];
  close(): Promise<void>;
}

/** Plugin terminal kinds across services; an unregistered kind resolves to a refusal. */
export interface PluginTerminalKinds {
  kinds(): string[];
  resolve: StudioPluginTerminals["resolve"];
  onExit(kind: string, status: number, companionPath: string): Promise<void>;
}

/** A kind's shape: lowercase letters, digits and inner dashes. */
const PLUGIN_TERMINAL_KIND = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function pluginTerminalKinds(mounted: MountedService[]): PluginTerminalKinds {
  const owners = new Map<string, StudioPluginTerminals>();
  for (const { contribution } of mounted) {
    const terminals = contribution.pluginTerminals;
    for (const kind of terminals?.kinds ?? []) {
      if (PLUGIN_TERMINAL_KIND.test(kind) && !owners.has(kind)) owners.set(kind, terminals!);
    }
  }
  return {
    kinds: () => [...owners.keys()],
    async resolve(kind, digest, sessionId) {
      const owner = owners.get(kind);
      if (!owner) return { reason: `no plugin of this Studio starts terminal "${kind}"` };
      try {
        return await owner.resolve(kind, digest, sessionId);
      } catch (error) {
        return { reason: errorMessage(error) };
      }
    },
    async onExit(kind, status, companionPath) {
      await owners.get(kind)?.onExit?.(kind, status, companionPath);
    },
  };
}

/** The host every service gets, without its own connection. */
export type StudioServiceHostBase = Omit<StudioServiceHost, "apiVersion" | "connection" | "heldBy">;

function connectionOf(service: PluginService, env: NodeJS.ProcessEnv): ServiceConnection | null {
  return service.connection ? service.connection(env) : null;
}

/** How long one service's `studio` may take: every Studio request waits for the mount. */
export const SERVICE_START_TIMEOUT_MS = 15_000;

/** `started`, or a rejection after `ms`; a contribution that arrives later is closed. */
function startWithin(
  started: Promise<StudioServiceContribution | null | undefined>,
  ms: number,
): Promise<StudioServiceContribution | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error(`it did not answer within ${ms / 1000}s`));
    }, ms);
  });
  void started.then(
    (contribution) => (late ? contribution?.close?.().catch(() => {}) : undefined),
    () => {},
  );
  return Promise.race([started, timeout]).finally(() => clearTimeout(timer));
}

/** Calls `studio` and settles within `ms`; never rejects, so every service starts at once. */
async function startService(
  service: PluginService,
  heldBy: readonly string[] | undefined,
  host: StudioServiceHostBase,
  ms: number,
): Promise<
  | { ok: true; contribution: StudioServiceContribution | null | undefined }
  | { ok: false; error: unknown }
> {
  try {
    const connection = connectionOf(service, host.env);
    if (service.connection && connection === null) return { ok: true, contribution: null };
    const started = Promise.resolve(
      service.studio?.({
        ...host,
        apiVersion: SERVICE_API_VERSION,
        connection,
        ...(heldBy ? { heldBy } : {}),
      }),
    );
    return { ok: true, contribution: await startWithin(started, ms) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Mounts each service whose daemon is there (or that declares none): calls its `studio` with
 * the host. A service that throws, or does not answer within `timeoutMs`, is left out with a
 * warning; Studio keeps serving.
 */
export async function mountStudioServices(
  services: readonly MountableService[],
  host: StudioServiceHostBase,
  warn: (message: string) => void = (message) => logger.note(`mate studio: ${message}`),
  timeoutMs = SERVICE_START_TIMEOUT_MS,
): Promise<MountedServices> {
  const outcomes = await Promise.all(
    services.map(({ service, heldBy }) => startService(service, heldBy, host, timeoutMs)),
  );
  const mounted: MountedService[] = [];
  outcomes.forEach((outcome, index) => {
    const { service, heldBy } = services[index]!;
    if (!outcome.ok) {
      warn(`the ${service.label} service did not start: ${errorMessage(outcome.error)}`);
    } else if (outcome.contribution) {
      mounted.push({ service, heldBy, contribution: outcome.contribution });
    }
  });
  return mountedServices(mounted);
}

/**
 * `handler` with each call guarded, as service HTTP routes are: a throw or rejection is
 * reported through `warn` and closes the socket (1011) instead of escaping into the server.
 */
export function guardedSocket(
  handler: StudioSocketHandler,
  warn: (message: string) => void,
): StudioSocketHandler {
  let peer: StudioSocketPeer | null = null;
  let failed = false;
  const fail = (error: unknown): void => {
    if (failed) return;
    failed = true;
    warn(`a service socket failed: ${errorMessage(error)}`);
    try {
      peer?.close(1011, "the service failed");
    } catch {
      // Already closed.
    }
  };
  const guard = (call: () => unknown): void => {
    try {
      const result = call();
      if (result instanceof Promise) result.catch(fail);
    } catch (error) {
      fail(error);
    }
  };
  return {
    open: (opened) => {
      peer = opened;
      guard(() => handler.open(opened));
    },
    message: (data) => {
      if (!failed) guard(() => handler.message(data));
    },
    close: () => guard(() => handler.close()),
  };
}

/** No service mounted: what a Studio without plugins serves. */
export const NO_SERVICES: MountedServices = mountedServices([]);

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

/** `rest` below `dir`, or `null` when it leaves it (also through a link). */
async function fileWithin(dir: string, rest: string): Promise<string | null> {
  if (!rest || rest.split("/").some((part) => part === ".." || part === "")) return null;
  try {
    const root = await realpath(dir);
    const file = await realpath(path.join(root, rest));
    return file.startsWith(`${root}${path.sep}`) ? file : null;
  } catch {
    return null;
  }
}

function routeMatches(route: StudioRoute, rest: string): boolean {
  if (route.path.endsWith("/*")) {
    const base = route.path.slice(0, -2);
    return rest === base || rest.startsWith(`${base}/`);
  }
  return rest === route.path;
}

function mountedServices(mounted: MountedService[]): MountedServices {
  const byId = new Map(mounted.map((entry) => [entry.service.id, entry]));
  const first = <T>(pick: (contribution: StudioServiceContribution) => T | undefined): T | null =>
    mounted.map((entry) => pick(entry.contribution)).find((value) => value !== undefined) ?? null;
  return {
    summaries: () =>
      mounted.map(({ service, heldBy, contribution }) => ({
        id: service.id,
        label: service.label,
        ...(heldBy ? { heldBy } : {}),
        views: (contribution.views ?? []).map((view) => ({
          id: view.id,
          label: view.label,
          ...(view.description ? { description: view.description } : {}),
          ...(view.module
            ? {
                moduleUrl: `${SERVICE_ASSET_PREFIX}${service.id}/${view.id}/${view.module.entry}`,
              }
            : {}),
          ...(view.attention
            ? { attentionUrl: `${SERVICE_ROUTE_PREFIX}${service.id}${view.attention}` }
            : {}),
          ...(view.layout ? { layout: view.layout } : {}),
        })),
      })),
    match(pathname, method) {
      if (!pathname.startsWith(SERVICE_ROUTE_PREFIX)) return null;
      const tail = pathname.slice(SERVICE_ROUTE_PREFIX.length);
      const slash = tail.indexOf("/");
      const entry = byId.get(slash === -1 ? tail : tail.slice(0, slash));
      if (!entry) return null;
      const rest = slash === -1 ? "/" : tail.slice(slash);
      const route = entry.contribution.routes?.find((candidate) => routeMatches(candidate, rest));
      if (!route) return null;
      const methods = Object.keys(route.methods);
      if (methods.includes("GET")) methods.push("HEAD");
      const key = method === "HEAD" ? "GET" : method;
      const access = route.methods[key as keyof StudioRoute["methods"]] ?? null;
      return { route, path: rest, access, methods };
    },
    async asset(pathname) {
      if (!pathname.startsWith(SERVICE_ASSET_PREFIX)) return null;
      const [id, viewId, ...rest] = pathname.slice(SERVICE_ASSET_PREFIX.length).split("/");
      const view = byId
        .get(id ?? "")
        ?.contribution.views?.find((candidate) => candidate.id === viewId);
      if (!view?.module) return null;
      const file = await fileWithin(view.module.dir, rest.join("/"));
      if (!file) return null;
      try {
        return new Response(await readFile(file), {
          headers: {
            "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
            "cache-control": "no-cache",
            "x-content-type-options": "nosniff",
          },
        });
      } catch {
        return null;
      }
    },
    worksetSessions: first((contribution) => contribution.worksetSessions),
    pluginTerminals: pluginTerminalKinds(mounted),
    companions: first((contribution) => contribution.companions),
    pinnedCompanions: () => mounted.flatMap((entry) => entry.contribution.pinnedCompanions ?? []),
    async close() {
      await Promise.all(mounted.map((entry) => entry.contribution.close?.().catch(() => {})));
    },
  };
}
