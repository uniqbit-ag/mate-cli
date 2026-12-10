import { joinOr, runtimesWith, type RuntimeWith } from "../../../runtime/agent-runtimes";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";

import { signalProcessGroup, within } from "../../../runtime/host-process";
import type { LiveSessions, SessionCloseReason } from "./live-sessions";
import { tokensEqual } from "./access";

export const TERMINAL_AGENTS = runtimesWith("studioTerminal");
export type TerminalAgent = RuntimeWith<"studioTerminal">;

export const TERMINAL_LIMITS = {
  ringBytes: 1024 * 1024,
  viewerQueueBytes: 1024 * 1024,
  inputBytes: 64 * 1024,
  cols: [2, 500] as const,
  rows: [1, 300] as const,
  sessions: 4,
  pingMs: 15_000,
  heartbeatDeadlineMs: 30_000,
  termGraceMs: 5_000,
  reapMs: 5_000,
};

export const DEFAULT_DETACH_MINUTES = { serve: 30, interactive: 2 } as const;

/**
 * Bun's PTY, reached through `globalThis` because the repository typechecks
 * against Node types only.
 */
interface BunTerminalRuntime {
  Terminal?: unknown;
  spawn(
    argv: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      terminal: {
        cols: number;
        rows: number;
        name: string;
        data: (terminal: unknown, data: Uint8Array) => void;
      };
    },
  ): {
    pid: number;
    exited: Promise<number>;
    terminal?: {
      write(data: string | Uint8Array): number;
      resize(c: number, r: number): void;
      close(): void;
    };
  };
  which(command: string): string | null;
}

function bunRuntime(): BunTerminalRuntime | undefined {
  return (globalThis as unknown as { Bun?: BunTerminalRuntime }).Bun;
}

/** `null` when this runtime can host the terminal; otherwise the requirement it misses. */
export function terminalUnsupportedReason(
  platform: NodeJS.Platform = process.platform,
  runtime: BunTerminalRuntime | undefined = bunRuntime(),
): string | null {
  if (platform === "win32") return "requires macOS or Linux; Windows has no supported terminal";
  if (!runtime || typeof runtime.Terminal !== "function") {
    return "requires Bun 1.3.5 or later, which provides a native pseudo-terminal";
  }
  return null;
}

export function agentInstalled(agent: TerminalAgent): boolean {
  return Boolean(bunRuntime()?.which(agent));
}

export interface TerminalProcess {
  pid: number;
  exited: Promise<number>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface TerminalSpawnRequest {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (data: Uint8Array) => void;
}

export type TerminalSpawn = (request: TerminalSpawnRequest) => TerminalProcess;

/** A PTY child is its own session and process-group leader, so `-pid` reaches its descendants. */
export const bunTerminalSpawn: TerminalSpawn = (request) => {
  const runtime = bunRuntime();
  if (!runtime) throw new Error("the terminal requires the Bun runtime");
  const child = runtime.spawn(request.argv, {
    cwd: request.cwd,
    env: request.env,
    terminal: {
      cols: request.cols,
      rows: request.rows,
      name: "xterm-256color",
      data: (_terminal, data) => request.onData(data),
    },
  });
  return {
    pid: child.pid,
    exited: child.exited,
    write: (data) => void child.terminal?.write(data),
    resize: (cols, rows) => child.terminal?.resize(cols, rows),
    close: () => child.terminal?.close(),
  };
};

/** Keeps the newest `limit` bytes; the oldest are dropped, possibly mid-sequence. */
export class RingBuffer {
  private chunks: Uint8Array[] = [];
  private size = 0;

  constructor(private readonly limit: number) {}

  push(data: Uint8Array): void {
    if (data.byteLength >= this.limit) {
      this.chunks = [data.slice(data.byteLength - this.limit)];
      this.size = this.limit;
      return;
    }
    this.chunks.push(data);
    this.size += data.byteLength;
    while (this.size > this.limit) {
      const first = this.chunks[0]!;
      const excess = this.size - this.limit;
      if (first.byteLength <= excess) {
        this.chunks.shift();
        this.size -= first.byteLength;
      } else {
        this.chunks[0] = first.slice(excess);
        this.size -= excess;
      }
    }
  }

  get byteLength(): number {
    return this.size;
  }

  snapshot(): Uint8Array {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}

/** One browser connection. `bufferedAmount` is what the socket has queued but not yet sent. */
export interface TerminalViewer {
  send(data: string | Uint8Array): void;
  bufferedAmount(): number;
  ping(): void;
  close(code?: number, reason?: string): void;
}

export interface TerminalSessionInfo {
  id: string;
  agent: TerminalAgent;
  companionPath: string;
  attached: boolean;
  startedAt: number;
  /** Set for a Workset session: the agent runs in that Workset's container. */
  workset?: { id: string; title: string };
  /** Set for a plugin terminal: the kind it started and the title its plugin resolved. */
  plugin?: { kind: string; title: string };
}

/** A Workset session start, resolved on the server; the browser named only the Workset. */
export type WorksetSessionResolution =
  | {
      companionPath: string;
      workset: { id: string; title: string };
      argv: string[];
      /** Shown before the session's output, e.g. the spawn's warnings. */
      notice?: string;
    }
  | { reason: string };

/** A plugin terminal start, resolved on the server; the browser named only the kind. */
export type PluginTerminalResolution =
  | { companionPath: string; title: string; argv: string[]; notice?: string }
  | { reason: string };

/** A registered action and its subject; the client names them, the server builds the prompt. */
export interface TerminalAction {
  action: unknown;
  subject: unknown;
}

export type TerminalLaunchResolution =
  | {
      companionPath: string;
      /** Extra argv entries for the managed launch; set only by companion configuration. */
      agentArgs?: string[];
      /** The registry's first-turn prompt, appended after `agentArgs`; never from the client. */
      promptArgs?: string[];
      /** Written to the terminal before the agent starts. */
      notice?: string;
    }
  | { reason: string };

export interface TerminalRegistryOptions {
  detachMs: number;
  /** Validates the agent against the effective companion at launch time. */
  resolveLaunch: (
    agent: string,
    companionDigest: string | null,
    action?: TerminalAction,
  ) => Promise<TerminalLaunchResolution>;
  /** Resolves a Workset session start; absent outside factory mode. */
  resolveWorkset?: (
    worksetId: string,
    companionDigest: string | null,
    sessionId: string,
  ) => Promise<WorksetSessionResolution>;
  /** Resolves a plugin terminal start; absent when no plugin can start one. */
  resolvePluginTerminal?: (
    kind: string,
    companionDigest: string | null,
    sessionId: string,
  ) => Promise<PluginTerminalResolution>;
  /** A plugin terminal's process exited by itself, with its status; not called when it was ended. */
  onPluginTerminalExit?: (kind: string, status: number, companionPath: string) => Promise<void>;
  /** The Mate invocation prefix, e.g. `[bun, cli.mjs]`. */
  mateCommand: string[];
  noGit?: boolean;
  /** Loopback origin of this server, read at spawn: the port is known only after bind. */
  reportUrl?: () => string | null;
  env?: NodeJS.ProcessEnv;
  spawn?: TerminalSpawn;
  signalGroup?: (pid: number, signal: NodeJS.Signals) => void;
  now?: () => number;
  limits?: Partial<typeof TERMINAL_LIMITS>;
  /** Where Workset sessions are recorded, for the factory's pickup and waiting runs. */
  sessions?: LiveSessions;
  /**
   * A Workset session's agent exited by itself, after the session was marked ended; not
   * called when the session was ended, evicted, expired or Studio stopped.
   */
  onWorksetExit?: (worksetId: string, companionPath: string) => Promise<void>;
}

interface Session {
  id: string;
  agent: TerminalAgent;
  companionPath: string;
  workset?: { id: string; title: string };
  plugin?: { kind: string; title: string };
  startedAt: number;
  /** In memory only; valid while the session is registered. */
  reportToken: string;
  process: TerminalProcess;
  ring: RingBuffer;
  viewer: TerminalViewer | null;
  detachedAt: number | null;
  expiry: ReturnType<typeof setTimeout> | null;
  ending: Promise<void> | null;
  exited: boolean;
}

interface Connection {
  viewer: TerminalViewer;
  lastPong: number;
  session: Session | null;
}

export interface TerminalConnection {
  message(raw: string | Uint8Array): Promise<void>;
  pong(): void;
  closed(): void;
}

function send(viewer: TerminalViewer, message: Record<string, unknown>): void {
  try {
    viewer.send(JSON.stringify(message));
  } catch {
    /** A closing socket; its close handler detaches it. */
  }
}

function inRange(value: unknown, [min, max]: readonly [number, number]): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Every agent session one Studio server started. Sessions detach rather than
 * end when their viewer goes away, and all of them end with `stopAll`.
 */
export class TerminalRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly connections = new Set<Connection>();
  private readonly limits: typeof TERMINAL_LIMITS;
  private readonly spawn: TerminalSpawn;
  private readonly signal: (pid: number, signal: NodeJS.Signals) => void;
  private readonly now: () => number;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(private readonly options: TerminalRegistryOptions) {
    this.limits = { ...TERMINAL_LIMITS, ...options.limits };
    this.spawn = options.spawn ?? bunTerminalSpawn;
    this.signal = options.signalGroup ?? signalProcessGroup;
    this.now = options.now ?? Date.now;
    options.sessions?.closeWith((companionPath, worksetId, reason) =>
      this.endWorkset(companionPath, worksetId, reason),
    );
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      agent: session.agent,
      companionPath: session.companionPath,
      attached: session.viewer !== null,
      startedAt: session.startedAt,
      ...(session.workset ? { workset: session.workset } : {}),
      ...(session.plugin ? { plugin: session.plugin } : {}),
    }));
  }

  /** The companion of the live session holding this publish credential, else `null`. */
  reportCompanion(token: string): string | null {
    let found: string | null = null;
    for (const session of this.sessions.values()) {
      if (!session.ending && tokensEqual(token, session.reportToken)) found = session.companionPath;
    }
    return found;
  }

  connect(viewer: TerminalViewer): TerminalConnection {
    const connection: Connection = { viewer, lastPong: this.now(), session: null };
    this.connections.add(connection);
    this.ensureHeartbeat();
    return {
      message: (raw) => this.message(connection, raw),
      pong: () => {
        connection.lastPong = this.now();
      },
      closed: () => {
        this.connections.delete(connection);
        this.detach(connection, "closed", false);
      },
    };
  }

  /** Runs one heartbeat round; exposed so tests need not wait on real timers. */
  beat(): void {
    const now = this.now();
    for (const connection of this.connections) {
      if (now - connection.lastPong > this.limits.heartbeatDeadlineMs) {
        this.connections.delete(connection);
        this.detach(connection, "heartbeat", true);
        continue;
      }
      try {
        connection.viewer.ping();
      } catch {
        /** Closed; its close handler runs. */
      }
    }
  }

  async end(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    await this.finish(session, { type: "ended" });
    return true;
  }

  /**
   * Ends the companion's live sessions for the Workset, if any: Return to automation and
   * Delete close Claude themselves. `reason` tells the person which.
   */
  async endWorkset(
    companionPath: string,
    worksetId: string,
    reason: SessionCloseReason,
  ): Promise<void> {
    const companion = path.resolve(companionPath);
    const live = [...this.sessions.values()].filter(
      (session) =>
        session.workset?.id === worksetId && path.resolve(session.companionPath) === companion,
    );
    await Promise.all(live.map((session) => this.finish(session, { type: "ended", reason })));
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    await Promise.all(
      [...this.sessions.values()].map((session) =>
        this.finish(session, { type: "ended", reason: "Studio stopped" }),
      ),
    );
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat || this.stopping) return;
    this.heartbeat = setInterval(() => this.beat(), this.limits.pingMs);
    (this.heartbeat as { unref?: () => void }).unref?.();
  }

  private async message(connection: Connection, raw: string | Uint8Array): Promise<void> {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text.length > this.limits.inputBytes * 2) {
      send(connection.viewer, { type: "error", reason: "message too large" });
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      send(connection.viewer, { type: "error", reason: "malformed message" });
      return;
    }
    switch (parsed.type) {
      case "start":
        return this.start(connection, parsed);
      case "attach":
        return this.attach(connection, parsed);
      case "input":
        return this.input(connection, parsed);
      case "resize":
        return this.resize(connection, parsed);
      case "end":
        if (connection.session) await this.finish(connection.session, { type: "ended" });
        return;
      default:
        send(connection.viewer, { type: "error", reason: "unknown message" });
    }
  }

  private dimensions(message: Record<string, unknown>): { cols: number; rows: number } | null {
    return inRange(message.cols, this.limits.cols) && inRange(message.rows, this.limits.rows)
      ? { cols: message.cols, rows: message.rows }
      : null;
  }

  private async start(connection: Connection, message: Record<string, unknown>): Promise<void> {
    const viewer = connection.viewer;
    if (this.stopping) return send(viewer, { type: "error", reason: "Studio is stopping" });
    if (connection.session) {
      return send(viewer, {
        type: "error",
        reason:
          message.action === undefined && message.subject === undefined
            ? "this connection already views a session"
            : "end the current session first",
      });
    }
    const size = this.dimensions(message);
    if (!size) return send(viewer, { type: "error", reason: "terminal size out of range" });
    if (message.pluginTerminal !== undefined) {
      if (message.workset !== undefined) {
        return send(viewer, {
          type: "error",
          reason: "name a Workset or a plugin terminal, not both",
        });
      }
      return this.startPlugin(connection, message, size);
    }
    if (message.workset !== undefined) return this.startWorkset(connection, message, size);
    if (!TERMINAL_AGENTS.includes(message.agent as TerminalAgent)) {
      return send(viewer, {
        type: "error",
        reason: `the terminal starts only ${joinOr(TERMINAL_AGENTS)}`,
      });
    }
    const agent = message.agent as TerminalAgent;
    const digest = typeof message.companion === "string" ? message.companion : null;
    const action =
      message.action === undefined && message.subject === undefined
        ? undefined
        : { action: message.action, subject: message.subject };
    const resolved = await this.options.resolveLaunch(agent, digest, action);
    if ("reason" in resolved) return send(viewer, { type: "error", reason: resolved.reason });
    if (connection.session || !this.connections.has(connection)) return;

    if (!this.makeRoom(viewer)) return;
    const session = this.launch(agent, resolved.companionPath, size, resolved);
    this.attachTo(connection, session, size);
  }

  /** Under the cap, or after evicting the longest-detached session; false when every one is attached. */
  private makeRoom(viewer: TerminalViewer): boolean {
    if (this.sessions.size < this.limits.sessions) return true;
    const detached = [...this.sessions.values()]
      .filter((session) => session.viewer === null && session.ending === null)
      .toSorted((a, b) => a.detachedAt! - b.detachedAt!)[0];
    if (!detached) {
      send(viewer, {
        type: "error",
        reason: `Studio already runs ${this.limits.sessions} attached sessions; end one first`,
      });
      return false;
    }
    void this.finish(detached, { type: "ended", reason: "evicted" });
    return true;
  }

  /** A Workset with a live session is attached to, never started twice. */
  private async startWorkset(
    connection: Connection,
    message: Record<string, unknown>,
    size: { cols: number; rows: number },
  ): Promise<void> {
    const viewer = connection.viewer;
    if (!this.options.resolveWorkset) {
      return send(viewer, {
        type: "error",
        reason: "Workset sessions need the appliance's factory mode",
      });
    }
    if (typeof message.workset !== "string") {
      return send(viewer, { type: "error", reason: "name the Workset to open a session for" });
    }
    const live = [...this.sessions.values()].find(
      (session) => session.workset?.id === message.workset && session.ending === null,
    );
    if (live) return this.attachTo(connection, live, size);
    const digest = typeof message.companion === "string" ? message.companion : null;
    const id = randomUUID();
    const resolved = await this.options.resolveWorkset(message.workset, digest, id);
    if ("reason" in resolved) return send(viewer, { type: "error", reason: resolved.reason });
    if (connection.session || !this.connections.has(connection)) return;
    if (!this.makeRoom(viewer)) return;
    const session = this.launch("claude", resolved.companionPath, size, {
      id,
      argv: resolved.argv,
      workset: resolved.workset,
      ...(resolved.notice ? { notice: resolved.notice } : {}),
    });
    this.attachTo(connection, session, size);
  }

  /** Runs only the argv the kind's plugin resolved; the browser names the kind and companion. */
  private async startPlugin(
    connection: Connection,
    message: Record<string, unknown>,
    size: { cols: number; rows: number },
  ): Promise<void> {
    const viewer = connection.viewer;
    const kind = message.pluginTerminal;
    if (typeof kind !== "string" || kind === "") {
      return send(viewer, { type: "error", reason: "name the plugin terminal to start" });
    }
    if (!this.options.resolvePluginTerminal) {
      return send(viewer, {
        type: "error",
        reason: `no plugin of this Studio starts terminal "${kind}"`,
      });
    }
    const digest = typeof message.companion === "string" ? message.companion : null;
    const id = randomUUID();
    const resolved = await this.options.resolvePluginTerminal(kind, digest, id);
    if ("reason" in resolved) return send(viewer, { type: "error", reason: resolved.reason });
    if (connection.session || !this.connections.has(connection)) return;
    if (!this.makeRoom(viewer)) return;
    const session = this.launch("claude", resolved.companionPath, size, {
      id,
      argv: resolved.argv,
      plugin: { kind, title: resolved.title },
      ...(resolved.notice ? { notice: resolved.notice } : {}),
    });
    this.attachTo(connection, session, size);
  }

  private launch(
    agent: TerminalAgent,
    companionPath: string,
    size: { cols: number; rows: number },
    extras: {
      agentArgs?: string[];
      promptArgs?: string[];
      notice?: string;
      /** A Workset session: its id, its attach-helper argv, and the Workset it shows. */
      id?: string;
      argv?: string[];
      workset?: { id: string; title: string };
      /** A plugin terminal: the kind and the title its plugin resolved. */
      plugin?: { kind: string; title: string };
    } = {},
  ): Session {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.options.env ?? process.env)) {
      if (value !== undefined) env[key] = value;
    }
    delete env.MATE_REPO_PATH;
    delete env.MATE_REPO_ID;
    delete env.MATE_STUDIO_TOKEN;
    delete env.MATE_STUDIO_REPORT_URL;
    delete env.MATE_STUDIO_REPORT_TOKEN;
    const reportToken = randomBytes(32).toString("base64url");
    const reportUrl = this.options.reportUrl?.() ?? null;
    if (reportUrl) {
      env.MATE_STUDIO_REPORT_URL = reportUrl;
      env.MATE_STUDIO_REPORT_TOKEN = reportToken;
    }
    env.MATE_ARTIFACT_PATH = companionPath;
    env.TERM = "xterm-256color";
    const argv = extras.argv ?? [
      ...this.options.mateCommand,
      agent,
      "--",
      "--companion",
      "--yes",
      ...(this.options.noGit ? ["--no-git"] : []),
      ...(extras.agentArgs ?? []),
      ...(extras.promptArgs ?? []),
    ];

    const session = {
      id: extras.id ?? randomUUID(),
      agent,
      companionPath,
      ...(extras.workset ? { workset: extras.workset } : {}),
      ...(extras.plugin ? { plugin: extras.plugin } : {}),
      startedAt: this.now(),
      reportToken,
      ring: new RingBuffer(this.limits.ringBytes),
      viewer: null,
      detachedAt: null,
      expiry: null,
      ending: null,
      exited: false,
    } as Omit<Session, "process"> as Session;
    if (extras.notice) session.ring.push(new TextEncoder().encode(`${extras.notice}\r\n`));
    session.process = this.spawn({
      argv,
      cwd: companionPath,
      env,
      cols: size.cols,
      rows: size.rows,
      onData: (data) => this.output(session, data),
    });
    this.sessions.set(session.id, session);
    if (session.workset) this.options.sessions?.begin(session.workset.id);
    void session.process.exited.then((status) => {
      session.exited = true;
      if (session.ending) return;
      const worksetId = session.workset?.id;
      const plugin = session.plugin;
      void this.finish(session, { type: "exit", status })
        .then(() => {
          if (plugin) {
            return this.options.onPluginTerminalExit?.(plugin.kind, status, session.companionPath);
          }
          // Only a quit (0, or 130 for Ctrl-C) hands the Outcome back; a crash leaves it with the person.
          return worksetId && (status === 0 || status === 130)
            ? this.options.onWorksetExit?.(worksetId, session.companionPath)
            : undefined;
        })
        .catch(() => {});
    });
    return session;
  }

  private output(session: Session, data: Uint8Array): void {
    session.ring.push(data);
    const viewer = session.viewer;
    if (!viewer) return;
    try {
      viewer.send(data);
    } catch {
      return;
    }
    if (viewer.bufferedAmount() > this.limits.viewerQueueBytes) {
      const connection = [...this.connections].find((candidate) => candidate.viewer === viewer);
      if (connection) this.detach(connection, "slow", true);
    }
  }

  private attachTo(
    connection: Connection,
    session: Session,
    size: { cols: number; rows: number },
  ): void {
    if (session.viewer && session.viewer !== connection.viewer) {
      const previous = [...this.connections].find((c) => c.viewer === session.viewer);
      send(session.viewer, { type: "takenOver" });
      if (previous) previous.session = null;
      try {
        session.viewer.close(4001, "taken over");
      } catch {
        /** Already closing. */
      }
    }
    if (session.expiry) clearTimeout(session.expiry);
    session.expiry = null;
    session.detachedAt = null;
    session.viewer = connection.viewer;
    connection.session = session;

    send(connection.viewer, {
      type: "ready",
      sessionId: session.id,
      agent: session.agent,
      companionPath: session.companionPath,
      ...(session.workset ? { workset: session.workset } : {}),
      ...(session.plugin ? { plugin: session.plugin } : {}),
    });
    const replay = session.ring.snapshot();
    if (replay.byteLength > 0) {
      try {
        connection.viewer.send(replay);
      } catch {
        /** Closed during replay. */
      }
    }
    /** Replay can start mid-sequence; a size change makes the agent's interface redraw. */
    session.process.resize(size.cols, size.rows > 1 ? size.rows - 1 : size.rows + 1);
    session.process.resize(size.cols, size.rows);
  }

  private async attach(connection: Connection, message: Record<string, unknown>): Promise<void> {
    const size = this.dimensions(message);
    if (!size)
      return send(connection.viewer, { type: "error", reason: "terminal size out of range" });
    const session =
      typeof message.sessionId === "string" ? this.sessions.get(message.sessionId) : undefined;
    if (!session || session.ending) {
      return send(connection.viewer, { type: "gone", sessionId: message.sessionId ?? null });
    }
    if (connection.session === session) return;
    if (connection.session) this.detach(connection, "switched", false);
    this.attachTo(connection, session, size);
  }

  private async input(connection: Connection, message: Record<string, unknown>): Promise<void> {
    const session = connection.session;
    if (!session || session.viewer !== connection.viewer) {
      return send(connection.viewer, { type: "error", reason: "this connection views no session" });
    }
    if (typeof message.data !== "string") return;
    if (Buffer.byteLength(message.data) > this.limits.inputBytes) {
      return send(connection.viewer, { type: "error", reason: "input too large" });
    }
    session.process.write(message.data);
  }

  private async resize(connection: Connection, message: Record<string, unknown>): Promise<void> {
    const session = connection.session;
    if (!session || session.viewer !== connection.viewer) {
      return send(connection.viewer, { type: "error", reason: "this connection views no session" });
    }
    const size = this.dimensions(message);
    if (!size)
      return send(connection.viewer, { type: "error", reason: "terminal size out of range" });
    session.process.resize(size.cols, size.rows);
  }

  private detach(connection: Connection, reason: string, close: boolean): void {
    const session = connection.session;
    connection.session = null;
    if (close) {
      send(connection.viewer, { type: "detached", reason });
      try {
        connection.viewer.close(4000, reason);
      } catch {
        /** Already closed. */
      }
    }
    if (!session || session.viewer !== connection.viewer) return;
    session.viewer = null;
    if (session.ending) return;
    session.detachedAt = this.now();
    session.expiry = setTimeout(() => {
      void this.finish(session, { type: "ended", reason: "detach window expired" });
    }, this.options.detachMs);
    (session.expiry as { unref?: () => void }).unref?.();
  }

  /** TERM the group, KILL it after the grace period, and wait for the reap. */
  private finish(session: Session, notice: Record<string, unknown>): Promise<void> {
    if (session.ending) return session.ending;
    if (session.expiry) clearTimeout(session.expiry);
    session.expiry = null;
    this.sessions.delete(session.id);
    const viewer = session.viewer;
    session.viewer = null;
    if (viewer) {
      send(viewer, notice);
      const connection = [...this.connections].find((c) => c.viewer === viewer);
      if (connection) connection.session = null;
    }
    const wait = (ms: number) => within(session.process.exited, ms);
    session.ending = (async () => {
      if (!session.exited) {
        this.signal(session.process.pid, "SIGTERM");
        await wait(this.limits.termGraceMs);
      }
      /** Always: descendants may outlive a leader that honoured TERM. */
      this.signal(session.process.pid, "SIGKILL");
      await wait(this.limits.reapMs);
      try {
        session.process.close();
      } catch {
        /** Already closed. */
      }
    })();
    if (session.workset) this.options.sessions?.end(session.workset.id, session.ending);
    return session.ending;
  }
}
