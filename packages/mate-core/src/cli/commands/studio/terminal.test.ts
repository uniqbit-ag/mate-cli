import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { FRAMEWORK_NAME } from "../../../framework";
import { LiveSessions } from "./live-sessions";

import {
  bunTerminalSpawn,
  RingBuffer,
  TerminalRegistry,
  terminalUnsupportedReason,
  type TerminalProcess,
  type TerminalRegistryOptions,
  type TerminalSpawnRequest,
  type TerminalViewer,
} from "./terminal";
import { createLaunchResolver, defaultAgentFor } from "./terminal-launch";

const ACME = "/companions/acme";

interface FakeProcess extends TerminalProcess {
  request: TerminalSpawnRequest;
  written: string[];
  sizes: [number, number][];
  exit(status: number): void;
  emit(text: string): void;
}

function fakeSpawn() {
  const spawned: FakeProcess[] = [];
  const spawn = (request: TerminalSpawnRequest): TerminalProcess => {
    let resolveExit!: (status: number) => void;
    const exited = new Promise<number>((resolve) => (resolveExit = resolve));
    const proc: FakeProcess = {
      pid: 90_000 + spawned.length,
      exited,
      request,
      written: [],
      sizes: [],
      write: (data) => void proc.written.push(data),
      resize: (cols, rows) => void proc.sizes.push([cols, rows]),
      close: () => {},
      exit: (status) => resolveExit(status),
      emit: (text) => request.onData(new TextEncoder().encode(text)),
    };
    spawned.push(proc);
    return proc;
  };
  return { spawned, spawn };
}

interface FakeViewer extends TerminalViewer {
  messages: Record<string, unknown>[];
  output: string;
  closedWith: number | null;
  buffered: number;
}

function viewer(): FakeViewer {
  const v: FakeViewer = {
    messages: [],
    output: "",
    closedWith: null,
    buffered: 0,
    send(data) {
      if (typeof data === "string") v.messages.push(JSON.parse(data));
      else v.output += new TextDecoder().decode(data);
    },
    bufferedAmount: () => v.buffered,
    ping() {},
    close(code) {
      v.closedWith = code ?? 1000;
    },
  };
  return v;
}

function types(v: FakeViewer): unknown[] {
  return v.messages.map((message) => message.type);
}

function registry(overrides: Partial<TerminalRegistryOptions> = {}) {
  const fake = fakeSpawn();
  const signals: [number, string][] = [];
  let clock = 1_000;
  const instance = new TerminalRegistry({
    detachMs: 50,
    resolveLaunch: async () => ({ companionPath: ACME }),
    mateCommand: ["bun", "cli.mjs"],
    env: { PATH: "/usr/bin", MATE_ARTIFACT_PATH: "/companions/other", MATE_REPO_PATH: "/repo" },
    spawn: fake.spawn,
    signalGroup: (pid, signal) => {
      signals.push([pid, signal]);
      const proc = fake.spawned.find((candidate) => candidate.pid === pid);
      if (signal === "SIGTERM") proc?.exit(143);
    },
    now: () => clock,
    limits: { termGraceMs: 20, reapMs: 20 },
    ...overrides,
  });
  return {
    registry: instance,
    ...fake,
    signals,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

const START = { type: "start", agent: "claude", companion: "abc", cols: 80, rows: 24 };

async function started(r: ReturnType<typeof registry>, v = viewer()) {
  const connection = r.registry.connect(v);
  await connection.message(JSON.stringify(START));
  return {
    v,
    connection,
    sessionId: v.messages.find((m) => m.type === "ready")?.sessionId as string,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("terminalUnsupportedReason", () => {
  test("names the requirement off POSIX or without Bun's terminal", () => {
    expect(terminalUnsupportedReason("win32", { Terminal: class {} } as never)).toContain(
      "macOS or Linux",
    );
    expect(terminalUnsupportedReason("linux", {} as never)).toContain("Bun 1.3.5");
    expect(terminalUnsupportedReason("linux", { Terminal: class {} } as never)).toBeNull();
  });
});

describe("RingBuffer", () => {
  test("keeps the newest bytes within its bound", () => {
    const ring = new RingBuffer(5);
    const encode = (text: string) => new TextEncoder().encode(text);
    ring.push(encode("abc"));
    ring.push(encode("def"));
    expect(new TextDecoder().decode(ring.snapshot())).toBe("bcdef");
    ring.push(encode("0123456789"));
    expect(new TextDecoder().decode(ring.snapshot())).toBe("56789");
    expect(ring.byteLength).toBe(5);
  });
});

describe("launch", () => {
  test("starts only the managed launch against the effective companion", async () => {
    const r = registry();
    const { v } = await started(r);
    const request = r.spawned[0]!.request;
    expect(request.argv).toEqual(["bun", "cli.mjs", "claude", "--", "--companion", "--yes"]);
    expect(request.cwd).toBe(ACME);
    expect(request.env.MATE_ARTIFACT_PATH).toBe(ACME);
    expect(request.env.MATE_REPO_PATH).toBeUndefined();
    expect(types(v)).toEqual(["ready"]);
    await r.registry.stopAll();
  });

  test("passes --no-git when Git synchronization is off", async () => {
    const r = registry({ noGit: true });
    await started(r);
    expect(r.spawned[0]!.request.argv.at(-1)).toBe("--no-git");
    await r.registry.stopAll();
  });

  test("appends the resolved agent args after the managed flags", async () => {
    const r = registry({
      noGit: true,
      resolveLaunch: async () => ({ companionPath: ACME, agentArgs: ["--agent", "acme-analyst"] }),
    });
    await started(r);
    expect(r.spawned[0]!.request.argv).toEqual([
      "bun",
      "cli.mjs",
      "claude",
      "--",
      "--companion",
      "--yes",
      "--no-git",
      "--agent",
      "acme-analyst",
    ]);
    await r.registry.stopAll();
  });

  test("shows the resolver's notice before the agent output", async () => {
    const r = registry({
      resolveLaunch: async () => ({ companionPath: ACME, notice: "Default agent not applied." }),
    });
    const { v } = await started(r);
    r.spawned[0]!.emit("agent output");
    expect(v.output).toBe("Default agent not applied.\r\nagent output");
    await r.registry.stopAll();
  });

  test("ignores a client-supplied agent name or arguments", async () => {
    const r = registry();
    const v = viewer();
    await r.registry
      .connect(v)
      .message(JSON.stringify({ ...START, args: ["--evil"], agentArgs: ["--x"], persona: "evil" }));
    expect(r.spawned[0]!.request.argv).toEqual([
      "bun",
      "cli.mjs",
      "claude",
      "--",
      "--companion",
      "--yes",
    ]);
    await r.registry.stopAll();
  });

  test.each([
    { name: "another command", message: { ...START, agent: "bash" } },
    { name: "an out-of-range size", message: { ...START, cols: 1 } },
  ])("refuses $name without spawning", async ({ message }) => {
    const r = registry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(message));
    expect(r.spawned).toHaveLength(0);
    expect(types(v)).toEqual(["error"]);
  });

  test("refuses what the resolver refuses", async () => {
    const r = registry({ resolveLaunch: async () => ({ reason: "claude is not allowed" }) });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(START));
    expect(r.spawned).toHaveLength(0);
    expect(v.messages[0]).toEqual({ type: "error", reason: "claude is not allowed" });
  });

  test("reports the agent's exit status and ends the session", async () => {
    const r = registry();
    const { v } = await started(r);
    r.spawned[0]!.exit(3);
    await sleep(40);
    expect(v.messages.at(-1)).toEqual({ type: "exit", status: 3 });
    expect(r.registry.list()).toEqual([]);
  });
});

describe("createLaunchResolver", () => {
  const inventory = async () => ({
    companions: [
      { path: ACME, health: "ready" as const, pairings: [] },
      { path: "/companions/beta", health: "ready" as const, pairings: [] },
    ],
  });
  const { companionDigest } = require("./selection") as typeof import("./selection");

  test("resolves the page selection from the current inventory", async () => {
    const resolve = createLaunchResolver({
      collectInventory: inventory,
      launchableAgents: async () => ["claude"],
    });
    expect(await resolve("claude", companionDigest(ACME))).toEqual({ companionPath: ACME });
    expect(await resolve("claude", "0000000000")).toHaveProperty("reason");
    expect(await resolve("opencode", companionDigest(ACME))).toHaveProperty("reason");
  });

  test("a companion without framework.yaml is refused for that reason", async () => {
    const companion = fs.mkdtempSync(path.join(os.tmpdir(), "launch-no-settings-"));
    try {
      const resolve = createLaunchResolver({
        collectInventory: async () => ({
          companions: [{ path: companion, health: "ready" as const, pairings: [] }],
        }),
        launchCompanion: companion,
      });
      expect(await resolve("claude", null)).toEqual({
        reason: expect.stringContaining("framework.yaml is missing"),
      });
    } finally {
      fs.rmSync(companion, { recursive: true, force: true });
    }
  });

  test("a pinned companion overrides the page selection", async () => {
    const resolve = createLaunchResolver({
      collectInventory: inventory,
      launchCompanion: ACME,
      launchableAgents: async () => ["claude", "opencode"],
    });
    expect(await resolve("opencode", companionDigest("/companions/beta"))).toEqual({
      companionPath: ACME,
    });
    const gone = createLaunchResolver({
      collectInventory: async () => ({ companions: [] }),
      launchCompanion: ACME,
      launchableAgents: async () => ["claude"],
    });
    expect(await gone("claude", null)).toHaveProperty("reason");
  });

  test("a Work start reserves through the executor guard before the agent starts", async () => {
    const reserved: string[] = [];
    const resolver = (
      reserveWork?: (
        path: string,
        action: { id: string },
        subject: string,
      ) => Promise<string | null>,
    ) =>
      createLaunchResolver({
        collectInventory: inventory,
        launchableAgents: async () => ["claude"],
        defaultAgent: async () => ({}),
        skillInventory: async () =>
          ({ claude: ["mate-apply-change"], opencode: [], agents: [] }) as never,
        ...(reserveWork ? { reserveWork } : {}),
      });
    const guarded = resolver(async (companionPath, action, subject) => {
      reserved.push(`${companionPath}:${action.id}:${subject}`);
      return subject === "acme-claimed" ? "claimed by Acme Teammate" : null;
    });
    const launch = { action: "apply-change", subject: "acme-login" };
    expect(await guarded("claude", companionDigest(ACME), launch)).toEqual({
      companionPath: ACME,
      promptArgs: ["/mate-apply-change acme-login"],
    });
    expect(
      await guarded("claude", companionDigest(ACME), { ...launch, subject: "acme-claimed" }),
    ).toEqual({ reason: "claimed by Acme Teammate" });
    expect(reserved).toEqual([
      `${ACME}:apply-change:acme-login`,
      `${ACME}:apply-change:acme-claimed`,
    ]);
    expect(await resolver()("claude", companionDigest(ACME), launch)).toEqual({
      reason: "Work starts are not available here",
    });
    expect(
      await guarded("claude", companionDigest(ACME), { action: "apply-change", subject: "--evil" }),
    ).toHaveProperty("reason");
  });
});

describe("defaultAgentFor", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function companion(config: string | null, definitions: string[] = []): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "default-agent-"));
    roots.push(root);
    if (config !== null) {
      const dir = path.join(root, `.${FRAMEWORK_NAME}`, "config");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "framework.yaml"), config);
    }
    for (const definition of definitions) {
      fs.mkdirSync(path.join(root, path.dirname(definition)), { recursive: true });
      fs.writeFileSync(path.join(root, definition), "---\nname: acme-analyst\n---\n");
    }
    return root;
  }

  const configured = (name: string) =>
    `allowedAgents: [claude]\nstudio:\n  terminal:\n    agent: ${name}\n`;

  test("selects the agent when the provider's definition exists", async () => {
    const root = companion(configured("acme-analyst"), [".claude/agents/acme-analyst.md"]);
    expect(await defaultAgentFor(root, "claude")).toEqual({
      agentArgs: ["--agent", "acme-analyst"],
    });
  });

  test("is per provider", async () => {
    const root = companion(configured("acme-analyst"), [".claude/agents/acme-analyst.md"]);
    const outcome = await defaultAgentFor(root, "opencode");
    expect(outcome.agentArgs).toBeUndefined();
    expect(outcome.notice).toContain("opencode");
  });

  test("a missing definition starts plain with a notice", async () => {
    const root = companion(configured("acme-analyst"));
    const outcome = await defaultAgentFor(root, "claude");
    expect(outcome.agentArgs).toBeUndefined();
    expect(outcome.notice).toContain("acme-analyst");
  });

  test.each(["'$(touch x)'", "'--evil'", "'Acme_Analyst'", `'${"a".repeat(65)}'`, "42"])(
    "an unsafe name %s is never used or echoed",
    async (value) => {
      const root = companion(configured(value));
      const outcome = await defaultAgentFor(root, "claude");
      expect(outcome.agentArgs).toBeUndefined();
      expect(outcome.notice).toContain("studio.terminal.agent");
      expect(outcome.notice).not.toMatch(/[$()]|--evil|Acme_Analyst/);
    },
  );

  test("no setting, no config, and an unrelated unknown key change nothing", async () => {
    expect(await defaultAgentFor(companion("allowedAgents: [claude]\n"), "claude")).toEqual({});
    expect(await defaultAgentFor(companion(null), "claude")).toEqual({});
    expect(
      await defaultAgentFor(companion("allowedAgents: [claude]\nstudio:\n  other: 1\n"), "claude"),
    ).toEqual({});
  });

  describe("audiences", () => {
    const withAudiences = (base: string | null, audienceAgent: string | null) =>
      [
        "allowedAgents: [claude]",
        ...(base ? ["studio:", "  terminal:", `    agent: ${base}`] : []),
        "audiences:",
        "  ba:",
        ...(audienceAgent
          ? ["    studio:", "      terminal:", `        agent: ${audienceAgent}`]
          : ["    plugins: []"]),
        "",
      ].join("\n");
    const definitions = [".claude/agents/developer.md", ".claude/agents/business-analyst.md"];

    test("the active audience's agent overrides base", async () => {
      const root = companion(withAudiences("developer", "business-analyst"), definitions);
      expect(await defaultAgentFor(root, "claude", { MATE_AUDIENCE: "ba" })).toEqual({
        agentArgs: ["--agent", "business-analyst"],
      });
    });

    test("an audience without an agent inherits base", async () => {
      const root = companion(withAudiences("developer", null), definitions);
      expect(await defaultAgentFor(root, "claude", { MATE_AUDIENCE: "ba" })).toEqual({
        agentArgs: ["--agent", "developer"],
      });
    });

    test("no audience uses base", async () => {
      const root = companion(withAudiences("developer", "business-analyst"), definitions);
      expect(await defaultAgentFor(root, "claude", {})).toEqual({
        agentArgs: ["--agent", "developer"],
      });
    });

    test("no audience and no base agent starts plain", async () => {
      const root = companion(withAudiences(null, "business-analyst"), definitions);
      expect(await defaultAgentFor(root, "claude", {})).toEqual({});
    });

    test("an unknown audience uses the base agent", async () => {
      const root = companion(withAudiences("developer", "business-analyst"), definitions);
      expect(await defaultAgentFor(root, "claude", { MATE_AUDIENCE: "qa" })).toEqual({
        agentArgs: ["--agent", "developer"],
      });
    });

    test("an audience agent without a definition falls back to a plain session with a notice", async () => {
      const root = companion(withAudiences("developer", "business-analyst"), [
        ".claude/agents/developer.md",
      ]);
      const outcome = await defaultAgentFor(root, "claude", { MATE_AUDIENCE: "ba" });
      expect(outcome.agentArgs).toBeUndefined();
      expect(outcome.notice).toContain("business-analyst");
    });

    test("an unsafe audience agent is rejected by config validation, never used", async () => {
      const root = companion(withAudiences("developer", "'$(touch x)'"), definitions);
      const outcome = await defaultAgentFor(root, "claude", { MATE_AUDIENCE: "ba" });
      expect(outcome.agentArgs).toBeUndefined();
    });

    test("the resolver never forwards a browser-chosen audience", async () => {
      const seen: unknown[][] = [];
      const resolve = createLaunchResolver({
        collectInventory: async () => ({
          companions: [{ path: ACME, health: "ready" as const, pairings: [] }],
        }),
        launchCompanion: ACME,
        launchableAgents: async () => ["claude"],
        defaultAgent: async (...args: unknown[]) => {
          seen.push(args);
          return {};
        },
      });
      await resolve("claude", null, {
        action: "x",
        subject: "y",
        audience: "ba",
        args: ["--audience", "ba"],
      } as never).catch(() => undefined);
      await resolve("claude", null);
      expect(seen.every((args) => args.length === 2)).toBe(true);
    });
  });

  test("the resolver carries the outcome and ignores the browser", async () => {
    const resolve = createLaunchResolver({
      collectInventory: async () => ({
        companions: [{ path: ACME, health: "ready" as const, pairings: [] }],
      }),
      launchCompanion: ACME,
      launchableAgents: async () => ["claude"],
      defaultAgent: async () => ({ agentArgs: ["--agent", "acme-analyst"] }),
    });
    expect(await resolve("claude", null)).toEqual({
      companionPath: ACME,
      agentArgs: ["--agent", "acme-analyst"],
    });
  });
});

describe("viewing", () => {
  test("replays output produced before and while detached, then nudges the size", async () => {
    const r = registry({ detachMs: 10_000 });
    const { v, connection, sessionId } = await started(r);
    r.spawned[0]!.emit("early ");
    connection.closed();
    r.spawned[0]!.emit("while-detached");
    expect(r.registry.list()[0]!.attached).toBe(false);

    const next = viewer();
    await r.registry
      .connect(next)
      .message(JSON.stringify({ type: "attach", sessionId, cols: 100, rows: 30 }));
    expect(types(next)).toEqual(["ready"]);
    expect(next.output).toBe("early while-detached");
    expect(r.spawned[0]!.sizes.slice(-2)).toEqual([
      [100, 29],
      [100, 30],
    ]);
    expect(v.output).toBe("early ");
    await r.registry.stopAll();
  });

  test("a second viewer takes over and the first can no longer act", async () => {
    const r = registry();
    const first = await started(r);
    const second = viewer();
    await r.registry
      .connect(second)
      .message(JSON.stringify({ type: "attach", sessionId: first.sessionId, cols: 80, rows: 24 }));
    expect(types(first.v)).toContain("takenOver");
    expect(first.v.closedWith).toBe(4001);
    r.spawned[0]!.emit("x");
    expect(first.v.output).toBe("");
    expect(second.output).toBe("x");

    await first.connection.message(JSON.stringify({ type: "input", data: "rm" }));
    await first.connection.message(JSON.stringify({ type: "resize", cols: 90, rows: 20 }));
    expect(r.spawned[0]!.written).toEqual([]);
    expect(r.spawned[0]!.sizes).not.toContainEqual([90, 20]);
    await r.registry.stopAll();
  });

  test("a missed heartbeat detaches without ending the agent", async () => {
    const r = registry({ detachMs: 10_000 });
    const { v, connection } = await started(r);
    r.tick(20_000);
    connection.pong();
    r.registry.beat();
    expect(r.registry.list()[0]!.attached).toBe(true);
    r.tick(31_000);
    r.registry.beat();
    expect(types(v)).toContain("detached");
    expect(r.registry.list()[0]!.attached).toBe(false);
    expect(r.signals).toEqual([]);
    await r.registry.stopAll();
  });

  test("a detached session ends after its window; reattaching in time keeps it", async () => {
    const r = registry({ detachMs: 30 });
    const kept = await started(r);
    kept.connection.closed();
    await sleep(10);
    await r.registry
      .connect(viewer())
      .message(JSON.stringify({ type: "attach", sessionId: kept.sessionId, cols: 80, rows: 24 }));
    await sleep(60);
    expect(r.registry.list()).toHaveLength(1);

    const expired = await started(r);
    expired.connection.closed();
    await sleep(80);
    expect(r.registry.list().map((s) => s.id)).toEqual([kept.sessionId]);
    expect(r.signals).toContainEqual([r.spawned[1]!.pid, "SIGTERM"]);
    expect(r.signals).toContainEqual([r.spawned[1]!.pid, "SIGKILL"]);
    await r.registry.stopAll();
  });

  test("an unknown session is reported gone", async () => {
    const r = registry();
    const v = viewer();
    await r.registry
      .connect(v)
      .message(JSON.stringify({ type: "attach", sessionId: "nope", cols: 80, rows: 24 }));
    expect(v.messages[0]).toEqual({ type: "gone", sessionId: "nope" });
  });
});

describe("bounds", () => {
  test("rejects oversized input and out-of-range resizes without ending the session", async () => {
    const r = registry();
    const { v, connection } = await started(r);
    await connection.message(JSON.stringify({ type: "input", data: "x".repeat(64 * 1024 + 1) }));
    await connection.message(JSON.stringify({ type: "resize", cols: 501, rows: 20 }));
    await connection.message(JSON.stringify({ type: "resize", cols: 80, rows: 0 }));
    expect(r.spawned[0]!.written).toEqual([]);
    expect(r.spawned[0]!.sizes).toEqual([
      [80, 23],
      [80, 24],
    ]);
    expect(types(v).filter((type) => type === "error")).toHaveLength(3);
    await connection.message(JSON.stringify({ type: "input", data: "ok" }));
    expect(r.spawned[0]!.written).toEqual(["ok"]);
    expect(r.registry.list()).toHaveLength(1);
    await r.registry.stopAll();
  });

  test("output beyond the ring bound keeps the newest bytes and the session", async () => {
    const r = registry({ limits: { ringBytes: 8, termGraceMs: 20, reapMs: 20 } });
    const { connection, sessionId } = await started(r);
    connection.closed();
    r.spawned[0]!.emit("0123456789abcdef");
    const next = viewer();
    await r.registry
      .connect(next)
      .message(JSON.stringify({ type: "attach", sessionId, cols: 80, rows: 24 }));
    expect(next.output).toBe("89abcdef");
    await r.registry.stopAll();
  });

  test("a slow viewer is detached and the agent keeps running", async () => {
    const r = registry();
    const { v } = await started(r);
    v.buffered = 2 * 1024 * 1024;
    r.spawned[0]!.emit("flood");
    expect(v.messages.at(-1)).toEqual({ type: "detached", reason: "slow" });
    expect(r.registry.list()[0]!.attached).toBe(false);
    expect(r.signals).toEqual([]);
    await r.registry.stopAll();
  });

  test("at the cap the longest-detached session makes room", async () => {
    const r = registry({ detachMs: 60_000 });
    const sessions = [];
    for (let i = 0; i < 4; i += 1) {
      sessions.push(await started(r));
      r.tick(1_000);
    }
    sessions[2]!.connection.closed();
    r.tick(1_000);
    sessions[1]!.connection.closed();
    await started(r);
    expect(r.spawned).toHaveLength(5);
    const ids = r.registry.list().map((s) => s.id);
    expect(ids).not.toContain(sessions[2]!.sessionId);
    expect(ids).toContain(sessions[1]!.sessionId);
    await r.registry.stopAll();
  });

  test("four attached sessions refuse another before spawning", async () => {
    const r = registry();
    for (let i = 0; i < 4; i += 1) await started(r);
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(START));
    expect(r.spawned).toHaveLength(4);
    expect(types(v)).toEqual(["error"]);
    await r.registry.stopAll();
  });

  test("one attached session per connection", async () => {
    const r = registry();
    const { v, connection } = await started(r);
    await connection.message(JSON.stringify(START));
    expect(r.spawned).toHaveLength(1);
    expect(types(v)).toEqual(["ready", "error"]);
    await r.registry.stopAll();
  });
});

describe("ending", () => {
  test("end stops a listed session and stopAll stops attached and detached ones", async () => {
    const r = registry({ detachMs: 60_000 });
    const one = await started(r);
    const two = await started(r);
    two.connection.closed();
    expect(await r.registry.end(one.sessionId)).toBe(true);
    expect(r.registry.list().map((s) => s.id)).toEqual([two.sessionId]);
    expect(await r.registry.end("nope")).toBe(false);
    await r.registry.stopAll();
    expect(r.registry.list()).toEqual([]);
    expect(r.signals.filter(([, signal]) => signal === "SIGKILL")).toHaveLength(2);
  });
});

const posix = process.platform !== "win32" && terminalUnsupportedReason() === null;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.if(posix)("real pseudo-terminal", () => {
  test("TERM then KILL on the group reaches an uncooperative grandchild", async () => {
    let output = "";
    const script =
      'trap "" TERM HUP; sh -c \'trap "" TERM HUP; echo GRAND $$; while :; do sleep 1; done\' & wait';
    const r = new TerminalRegistry({
      detachMs: 60_000,
      resolveLaunch: async () => ({ companionPath: process.cwd() }),
      mateCommand: [],
      spawn: (request) =>
        bunTerminalSpawn({
          ...request,
          argv: ["sh", "-c", script],
          onData: (data) => {
            output += new TextDecoder().decode(data);
            request.onData(data);
          },
        }),
      limits: { termGraceMs: 300, reapMs: 2_000 },
    });
    const v = viewer();
    await r.connect(v).message(JSON.stringify(START));
    for (let i = 0; i < 50 && !/GRAND \d+/.test(output); i += 1) await sleep(50);
    const grand = Number(/GRAND (\d+)/.exec(output)?.[1]);
    expect(grand).toBeGreaterThan(0);
    expect(alive(grand)).toBe(true);

    await r.stopAll();
    for (let i = 0; i < 20 && alive(grand); i += 1) await sleep(50);
    expect(alive(grand)).toBe(false);
  });

  test("a stub agent launches in the companion with the explicit path", async () => {
    let output = "";
    const r = new TerminalRegistry({
      detachMs: 60_000,
      resolveLaunch: async () => ({ companionPath: "/tmp" }),
      mateCommand: ["sh", "-c", 'echo "$0 $1 $MATE_ARTIFACT_PATH $(pwd -P)"'],
      env: { PATH: process.env.PATH, MATE_ARTIFACT_PATH: "/elsewhere" },
      spawn: (request) =>
        bunTerminalSpawn({
          ...request,
          onData: (data) => {
            output += new TextDecoder().decode(data);
            request.onData(data);
          },
        }),
    });
    const v = viewer();
    await r.connect(v).message(JSON.stringify({ ...START, agent: "opencode" }));
    for (let i = 0; i < 40 && !v.messages.some((m) => m.type === "exit"); i += 1) await sleep(50);
    expect(output).toContain("opencode -- /tmp");
    expect(output).toMatch(/\/tmp|\/private\/tmp/);
    await r.stopAll();
  });
});

describe("report credential", () => {
  const reportEnv = (r: ReturnType<typeof registry>, index = 0) => r.spawned[index]!.request.env;

  test("injects the bound-port URL and a credential, never the operator token", async () => {
    const r = registry({
      reportUrl: () => "http://127.0.0.1:4321",
      env: {
        PATH: "/usr/bin",
        MATE_STUDIO_TOKEN: "operator",
        MATE_STUDIO_REPORT_URL: "http://stale",
        MATE_STUDIO_REPORT_TOKEN: "stale",
      },
    });
    await started(r);
    const env = reportEnv(r);
    expect(env.MATE_STUDIO_REPORT_URL).toBe("http://127.0.0.1:4321");
    expect(env.MATE_STUDIO_REPORT_TOKEN).not.toBe("stale");
    expect(env.MATE_STUDIO_REPORT_TOKEN!.length).toBeGreaterThanOrEqual(32);
    expect(env.MATE_STUDIO_TOKEN).toBeUndefined();
    expect(Object.values(env)).not.toContain("operator");
    await r.registry.stopAll();
  });

  test("resolves the URL at spawn time, and omits both vars without one", async () => {
    let port: string | null = null;
    const r = registry({ reportUrl: () => port });
    await started(r);
    expect(reportEnv(r).MATE_STUDIO_REPORT_URL).toBeUndefined();
    expect(reportEnv(r).MATE_STUDIO_REPORT_TOKEN).toBeUndefined();
    port = "http://127.0.0.1:9";
    await started(r);
    expect(reportEnv(r, 1).MATE_STUDIO_REPORT_URL).toBe("http://127.0.0.1:9");
    await r.registry.stopAll();
  });

  test("each session has its own credential, revoked when it ends", async () => {
    const r = registry({ reportUrl: () => "http://127.0.0.1:1" });
    const first = await started(r);
    await started(r);
    const [a, b] = [reportEnv(r, 0), reportEnv(r, 1)].map((env) => env.MATE_STUDIO_REPORT_TOKEN!);
    expect(a).not.toBe(b);
    expect(r.registry.reportCompanion(a!)).toBe(ACME);
    expect(r.registry.reportCompanion("unknown")).toBeNull();

    await r.registry.end(first.sessionId);
    expect(r.registry.reportCompanion(a!)).toBeNull();
    expect(r.registry.reportCompanion(b!)).toBe(ACME);

    await r.registry.stopAll();
    expect(r.registry.reportCompanion(b!)).toBeNull();
  });
});

describe("skill actions", () => {
  const ACTION = { ...START, action: "show-me", subject: "acme-capability" };

  test("appends the resolver's prompt args after agentArgs and ignores client prompt text", async () => {
    const r = registry({
      resolveLaunch: async (_agent, _digest, action) => ({
        companionPath: ACME,
        agentArgs: ["--agent", "lead"],
        promptArgs: [`/mate-show-me ${String(action?.subject)}`],
      }),
    });
    const v = viewer();
    const connection = r.registry.connect(v);
    await connection.message(
      JSON.stringify({ ...ACTION, prompt: "rm -rf", args: ["--evil"], promptArgs: ["x"] }),
    );
    expect(r.spawned[0]!.request.argv).toEqual([
      "bun",
      "cli.mjs",
      "claude",
      "--",
      "--companion",
      "--yes",
      "--agent",
      "lead",
      "/mate-show-me acme-capability",
    ]);
  });

  test("a refused action starts no process and shows the reason", async () => {
    const r = registry({ resolveLaunch: async () => ({ reason: "no such skill" }) });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(ACTION));
    expect(r.spawned).toHaveLength(0);
    expect(v.messages).toContainEqual({ type: "error", reason: "no such skill" });
  });

  test("a connection viewing a session is refused and the session untouched", async () => {
    const r = registry();
    const { v, connection } = await started(r);
    await connection.message(JSON.stringify(ACTION));
    expect(v.messages.at(-1)).toEqual({ type: "error", reason: "end the current session first" });
    expect(r.spawned).toHaveLength(1);
    expect(r.spawned[0]!.written).toEqual([]);
  });

  test("a detached session is neither attached nor written to", async () => {
    const r = registry();
    const first = await started(r);
    first.connection.closed();
    const second = viewer();
    await r.registry.connect(second).message(JSON.stringify(ACTION));
    expect(r.spawned).toHaveLength(2);
    expect(r.spawned[0]!.written).toEqual([]);
  });
});

describe("createLaunchResolver actions", () => {
  const base = {
    collectInventory: async () => ({
      companions: [{ path: ACME, health: "ready" as const, pairings: [] }],
    }),
    launchableAgents: async () => ["claude" as const, "opencode" as const],
    skillInventory: async () => ({ claude: ["mate-show-me"], opencode: [], agents: [] }),
    specExists: async (_path: string, capability: string) => capability === "acme-capability",
  };
  const { companionDigest } = require("./selection") as typeof import("./selection");
  const digest = companionDigest(ACME);

  test("returns the registry prompt for a valid action", async () => {
    const resolve = createLaunchResolver(base);
    expect(
      await resolve("claude", digest, { action: "show-me", subject: "acme-capability" }),
    ).toEqual({ companionPath: ACME, promptArgs: ["/mate-show-me acme-capability"] });
  });

  test("refuses an unregistered action, unsafe or unknown subject, and a missing skill", async () => {
    const resolve = createLaunchResolver(base);
    const reason = async (action: unknown, subject: unknown, agent = "claude") =>
      "reason" in (await resolve(agent, digest, { action, subject }));
    expect(await reason("nope", "acme-capability")).toBe(true);
    expect(await reason("show-me", "--evil")).toBe(true);
    expect(await reason("show-me", 7)).toBe(true);
    expect(await reason("show-me", "other-capability")).toBe(true);
    expect(await reason("show-me", "acme-capability", "opencode")).toBe(true);
  });
});

describe("Workset sessions", () => {
  const WORKSET_START = {
    type: "start",
    workset: "acme-login",
    companion: "abc",
    cols: 80,
    rows: 24,
  };
  const resolved = (sessionId: string) => ({
    companionPath: ACME,
    workset: { id: "acme-login", title: "Login with SSO" },
    argv: ["bun", "cli.mjs", "acme", "attach", "acme-login", "--session", sessionId],
  });

  test("start the attach helper the server resolved, under the session id it was given", async () => {
    const calls: Array<[string, string | null, string]> = [];
    const r = registry({
      resolveWorkset: async (id, digest, sessionId) => {
        calls.push([id, digest, sessionId]);
        return resolved(sessionId);
      },
    });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    const ready = v.messages.find((message) => message.type === "ready")!;
    expect(calls).toEqual([["acme-login", "abc", ready.sessionId as string]]);
    expect(r.spawned[0]!.request.argv).toEqual(resolved(ready.sessionId as string).argv);
    expect(ready.workset).toEqual({ id: "acme-login", title: "Login with SSO" });
    expect(r.registry.list()[0]!.workset).toEqual({ id: "acme-login", title: "Login with SSO" });
  });

  test("a second start for the same Workset attaches to the live session", async () => {
    let resolutions = 0;
    const r = registry({
      resolveWorkset: async (_id, _digest, sessionId) => {
        resolutions++;
        return resolved(sessionId);
      },
    });
    const first = viewer();
    await r.registry.connect(first).message(JSON.stringify(WORKSET_START));
    const second = viewer();
    await r.registry.connect(second).message(JSON.stringify(WORKSET_START));
    expect(resolutions).toBe(1);
    expect(r.spawned).toHaveLength(1);
    expect(types(first)).toContain("takenOver");
    expect(types(second)).toContain("ready");
  });

  test("the resolution's notice comes before the helper's output", async () => {
    const r = registry({
      resolveWorkset: async (_id, _digest, sessionId) => ({
        ...resolved(sessionId),
        notice: "workset/acme-api of acme-api is merged into the default branch.",
      }),
    });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    r.spawned[0]!.emit("helper output");
    expect(v.output).toBe(
      "workset/acme-api of acme-api is merged into the default branch.\r\nhelper output",
    );
    await r.registry.stopAll();
  });

  test("a refusal starts no process and is shown", async () => {
    const r = registry({
      resolveWorkset: async () => ({ reason: "no Workset agent credential is configured" }),
    });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    expect(r.spawned).toEqual([]);
    expect(v.messages).toContainEqual({
      type: "error",
      reason: "no Workset agent credential is configured",
    });
  });

  test("without a Workset resolver a Workset start is refused", async () => {
    const r = registry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    expect(r.spawned).toEqual([]);
    expect(String(v.messages[0]!.reason)).toContain("no service of this Studio");
  });

  test("are recorded as live sessions, whose end is announced once after the reap", async () => {
    const sessions = new LiveSessions();
    const ended: string[] = [];
    sessions.onEnded((id) => ended.push(id));
    const r = registry({
      sessions,
      limits: { termGraceMs: 20, reapMs: 20 },
      resolveWorkset: async (_id, _digest, sessionId) => resolved(sessionId),
    });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    expect([...sessions.busy()]).toEqual(["acme-login"]);

    const sessionId = v.messages.find((message) => message.type === "ready")!.sessionId as string;
    await Promise.all([r.registry.end(sessionId), r.registry.end(sessionId)]);
    await Promise.resolve();
    expect([...sessions.busy()]).toEqual([]);
    expect(ended).toEqual(["acme-login"]);
  });

  describe("when Claude closes", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    let sessions: LiveSessions;
    const exitRegistry = (seen: Array<[string, string[]]>) => {
      sessions = new LiveSessions();
      return registry({
        sessions,
        limits: { termGraceMs: 20, reapMs: 20 },
        resolveWorkset: async (_id, _digest, sessionId) => resolved(sessionId),
        onWorksetExit: async (id, companionPath) => {
          expect(companionPath).toBe(ACME);
          seen.push([id, [...sessions.busy()]]);
        },
      });
    };

    test("the Outcome is returned once, after the session is marked ended", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      await r.registry.connect(viewer()).message(JSON.stringify(WORKSET_START));
      r.spawned[0]!.exit(0);
      await settle();
      expect(seen).toEqual([["acme-login", []]]);
    });

    test("the Outcome is returned when no browser is attached", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      const connection = r.registry.connect(viewer());
      await connection.message(JSON.stringify(WORKSET_START));
      connection.closed();
      r.spawned[0]!.exit(130);
      await settle();
      expect(seen).toEqual([["acme-login", []]]);
    });

    test("a crash leaves the Outcome with the person", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      const connection = r.registry.connect(viewer());
      await connection.message(JSON.stringify(WORKSET_START));
      connection.closed();
      r.spawned[0]!.exit(137);
      await settle();
      expect(seen).toEqual([]);
    });

    test("closing the browser only detaches and returns nothing", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      const connection = r.registry.connect(viewer());
      await connection.message(JSON.stringify(WORKSET_START));
      connection.closed();
      await settle();
      expect(seen).toEqual([]);
      expect(r.registry.list()).toHaveLength(1);
      await r.registry.stopAll();
    });

    test("ending the session or stopping Studio returns nothing", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      const v = viewer();
      await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
      const sessionId = v.messages.find((message) => message.type === "ready")!.sessionId as string;
      await r.registry.end(sessionId);
      r.spawned[0]!.exit(143);
      await r.registry.stopAll();
      await settle();
      expect(seen).toEqual([]);
    });

    test("Return to automation ends the live session through the sessions, without a second return", async () => {
      const seen: Array<[string, string[]]> = [];
      const r = exitRegistry(seen);
      const v = viewer();
      await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
      await sessions.close(ACME, "acme-login", "returned");
      expect(r.registry.list()).toEqual([]);
      expect(v.messages).toContainEqual({ type: "ended", reason: "returned" });
      expect(r.signals).toContainEqual([r.spawned[0]!.pid, "SIGTERM"]);
      await sessions.close(ACME, "acme-login", "returned");
      await settle();
      expect(seen).toEqual([]);
    });

    test("Delete tells the person the Outcome was deleted", async () => {
      const r = exitRegistry([]);
      const v = viewer();
      await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
      await r.registry.endWorkset(ACME, "acme-login", "deleted");
      expect(v.messages).toContainEqual({ type: "ended", reason: "deleted" });
    });

    test("another companion's Workset of the same id keeps its session", async () => {
      const r = exitRegistry([]);
      await r.registry.connect(viewer()).message(JSON.stringify(WORKSET_START));
      await r.registry.endWorkset(path.join(ACME, "..", "acme-other"), "acme-login", "returned");
      expect(r.registry.list()).toHaveLength(1);
      await r.registry.stopAll();
    });

    test("a failing return never breaks the registry", async () => {
      const r = registry({
        limits: { termGraceMs: 20, reapMs: 20 },
        resolveWorkset: async (_id, _digest, sessionId) => resolved(sessionId),
        onWorksetExit: async () => {
          throw new Error("returning failed");
        },
      });
      await r.registry.connect(viewer()).message(JSON.stringify(WORKSET_START));
      r.spawned[0]!.exit(0);
      await settle();
      expect(r.registry.list()).toEqual([]);
    });
  });

  test("count toward the cap with companion sessions, and ending one ends its helper", async () => {
    const r = registry({
      limits: { termGraceMs: 20, reapMs: 20, sessions: 2 },
      resolveWorkset: async (_id, _digest, sessionId) => resolved(sessionId),
    });
    await started(r);
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(WORKSET_START));
    expect(r.registry.list().map((session) => session.workset?.id ?? session.agent)).toEqual([
      "claude",
      "acme-login",
    ]);
    const third = viewer();
    await r.registry.connect(third).message(JSON.stringify(START));
    expect(String(third.messages[0]!.reason)).toContain("2 attached sessions");

    const sessionId = v.messages.find((message) => message.type === "ready")!.sessionId as string;
    await r.registry.end(sessionId);
    expect(r.signals).toContainEqual([r.spawned[1]!.pid, "SIGTERM"]);
  });
});

describe("plugin terminals", () => {
  const PLUGIN_START = {
    type: "start",
    pluginTerminal: "acme-login",
    companion: "abc",
    cols: 80,
    rows: 24,
  };

  function pluginRegistry(overrides: Partial<TerminalRegistryOptions> = {}) {
    const resolved: [string, string | null][] = [];
    const exits: [string, number, string][] = [];
    const r = registry({
      resolvePluginTerminal: async (kind, digest) => {
        resolved.push([kind, digest]);
        return kind === "acme-login"
          ? { companionPath: ACME, title: "Acme login", argv: ["acme", "login"], notice: "hello" }
          : { reason: `no plugin of this Studio starts terminal "${kind}"` };
      },
      onPluginTerminalExit: async (kind, status, companionPath) => {
        exits.push([kind, status, companionPath]);
      },
      ...overrides,
    });
    return { ...r, resolved, exits };
  }

  test("runs the resolved argv titled as the plugin resolved", async () => {
    const r = pluginRegistry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(PLUGIN_START));
    expect(r.resolved).toEqual([["acme-login", "abc"]]);
    expect(r.spawned[0]!.request.argv).toEqual(["acme", "login"]);
    expect(r.spawned[0]!.request.cwd).toBe(ACME);
    expect(v.messages.find((m) => m.type === "ready")?.plugin).toEqual({
      kind: "acme-login",
      title: "Acme login",
    });
    expect(v.output).toContain("hello");
    expect(r.registry.list()[0]?.plugin).toEqual({ kind: "acme-login", title: "Acme login" });
  });

  test("ignores a browser-supplied argv, path or command", async () => {
    const r = pluginRegistry();
    await r.registry.connect(viewer()).message(
      JSON.stringify({
        ...PLUGIN_START,
        argv: ["acme", "other"],
        command: "acme other",
        companionPath: "/companions/other",
      }),
    );
    expect(r.spawned[0]!.request.argv).toEqual(["acme", "login"]);
    expect(r.spawned[0]!.request.cwd).toBe(ACME);
  });

  test("an unknown kind starts nothing and shows the reason", async () => {
    const r = pluginRegistry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify({ ...PLUGIN_START, pluginTerminal: "x" }));
    expect(r.spawned).toHaveLength(0);
    expect(v.messages).toContainEqual({
      type: "error",
      reason: 'no plugin of this Studio starts terminal "x"',
    });
  });

  test("without a plugin resolver nothing starts", async () => {
    const r = registry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(PLUGIN_START));
    expect(r.spawned).toHaveLength(0);
    expect(types(v)).toEqual(["error"]);
  });

  test("a plugin refusal starts nothing and shows the reason", async () => {
    const r = pluginRegistry({ resolvePluginTerminal: async () => ({ reason: "not now" }) });
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(PLUGIN_START));
    expect(r.spawned).toHaveLength(0);
    expect(v.messages).toContainEqual({ type: "error", reason: "not now" });
  });

  test("a start naming a Workset and a plugin terminal is refused", async () => {
    const r = pluginRegistry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify({ ...PLUGIN_START, workset: "acme-a" }));
    expect(r.spawned).toHaveLength(0);
    expect(types(v)).toEqual(["error"]);
  });

  test("the exit status reaches the viewer and the plugin", async () => {
    const r = pluginRegistry();
    const v = viewer();
    await r.registry.connect(v).message(JSON.stringify(PLUGIN_START));
    r.spawned[0]!.exit(0);
    await sleep(60);
    expect(v.messages).toContainEqual({ type: "exit", status: 0 });
    expect(r.exits).toEqual([["acme-login", 0, ACME]]);
    expect(r.registry.list()).toHaveLength(0);
  });

  test("an ended session does not call the plugin's onExit", async () => {
    const r = pluginRegistry();
    const connection = r.registry.connect(viewer());
    await connection.message(JSON.stringify(PLUGIN_START));
    await connection.message(JSON.stringify({ type: "end" }));
    await sleep(60);
    expect(r.exits).toEqual([]);
  });
});
