import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { createTempDir, withEnv } from "../../../test/fixtures";
import type { SessionContextResult } from "../src/runtime/session-context";
import { buildOpenCodeGuidance } from "../src/runtime/companion-guidance";
import { writeProjectionPair } from "../src/runtime/projection";
import { repoLocalRegistryPath } from "../src/runtime/repo-local";
import { createMatePiExtension } from "./index";

const LAUNCH = Symbol.for("mate.pi-extension.launch");
const tempRoots: string[] = [];

type Handler = (event: any, ctx: any) => unknown;

/** Records what the extension registers; `emit` runs the handlers of one event in order. */
type Bus = Map<string, Set<(data: unknown) => unknown>>;

/** One pi session's event bus: every extension loaded in that session shares it. */
function sessionBus(): Bus {
  return new Map();
}

function fakePi(bus: Bus = sessionBus()) {
  const handlers = new Map<string, Handler[]>();
  const subscriptions: (() => void)[] = [];
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    events: {
      emit(channel: string, data: unknown) {
        for (const handler of [...(bus.get(channel) ?? [])]) void handler(data);
      },
      on(channel: string, handler: (data: unknown) => unknown) {
        const set = bus.get(channel) ?? new Set();
        bus.set(channel, set);
        set.add(handler);
        const off = () => set.delete(handler);
        subscriptions.push(off);
        return off;
      },
    },
  };
  async function emit(name: string, event: unknown, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
    /** pi drops an ended session's bus subscriptions when it replaces the runtime. */
    if (name === "session_shutdown") for (const off of subscriptions) off();
    return results;
  }
  return { pi: pi as never, handlers, emit, bus };
}

function uiContext(cwd: string) {
  return { cwd, hasUI: true, ui: { notify: mock((_message: string, _level?: string) => {}) } };
}

interface PromptEvent {
  systemPromptOptions: {
    sections: Record<string, string>;
    contextFiles: { path: string; content: string }[];
    cwd: string;
  };
}

function promptEvent(
  cwd: string,
  contextFiles: PromptEvent["systemPromptOptions"]["contextFiles"] = [],
) {
  return { systemPromptOptions: { sections: {}, contextFiles, cwd } } satisfies PromptEvent;
}

/** Fake pis whose session pi has already started, as it always has before the first tool call. */
const started = new WeakSet<object>();

async function blockedReason(
  emit: ReturnType<typeof fakePi>["emit"],
  ctx: unknown,
  toolName: string,
  input: Record<string, unknown>,
  options: { started?: boolean } = {},
): Promise<string | undefined> {
  if (options.started !== false && !started.has(emit)) {
    started.add(emit);
    await emit("session_start", { reason: "startup" }, ctx);
  }
  const results = await emit("tool_call", { toolName, toolCallId: "t1", input }, ctx);
  const blocked = results.find(
    (result): result is { block: true; reason?: string } =>
      typeof result === "object" &&
      result !== null &&
      (result as { block?: boolean }).block === true,
  );
  return blocked ? (blocked.reason ?? "") : undefined;
}

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[LAUNCH];
});

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[LAUNCH];
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function scenario(options: { skills?: boolean } = {}) {
  const root = await fs.realpath(await createTempDir("pi-extension-"));
  tempRoots.push(root);
  const repo = path.join(root, "repo");
  const companion = path.join(root, "companion");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(path.join(companion, "wrappers", "bin"), { recursive: true });
  spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  await fs.writeFile(
    path.join(companion, "AGENTS.md"),
    "# Team rules\n\nRepo $MATE_REPO_PATH ($MATE_REPO_ID) of $MATE_ARTIFACT_PATH.\n",
  );
  if (options.skills) {
    await fs.mkdir(path.join(companion, ".agents", "skills", "acme"), { recursive: true });
  }
  return { root, repo, companion, wrapperBin: path.join(companion, "wrappers", "bin") };
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

/** The environment `mate pi` gives pi: a guidance payload plus the session variables. */
function launchEnvironment(
  s: Scenario,
  options: { companionScoped?: boolean; capabilities?: string[]; payload?: string } = {},
): Record<string, string | undefined> {
  const guidance = buildOpenCodeGuidance(
    (options.capabilities ?? []).map((name) => ({ name })),
    { companionScoped: options.companionScoped },
  );
  return {
    PATH: "/usr/bin",
    MATE_ARTIFACT_PATH: s.companion,
    ...(options.companionScoped ? {} : { MATE_REPO_PATH: s.repo, MATE_REPO_ID: "acme" }),
    MATE_WRAPPER_BIN_PATH: s.wrapperBin,
    MATE_POLICY_JSON: "{}",
    MATE_VERSION: "1.2.3",
    MATE_GUIDANCE_JSON: options.payload ?? JSON.stringify(guidance),
  };
}

describe("a session started by mate pi", () => {
  test("adds the companion policy section with its placeholders filled", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const event = promptEvent(s.repo);

    const results = await emit("before_agent_start", event, uiContext(s.repo));

    const section = event.systemPromptOptions.sections.mate_companion;
    expect(section).toContain("<companion-policy ");
    expect(section).toContain(s.repo);
    expect(section).toContain(s.companion);
    expect(section).not.toContain("$MATE_");
    /** Returning a prompt would replace pi's whole system prompt for the run. */
    for (const result of results) expect(result ?? {}).not.toHaveProperty("systemPrompt");
  });

  test("adds the codebase exploration rules of the enabled capabilities", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s, { capabilities: ["graphify"] }),
      cwd: s.repo,
      argv: ["pi"],
    })(pi);
    const event = promptEvent(s.repo);

    await emit("before_agent_start", event, uiContext(s.repo));

    expect(event.systemPromptOptions.sections.mate_companion).toContain(
      "<codebase-exploration-rules",
    );
  });

  test("adds the companion AGENTS.md as one context file, by its real path, placeholders filled", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const event = promptEvent(s.repo, [
      { path: path.join(s.repo, "AGENTS.md"), content: "repo rules" },
    ]);

    await emit("before_agent_start", event, uiContext(s.repo));

    expect(event.systemPromptOptions.contextFiles).toEqual([
      { path: path.join(s.repo, "AGENTS.md"), content: "repo rules" },
      {
        path: path.join(s.companion, "AGENTS.md"),
        content: `# Team rules\n\nRepo ${s.repo} (acme) of ${s.companion}.\n`,
      },
    ]);
  });

  test("keeps the companion AGENTS.md out when pi runs with --no-context-files", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi", "--no-context-files"],
    })(pi);
    const event = promptEvent(s.repo);

    await emit("before_agent_start", event, uiContext(s.repo));

    expect(event.systemPromptOptions.contextFiles).toEqual([]);
    expect(event.systemPromptOptions.sections.mate_companion).toContain("<companion-policy ");
  });

  test("a second run of the session does not add the context file again", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const event = promptEvent(s.repo);

    await emit("before_agent_start", event, uiContext(s.repo));
    await emit("before_agent_start", event, uiContext(s.repo));

    expect(event.systemPromptOptions.contextFiles).toHaveLength(1);
  });

  test("offers the companion's shared skills", async () => {
    const s = await scenario({ skills: true });
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);

    const results = await emit(
      "resources_discover",
      { cwd: s.repo, reason: "startup" },
      uiContext(s.repo),
    );

    expect(results).toEqual([{ skillPaths: [path.join(s.companion, ".agents", "skills")] }]);
  });

  test("offers no skill path when the companion has no .agents/skills", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);

    const results = await emit(
      "resources_discover",
      { cwd: s.repo, reason: "startup" },
      uiContext(s.repo),
    );

    expect(results.filter((result) => result !== undefined)).toEqual([]);
  });

  test("sets the session variables for the shells pi spawns and masks the payload", async () => {
    const s = await scenario();
    const env = launchEnvironment(s);
    const { pi, emit } = fakePi();

    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(pi);
    await emit("session_start", { reason: "startup" }, uiContext(s.repo));

    expect(env).toMatchObject({
      MATE_ARTIFACT_PATH: s.companion,
      MATE_REPO_PATH: s.repo,
      MATE_REPO_ID: "acme",
      MATE_WRAPPER_BIN_PATH: s.wrapperBin,
      MATE_POLICY_JSON: "{}",
      MATE_GUIDANCE_JSON: "",
    });
    expect(env.PATH?.startsWith(s.wrapperBin)).toBe(true);
  });

  test("blocks a read of a secret file and a commit with a model trailer", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const ctx = uiContext(s.repo);

    expect(await blockedReason(emit, ctx, "read", { path: path.join(s.repo, ".env") })).toContain(
      "secret files are off-limits",
    );
    expect(await blockedReason(emit, ctx, "read", { path: path.join(s.repo, ".ENV") })).toContain(
      "secret files are off-limits",
    );
    expect(
      await blockedReason(emit, ctx, "bash", {
        command: 'git commit -m "x\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
      }),
    ).toBeDefined();
    expect(
      await blockedReason(emit, ctx, "write", {
        path: path.join(s.repo, "docs", "plan.md"),
        content: "# plan",
      }),
    ).toContain("guardrail");
  });

  test("resolves relative tool paths against pi's working directory, not the repository root", async () => {
    const s = await scenario();
    await fs.mkdir(path.join(s.repo, "packages", "app"), { recursive: true });
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);

    expect(
      await blockedReason(emit, uiContext(path.join(s.repo, "packages", "app")), "read", {
        path: ".env",
      }),
    ).toContain("secret files are off-limits");
    expect(
      await blockedReason(emit, uiContext(s.companion), "write", {
        path: "notes.md",
        content: "x",
      }),
    ).toBeUndefined();
  });

  test("does not check tools it has no mapping for, and allows ordinary calls", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const ctx = uiContext(s.repo);

    expect(
      await blockedReason(emit, ctx, "web_fetch", { url: "https://example.com/.env" }),
    ).toBeUndefined();
    expect(
      await blockedReason(emit, ctx, "write", {
        path: path.join(s.repo, "src", "main.ts"),
        content: "x",
      }),
    ).toBeUndefined();
  });

  test("never takes over pi's project trust decision", async () => {
    const s = await scenario();
    const { pi, handlers } = fakePi();

    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);

    expect(handlers.has("project_trust")).toBe(false);
  });
});

describe("a companion-scoped session", () => {
  test("replaces the natively loaded AGENTS.md by the filled text instead of duplicating it", async () => {
    const s = await scenario();
    const link = path.join(s.root, "companion-link");
    await fs.symlink(s.companion, link, "dir");
    const { pi, emit } = fakePi();
    const env = launchEnvironment(s, { companionScoped: true });
    await createMatePiExtension({ env, cwd: s.companion, argv: ["pi"] })(pi);
    const event = promptEvent(s.companion, [
      { path: path.join(link, "AGENTS.md"), content: "raw $MATE_ARTIFACT_PATH" },
    ]);

    await emit("before_agent_start", event, uiContext(s.companion));

    expect(event.systemPromptOptions.contextFiles).toHaveLength(1);
    expect(event.systemPromptOptions.contextFiles[0]?.path).toBe(
      path.join(s.companion, "AGENTS.md"),
    );
    expect(event.systemPromptOptions.contextFiles[0]?.content).toContain(`of ${s.companion}.`);
    expect(event.systemPromptOptions.contextFiles[0]?.content).not.toContain("raw ");
    expect(event.systemPromptOptions.sections.mate_companion).not.toContain("$MATE_");
  });

  test("carries no repository variables", async () => {
    const s = await scenario();
    const env = launchEnvironment(s, { companionScoped: true });
    const { pi, emit } = fakePi();

    await createMatePiExtension({ env, cwd: s.companion, argv: ["pi"] })(pi);
    await emit("session_start", { reason: "startup" }, uiContext(s.companion));

    expect("MATE_REPO_PATH" in env).toBe(false);
    expect("MATE_REPO_ID" in env).toBe(false);
  });
});

describe("loading twice", () => {
  test("registers once when both mate pi and the wrap shim load the extension", async () => {
    const s = await scenario();
    const first = fakePi();
    const second = fakePi(first.bus);
    const load = () =>
      createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] });

    await load()(first.pi);
    await load()(second.pi);

    expect(first.handlers.get("before_agent_start")).toHaveLength(1);
    expect(first.handlers.get("tool_call")).toHaveLength(1);
    expect(first.handlers.get("resources_discover")).toHaveLength(1);
    expect(second.handlers.size).toBe(0);
  });

  test("a second session in the same process gets its own guard", async () => {
    const s = await scenario();
    const parent = fakePi();
    const child = fakePi();
    const load = () =>
      createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] });

    await load()(parent.pi);
    await load()(child.pi);

    expect(child.handlers.get("tool_call")).toHaveLength(1);
    expect(
      await blockedReason(child.emit, uiContext(s.repo), "read", {
        path: path.join(s.repo, "." + "env"),
      }),
    ).toContain("secret files are off-limits");
  });

  test("ending one session leaves another session's guard in place", async () => {
    const s = await scenario();
    const parent = fakePi();
    const child = fakePi();
    const load = () =>
      createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] });
    await load()(parent.pi);
    await load()(child.pi);

    await child.emit("session_shutdown", { reason: "quit" }, uiContext(s.repo));
    const again = fakePi(parent.bus);
    await load()(again.pi);

    expect(again.handlers.size).toBe(0);
  });
});

describe("after pi replaces the session", () => {
  async function replaced(env: Record<string, string | undefined>, cwd: string, reason = "new") {
    const first = fakePi();
    const second = fakePi(first.bus);
    await createMatePiExtension({ env, cwd, argv: ["pi"] })(first.pi);
    await first.emit("session_start", { reason: "startup" }, uiContext(cwd));
    await first.emit("session_shutdown", { reason }, uiContext(cwd));
    await createMatePiExtension({ env, cwd, argv: ["pi"] })(second.pi);
    return { first, second, ctx: uiContext(cwd) };
  }

  for (const reason of ["new", "resume", "fork", "reload"]) {
    test(`a mate pi session is guarded again after ${reason}`, async () => {
      const s = await scenario({ skills: true });
      const env = launchEnvironment(s);

      const { second, ctx } = await replaced(env, s.repo, reason);

      expect(second.handlers.get("before_agent_start")).toHaveLength(1);
      expect(second.handlers.get("tool_call")).toHaveLength(1);
      expect(second.handlers.get("resources_discover")).toHaveLength(1);
      expect(
        await blockedReason(second.emit, ctx, "read", { path: path.join(s.repo, ".env") }),
      ).toContain("secret files are off-limits");
      const event = promptEvent(s.repo);
      await second.emit("before_agent_start", event, ctx);
      expect(event.systemPromptOptions.sections.mate_companion).toContain("<companion-policy ");
      expect(event.systemPromptOptions.contextFiles).toHaveLength(1);
      expect(await second.emit("resources_discover", { cwd: s.repo }, ctx)).toEqual([
        { skillPaths: [path.join(s.companion, ".agents", "skills")] },
      ]);
    });
  }

  test("a companion-scoped mate pi session stays managed, though the first start masked the payload", async () => {
    const s = await scenario();
    const env = launchEnvironment(s, { companionScoped: true });

    const { second, ctx } = await replaced(env, s.companion);

    expect(env.MATE_GUIDANCE_JSON).toBe("");
    const event = promptEvent(s.companion);
    await second.emit("before_agent_start", event, ctx);
    expect(event.systemPromptOptions.sections.mate_companion).toContain("<companion-policy ");
    expect(event.systemPromptOptions.contextFiles.map((file) => file.path)).toEqual([
      path.join(s.companion, "AGENTS.md"),
    ]);
    expect(
      await blockedReason(second.emit, ctx, "read", { path: path.join(s.companion, ".env") }),
    ).toContain("secret files are off-limits");
  });

  test("a duplicate load in the new runtime's pass is still dropped", async () => {
    const s = await scenario();
    const env = launchEnvironment(s);
    const { second } = await replaced(env, s.repo);
    const third = fakePi(second.bus);

    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(third.pi);

    expect(second.handlers.get("tool_call")).toHaveLength(1);
    expect(third.handlers.size).toBe(0);
  });

  test("without a shutdown the second load registers nothing", async () => {
    const s = await scenario();
    const first = fakePi();
    const second = fakePi(first.bus);
    const env = launchEnvironment(s);
    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(first.pi);

    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(second.pi);

    expect(second.handlers.size).toBe(0);
  });
});

describe("outside mate", () => {
  test("has no effect without a launch payload or a projection, apart from one notice", async () => {
    const root = await fs.realpath(await createTempDir("pi-extension-bare-"));
    tempRoots.push(root);
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
    const before = { ...env };
    const querySessionContext = mock(async (): Promise<SessionContextResult> => ({
      ok: false,
      error: { code: "not-wrapped", message: "no projection" },
    }));
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env, cwd: root, argv: ["pi"], querySessionContext })(pi);
    const ctx = uiContext(root);
    const event = promptEvent(root);

    await emit("session_start", { reason: "startup" }, ctx);
    await emit("before_agent_start", event, ctx);
    const skills = await emit("resources_discover", { cwd: root, reason: "startup" }, ctx);

    expect(event.systemPromptOptions).toEqual({ sections: {}, contextFiles: [], cwd: root });
    expect(skills.filter((result) => result !== undefined)).toEqual([]);
    expect(
      await blockedReason(emit, ctx, "read", { path: path.join(root, ".env") }),
    ).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify.mock.calls[0]?.[0]).toContain("no projection");
    expect(env).toEqual(before);
  });

  test("a nested pi does not take the inherited variables for a launch", async () => {
    const s = await scenario();
    const env = { ...launchEnvironment(s), MATE_GUIDANCE_JSON: "" };
    const querySessionContext = mock(async (): Promise<SessionContextResult> => ({
      ok: false,
      error: { code: "not-wrapped", message: "no projection" },
    }));
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"], querySessionContext })(pi);
    const event = promptEvent(s.repo);

    await emit("before_agent_start", event, uiContext(s.repo));

    expect(querySessionContext).toHaveBeenCalledWith(s.repo);
    expect(event.systemPromptOptions.sections).toEqual({});
    expect(event.systemPromptOptions.contextFiles).toEqual([]);
  });

  test("a launch payload decides without asking the registry", async () => {
    const s = await scenario();
    const querySessionContext = mock(async (): Promise<SessionContextResult> => {
      throw new Error("must not be asked");
    });
    const { pi, emit } = fakePi();

    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      querySessionContext,
    })(pi);
    await emit("session_start", { reason: "startup" }, uiContext(s.repo));

    expect(querySessionContext).not.toHaveBeenCalled();
  });
});

describe("a plain pi in a wrapped repository", () => {
  async function wrappedScenario() {
    const s = await scenario({ skills: true });
    await fs.mkdir(path.join(s.companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(s.companion, ".mate", "config", "framework.yaml"),
      "capabilities: []\n",
    );
    const registryPath = repoLocalRegistryPath(s.repo);
    await fs.mkdir(path.dirname(registryPath), { recursive: true });
    await fs.writeFile(registryPath, "companions: []\n", "utf8");
    writeProjectionPair(s.repo, {
      stamp: "stamp",
      projection: {
        version: "0.0.0",
        companionPath: s.companion,
        repositoryPath: s.repo,
        repositoryId: "acme",
        wrapperBinPath: s.wrapperBin,
        reactDoctorBinPath: path.join(s.companion, "react-doctor"),
        graphifyOut: path.join(s.companion, ".graphify", "acme", "graphify-out"),
      },
    });
    const home = path.join(s.root, "home");
    await fs.mkdir(path.join(home, ".mate", "runtime", "wrappers", "bin"), { recursive: true });
    const registered = mock(async (_dir: string): Promise<SessionContextResult> => ({
      ok: true,
      checkoutRoot: s.repo,
      context: {
        companionPath: s.companion,
        repositoryPath: s.repo,
        repositoryId: "acme",
        policyJson: "{}",
      },
    }));
    return { s, home, registered };
  }

  test("takes its context from the registered companion the projection names", async () => {
    const { s, home, registered } = await wrappedScenario();
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env,
        cwd: s.repo,
        argv: ["pi"],
        querySessionContext: registered,
      })(pi);
      const ctx = uiContext(s.repo);
      const event = promptEvent(s.repo);

      await emit("before_agent_start", event, ctx);
      const skills = await emit("resources_discover", { cwd: s.repo, reason: "startup" }, ctx);

      expect(registered).toHaveBeenCalledWith(s.repo);
      expect(event.systemPromptOptions.sections.mate_companion).toContain("<companion-policy ");
      expect(event.systemPromptOptions.sections.mate_companion).not.toContain("$MATE_");
      expect(event.systemPromptOptions.contextFiles.map((file) => file.path)).toEqual([
        path.join(s.companion, "AGENTS.md"),
      ]);
      expect(skills).toEqual([{ skillPaths: [path.join(s.companion, ".agents", "skills")] }]);
      expect(await blockedReason(emit, ctx, "read", { path: path.join(s.repo, ".env") })).toContain(
        "secret files are off-limits",
      );
      expect(env.MATE_ARTIFACT_PATH).toBe(s.companion);
      expect(env.MATE_POLICY_JSON).toBe("{}");
    });
  });

  for (const code of [
    "not-wrapped",
    "companion-missing",
    "companion-not-registered",
    "repository-not-linked",
  ] as const) {
    test(`stays inert and shows one notice when the registry answers ${code}`, async () => {
      const { s } = await wrappedScenario();
      const message = `acme registry message for ${code}`;
      const querySessionContext = mock(async (): Promise<SessionContextResult> => ({
        ok: false,
        error: { code, message },
      }));
      const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
      const { pi, emit } = fakePi();
      await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"], querySessionContext })(pi);
      const ctx = uiContext(s.repo);
      const event = promptEvent(s.repo);

      await emit("session_start", { reason: "startup" }, ctx);
      await emit("before_agent_start", event, ctx);
      const skills = await emit("resources_discover", { cwd: s.repo, reason: "startup" }, ctx);

      expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
      expect(ctx.ui.notify.mock.calls[0]?.[0]).toContain(message);
      expect(event.systemPromptOptions).toEqual({ sections: {}, contextFiles: [], cwd: s.repo });
      expect(skills.filter((result) => result !== undefined)).toEqual([]);
      expect(
        await blockedReason(emit, ctx, "read", { path: path.join(s.repo, ".env") }),
      ).toBeUndefined();
      expect(env).toEqual({ PATH: "/usr/bin" });
    });
  }

  test("asks the registry again after the session is replaced and guards the new runtime", async () => {
    const { s, home, registered } = await wrappedScenario();
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      const first = fakePi();
      const second = fakePi();
      const load = () =>
        createMatePiExtension({ env, cwd: s.repo, argv: ["pi"], querySessionContext: registered });
      await load()(first.pi);
      await first.emit("session_start", { reason: "startup" }, uiContext(s.repo));
      await first.emit("session_shutdown", { reason: "new" }, uiContext(s.repo));
      await load()(second.pi);
      await second.emit("session_start", { reason: "new" }, uiContext(s.repo));

      expect(registered).toHaveBeenCalledTimes(2);
      expect(second.handlers.get("tool_call")).toHaveLength(1);
      expect(
        await blockedReason(second.emit, uiContext(s.repo), "read", {
          path: path.join(s.repo, ".env"),
        }),
      ).toContain("secret files are off-limits");
    });
  });

  test("blocks every tool call when the registry cannot be read", async () => {
    const { s } = await wrappedScenario();
    const querySessionContext = mock(async (): Promise<SessionContextResult> => {
      throw new Error("global config is unreadable");
    });
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: { PATH: "/usr/bin" },
      cwd: s.repo,
      argv: ["pi"],
      querySessionContext,
    })(pi);
    const ctx = uiContext(s.repo);

    await emit("session_start", { reason: "startup" }, ctx);

    const reason = "mate could not start: global config is unreadable; run `mate doctor`";
    expect(await blockedReason(emit, ctx, "read", { path: path.join(s.repo, "a.ts") })).toBe(
      reason,
    );
    expect(await blockedReason(emit, ctx, "my_custom_tool", {})).toBe(reason);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify.mock.calls[0]?.[0]).toContain("global config is unreadable");
  });
});

describe("a mate extension that cannot start", () => {
  const doctorHint = "run `mate doctor`";

  test("blocks every tool call and shows the reason once when the module cannot be imported", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      loadCore: async () => {
        throw new Error("Cannot find module '../src/pi/extension-core'");
      },
    })(pi);
    const ctx = uiContext(s.repo);

    await emit("session_start", { reason: "startup" }, ctx);

    const reason = `mate could not start: Cannot find module '../src/pi/extension-core'; ${doctorHint}`;
    expect(await blockedReason(emit, ctx, "read", { path: "/x" })).toBe(reason);
    expect(await blockedReason(emit, ctx, "bash", { command: "ls" })).toBe(reason);
    expect(await blockedReason(emit, ctx, "some_extension_tool", {})).toBe(reason);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify.mock.calls[0]?.[0]).toBe(reason);
  });

  test("blocks every tool call when the guidance payload is invalid", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s, { payload: "{not json" }),
      cwd: s.repo,
      argv: ["pi"],
    })(pi);
    const ctx = uiContext(s.repo);

    const reason = await blockedReason(emit, ctx, "read", { path: path.join(s.repo, "a.ts") });

    expect(reason).toContain("mate could not start:");
    expect(reason).toContain("guidance data is not valid JSON");
    expect(reason).toContain(doctorHint);
  });

  test("blocks every tool call when the runtime directory is missing", async () => {
    const s = await scenario();
    const home = path.join(s.root, "empty-home");
    await fs.mkdir(home);
    const env = launchEnvironment(s);
    delete env.MATE_WRAPPER_BIN_PATH;
    const { pi, emit } = fakePi();

    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(pi);
    const reason = await withEnv("HOME", home, () =>
      blockedReason(emit, uiContext(s.repo), "read", { path: "/x" }),
    );

    expect(reason).toContain("mate could not start:");
    expect(reason).toContain("runtime directory");
    expect(reason).toContain(doctorHint);
  });

  test("a second load in the same pass stays silent, so the first handlers are the only ones", async () => {
    const s = await scenario();
    const first = fakePi();
    const second = fakePi(first.bus);
    const broken = () =>
      createMatePiExtension({
        env: launchEnvironment(s),
        cwd: s.repo,
        argv: ["pi"],
        loadCore: async () => {
          throw new Error("boom");
        },
      });

    await broken()(first.pi);
    await broken()(second.pi);

    expect(first.handlers.get("tool_call")).toHaveLength(1);
    expect(second.handlers.size).toBe(0);
  });

  test("activates anyway when pi has no event bus to claim the session on", async () => {
    const s = await scenario();
    const { pi } = fakePi();
    delete (pi as { events?: unknown }).events;
    const activateMatePi = mock(async () => {});
    const loadCore = mock(async () => ({ activateMatePi }));

    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      loadCore: loadCore as never,
    })(pi as never);

    expect(loadCore).toHaveBeenCalledTimes(1);
    expect(activateMatePi).toHaveBeenCalledTimes(1);
  });

  test("blocks every tool call when the session claim throws", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    (pi as { events: { emit: () => void } }).events.emit = () => {
      throw new Error("bus broke");
    };
    const activateMatePi = mock(async () => {});
    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      loadCore: (async () => ({ activateMatePi })) as never,
    })(pi as never);
    const ctx = uiContext(s.repo);

    expect(await blockedReason(emit, ctx, "read", { path: "/x" })).toBe(
      "mate could not start: bus broke; run `mate doctor`",
    );
    expect(activateMatePi).not.toHaveBeenCalled();
  });

  test("a start that failed stays failed in the next runtime: every tool is blocked again", async () => {
    const s = await scenario();
    const first = fakePi();
    const second = fakePi(first.bus);
    const broken = () =>
      createMatePiExtension({
        env: launchEnvironment(s),
        cwd: s.repo,
        argv: ["pi"],
        loadCore: async () => {
          throw new Error("boom");
        },
      });
    await broken()(first.pi);
    await first.emit("session_shutdown", { reason: "new" }, uiContext(s.repo));

    await broken()(second.pi);

    const ctx = uiContext(s.repo);
    await second.emit("session_start", { reason: "new" }, ctx);
    const reason = "mate could not start: boom; run `mate doctor`";
    expect(await blockedReason(second.emit, ctx, "read", { path: "/x" })).toBe(reason);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  });

  test("an invalid payload stays failed after the session is replaced", async () => {
    const s = await scenario();
    const env = launchEnvironment(s, { payload: "{not json" });
    const first = fakePi();
    const second = fakePi();
    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(first.pi);
    await first.emit("session_shutdown", { reason: "reload" }, uiContext(s.repo));

    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(second.pi);

    const reason = await blockedReason(second.emit, uiContext(s.repo), "read", { path: "/x" });
    expect(reason).toContain("guidance data is not valid JSON");
  });
});

/** Two folders with their own companions, each wrapped and registered. */
async function twoWrappedRepositories() {
  const root = await fs.realpath(await createTempDir("pi-extension-two-"));
  tempRoots.push(root);
  const make = async (name: string) => {
    const repo = path.join(root, name, "repo");
    const companion = path.join(root, name, "companion");
    await fs.mkdir(path.join(companion, "wrappers", "bin"), { recursive: true });
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    await fs.writeFile(path.join(companion, "AGENTS.md"), `# ${name} rules for $MATE_REPO_ID\n`);
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "capabilities: []\n",
    );
    const registryPath = repoLocalRegistryPath(repo);
    await fs.mkdir(path.dirname(registryPath), { recursive: true });
    await fs.writeFile(registryPath, "companions: []\n", "utf8");
    writeProjectionPair(repo, {
      stamp: "stamp",
      projection: {
        version: "0.0.0",
        companionPath: companion,
        repositoryPath: repo,
        repositoryId: name,
        wrapperBinPath: path.join(companion, "wrappers", "bin"),
        reactDoctorBinPath: path.join(companion, "react-doctor"),
        graphifyOut: path.join(companion, ".graphify", name, "graphify-out"),
      },
    });
    return { repo, companion, name };
  };
  const a = await make("alpha");
  const b = await make("beta");
  const home = path.join(root, "home");
  await fs.mkdir(path.join(home, ".mate", "runtime", "wrappers", "bin"), { recursive: true });
  const registry = mock(async (dir: string): Promise<SessionContextResult> => {
    const match = [a, b].find(
      (entry) => dir === entry.repo || dir.startsWith(entry.repo + path.sep),
    );
    if (!match) {
      return {
        ok: false,
        error: { code: "not-wrapped", message: `no mate projection covers ${dir}.` },
      };
    }
    return {
      ok: true,
      checkoutRoot: match.repo,
      context: {
        companionPath: match.companion,
        repositoryPath: match.repo,
        repositoryId: match.name,
        policyJson: "{}",
      },
    };
  });
  return { root, a, b, home, registry };
}

describe("a session in another folder than the one pi started in", () => {
  test("plain pi resolves the runtime's folder, not the process's", async () => {
    const { root, a, b, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env,
        cwd: unwrapped,
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);
      const ctx = uiContext(b.repo);
      await emit("session_start", { reason: "resume" }, ctx);
      const event = promptEvent(b.repo);
      await emit("before_agent_start", event, ctx);

      expect(registry).toHaveBeenCalledTimes(1);
      expect(registry).toHaveBeenCalledWith(b.repo);
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      expect(event.systemPromptOptions.contextFiles.map((file) => file.path)).toEqual([
        path.join(b.companion, "AGENTS.md"),
      ]);
      expect(env.MATE_ARTIFACT_PATH).toBe(b.companion);
      expect(
        await blockedReason(emit, ctx, "write", {
          path: path.join(b.repo, "docs", "plan.md"),
          content: "# plan",
        }),
      ).toContain("guardrail");
      expect(await blockedReason(emit, ctx, "read", { path: path.join(b.repo, ".env") })).toContain(
        "secret files are off-limits",
      );
    });
  });

  test("two wrapped folders with different companions: the runtime's companion applies", async () => {
    const { a, b, home, registry } = await twoWrappedRepositories();
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env,
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);
      const ctx = uiContext(b.repo);
      const event = promptEvent(b.repo);

      await emit("before_agent_start", event, ctx);

      expect(event.systemPromptOptions.contextFiles[0]?.content).toBe("# beta rules for beta\n");
      expect(event.systemPromptOptions.sections.mate_companion).toContain(b.repo);
      expect(event.systemPromptOptions.sections.mate_companion).not.toContain(a.repo);
    });
  });

  test("resolves once per runtime, whichever event comes first", async () => {
    const { b, home, registry } = await twoWrappedRepositories();

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env: { PATH: "/usr/bin" },
        cwd: b.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);
      const ctx = uiContext(b.repo);

      await emit("session_start", { reason: "startup" }, ctx);
      await emit("resources_discover", { cwd: b.repo, reason: "startup" }, ctx);
      await emit("before_agent_start", promptEvent(b.repo), ctx);
      await blockedReason(emit, ctx, "read", { path: path.join(b.repo, "a.ts") });

      expect(registry).toHaveBeenCalledTimes(1);
    });
  });

  test("resources_discover carries the folder too, when it comes first", async () => {
    const { b, home, registry } = await twoWrappedRepositories();
    await fs.mkdir(path.join(b.companion, ".agents", "skills"), { recursive: true });

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env: { PATH: "/usr/bin" },
        cwd: "/nowhere",
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);

      const results = await emit(
        "resources_discover",
        { cwd: b.repo, reason: "startup" },
        uiContext(b.repo),
      );

      expect(results).toEqual([{ skillPaths: [path.join(b.companion, ".agents", "skills")] }]);
      expect(registry).toHaveBeenCalledWith(b.repo);
    });
  });

  test("a tool call before the session is resolved is blocked", async () => {
    const { b, home, registry } = await twoWrappedRepositories();

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env: { PATH: "/usr/bin" },
        cwd: b.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);

      const reason = await blockedReason(
        emit,
        uiContext(b.repo),
        "read",
        { path: path.join(b.repo, "a.ts") },
        { started: false },
      );

      expect(reason).toContain("mate");
      expect(reason).toContain("resolve");
      expect(registry).not.toHaveBeenCalled();
    });
  });

  test("a failed resolution blocks every tool call with the reason", async () => {
    const { b, home } = await twoWrappedRepositories();
    const unreadable = mock(async (): Promise<SessionContextResult> => {
      throw new Error("global config is unreadable");
    });

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env: { PATH: "/usr/bin" },
        cwd: b.repo,
        argv: ["pi"],
        querySessionContext: unreadable,
      })(pi);
      const ctx = uiContext(b.repo);
      await emit("session_start", { reason: "startup" }, ctx);

      expect(await blockedReason(emit, ctx, "my_tool", {})).toBe(
        "mate could not start: global config is unreadable; run `mate doctor`",
      );
      expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    });
  });

  test("an inert answer stays inert, with one notice and no block", async () => {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);

    await withEnv("HOME", home, async () => {
      const { pi, emit } = fakePi();
      await createMatePiExtension({
        env: { PATH: "/usr/bin" },
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(pi);
      const ctx = uiContext(unwrapped);

      await emit("session_start", { reason: "resume" }, ctx);
      await emit("resources_discover", { cwd: unwrapped, reason: "startup" }, ctx);

      expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
      expect(ctx.ui.notify.mock.calls[0]?.[0]).toContain(unwrapped);
      expect(
        await blockedReason(emit, ctx, "read", { path: path.join(unwrapped, ".env") }),
      ).toBeUndefined();
    });
  });
});

describe("a mate pi session resumed into another folder", () => {
  async function launchedInAlpha() {
    const two = await twoWrappedRepositories();
    const s = {
      root: two.root,
      repo: two.a.repo,
      companion: two.a.companion,
      wrapperBin: path.join(two.a.companion, "wrappers", "bin"),
    };
    const env = launchEnvironment(s);
    const first = fakePi();
    await createMatePiExtension({ env, cwd: s.repo, argv: ["pi"] })(first.pi);
    await first.emit("session_start", { reason: "startup" }, uiContext(s.repo));
    await first.emit("session_shutdown", { reason: "resume" }, uiContext(s.repo));
    return { ...two, env, launch: s };
  }

  test("inside the launch's repository the launch keeps serving it", async () => {
    const { env, launch, registry, home } = await launchedInAlpha();
    await fs.mkdir(path.join(launch.repo, "packages", "app"), { recursive: true });

    await withEnv("HOME", home, async () => {
      const second = fakePi();
      await createMatePiExtension({
        env,
        cwd: launch.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(second.pi);
      const ctx = uiContext(path.join(launch.repo, "packages", "app"));
      await second.emit("session_start", { reason: "resume" }, ctx);
      const event = promptEvent(ctx.cwd);

      await second.emit("before_agent_start", event, ctx);

      expect(registry).not.toHaveBeenCalled();
      expect(event.systemPromptOptions.contextFiles[0]?.path).toBe(
        path.join(launch.companion, "AGENTS.md"),
      );
    });
  });

  test("outside the launch's repository the registry decides for that folder", async () => {
    const { env, launch, b, registry, home } = await launchedInAlpha();

    await withEnv("HOME", home, async () => {
      const second = fakePi();
      await createMatePiExtension({
        env,
        cwd: launch.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(second.pi);
      const ctx = uiContext(b.repo);
      await second.emit("session_start", { reason: "resume" }, ctx);
      const event = promptEvent(b.repo);

      await second.emit("before_agent_start", event, ctx);

      expect(registry).toHaveBeenCalledWith(b.repo);
      expect(event.systemPromptOptions.contextFiles[0]?.path).toBe(
        path.join(b.companion, "AGENTS.md"),
      );
      expect(
        await blockedReason(second.emit, ctx, "write", {
          path: path.join(b.repo, "docs", "plan.md"),
          content: "# plan",
        }),
      ).toContain("guardrail");
    });
  });

  test("a folder the registry does not know shows its notice and nothing else", async () => {
    const { env, launch, root, registry, home } = await launchedInAlpha();
    const elsewhere = path.join(root, "elsewhere");
    await fs.mkdir(elsewhere);

    await withEnv("HOME", home, async () => {
      const second = fakePi();
      await createMatePiExtension({
        env,
        cwd: launch.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(second.pi);
      const ctx = uiContext(elsewhere);

      await second.emit("session_start", { reason: "resume" }, ctx);

      expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
      expect(
        await blockedReason(second.emit, ctx, "read", { path: path.join(elsewhere, ".env") }),
      ).toBeUndefined();
    });
  });

  test("a companion-scoped launch is kept inside the companion and left outside it", async () => {
    const two = await twoWrappedRepositories();
    const s = {
      root: two.root,
      repo: two.a.repo,
      companion: two.a.companion,
      wrapperBin: path.join(two.a.companion, "wrappers", "bin"),
    };
    const env = launchEnvironment(s, { companionScoped: true });
    const first = fakePi();
    await createMatePiExtension({ env, cwd: s.companion, argv: ["pi"] })(first.pi);
    await first.emit("session_start", { reason: "startup" }, uiContext(s.companion));
    await first.emit("session_shutdown", { reason: "resume" }, uiContext(s.companion));

    await withEnv("HOME", two.home, async () => {
      const inside = fakePi();
      await createMatePiExtension({
        env,
        cwd: s.companion,
        argv: ["pi"],
        querySessionContext: two.registry,
      })(inside.pi);
      await inside.emit("session_start", { reason: "resume" }, uiContext(s.companion));
      expect(two.registry).not.toHaveBeenCalled();
      await inside.emit("session_shutdown", { reason: "resume" }, uiContext(s.companion));

      const outside = fakePi();
      await createMatePiExtension({
        env,
        cwd: s.companion,
        argv: ["pi"],
        querySessionContext: two.registry,
      })(outside.pi);
      await outside.emit("session_start", { reason: "resume" }, uiContext(two.b.repo));
      expect(two.registry).toHaveBeenCalledWith(two.b.repo);
    });
  });
});

describe("the session variables follow the session", () => {
  const sessionVariables = (env: Record<string, string | undefined>) =>
    Object.keys(env)
      .filter((name) => name.startsWith("MATE_"))
      .sort();
  const pathEntries = (env: Record<string, string | undefined>) =>
    (env.PATH ?? "").split(path.delimiter);

  /** Runs one runtime to its first event, then ends it as pi does before a replacement. */
  async function runtime(
    env: Record<string, string | undefined>,
    cwd: string,
    querySessionContext: (dir: string) => Promise<SessionContextResult>,
    options: { shutdown?: boolean } = {},
  ) {
    const fake = fakePi();
    await createMatePiExtension({ env, cwd, argv: ["pi"], querySessionContext })(fake.pi);
    const ctx = uiContext(cwd);
    await fake.emit("session_start", { reason: "startup" }, ctx);
    if (options.shutdown !== false) await fake.emit("session_shutdown", { reason: "new" }, ctx);
    return { fake, ctx };
  }

  test("a wrapped folder, then an unwrapped one: nothing of the first companion is left", async () => {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      await runtime(env, a.repo, registry);
      const runtimeWrapper = path.join(home, ".mate", "runtime", "wrappers", "bin");
      expect(env.MATE_ARTIFACT_PATH).toBe(a.companion);
      expect(pathEntries(env)).toContain(runtimeWrapper);

      await runtime(env, unwrapped, registry);

      expect(sessionVariables(env)).toEqual(["MATE_GUIDANCE_JSON"]);
      expect(env.MATE_GUIDANCE_JSON).toBe("");
      expect(pathEntries(env)).not.toContain(runtimeWrapper);
    });
  });

  test("a mate pi launch, then a folder outside it: the launch's variables are gone, the payload stays masked", async () => {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const launch = {
      root,
      repo: a.repo,
      companion: a.companion,
      wrapperBin: path.join(a.companion, "wrappers", "bin"),
    };
    const env = launchEnvironment(launch);

    await withEnv("HOME", home, async () => {
      await runtime(env, a.repo, registry);
      expect(pathEntries(env)).toContain(launch.wrapperBin);

      await runtime(env, unwrapped, registry);

      expect(sessionVariables(env)).toEqual(["MATE_GUIDANCE_JSON"]);
      expect(env.MATE_GUIDANCE_JSON).toBe("");
      expect(pathEntries(env)).not.toContain(launch.wrapperBin);
    });
  });

  test("a companion, then another: only the second one's values remain", async () => {
    const { a, b, home, registry } = await twoWrappedRepositories();
    const launch = {
      root: a.repo,
      repo: a.repo,
      companion: a.companion,
      wrapperBin: path.join(a.companion, "wrappers", "bin"),
    };
    /** The real process environment: pi's shells inherit PATH from it, so it is the one that must be clean. */
    const saved = { ...process.env };
    try {
      Object.assign(process.env, launchEnvironment(launch));
      await withEnv("HOME", home, async () => {
        await runtime(process.env, a.repo, registry);
        expect(pathEntries(process.env)).toContain(launch.wrapperBin);

        await runtime(process.env, b.repo, registry, { shutdown: false });

        const runtimeWrapper = path.join(home, ".mate", "runtime", "wrappers", "bin");
        expect(process.env).toMatchObject({
          MATE_ARTIFACT_PATH: b.companion,
          MATE_REPO_PATH: b.repo,
          MATE_REPO_ID: "beta",
          MATE_WRAPPER_BIN_PATH: runtimeWrapper,
          MATE_GUIDANCE_JSON: "",
        });
        expect(pathEntries(process.env)[0]).toBe(runtimeWrapper);
        expect(pathEntries(process.env)).not.toContain(launch.wrapperBin);
        expect(JSON.stringify(process.env)).not.toContain(a.companion);
      });
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  test("a managed runtime, then a failed one: the variables are removed", async () => {
    const { a, home, registry } = await twoWrappedRepositories();
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
    const unreadable = async (): Promise<SessionContextResult> => {
      throw new Error("global config is unreadable");
    };

    await withEnv("HOME", home, async () => {
      await runtime(env, a.repo, registry);
      const failed = await runtime(env, a.repo, unreadable, { shutdown: false });

      expect(await blockedReason(failed.fake.emit, failed.ctx, "my_tool", {})).toContain(
        "global config is unreadable",
      );
      expect(sessionVariables(env)).toEqual(["MATE_GUIDANCE_JSON"]);
    });
  });

  test("the same folder in the next runtime changes nothing", async () => {
    const { a, home, registry } = await twoWrappedRepositories();
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      await runtime(env, a.repo, registry);
      const before = { ...env };

      await runtime(env, a.repo, registry);

      expect(env).toEqual(before);
    });
  });

  test("a launch resumed inside its own repository changes nothing", async () => {
    const { a, home, registry } = await twoWrappedRepositories();
    const launch = {
      root: a.repo,
      repo: a.repo,
      companion: a.companion,
      wrapperBin: path.join(a.companion, "wrappers", "bin"),
    };
    const env = launchEnvironment(launch);
    await fs.mkdir(path.join(a.repo, "packages"), { recursive: true });

    await withEnv("HOME", home, async () => {
      await runtime(env, a.repo, registry);
      const before = { ...env };

      await runtime(env, path.join(a.repo, "packages"), registry);

      expect(env).toEqual(before);
    });
  });
});

describe("the session variables of a launch, across folders and sessions", () => {
  const pathEntries = (environment: Record<string, string | undefined>) =>
    (environment.PATH ?? "").split(path.delimiter);

  async function launchedScenario() {
    const two = await twoWrappedRepositories();
    const unwrapped = path.join(two.root, "unwrapped");
    await fs.mkdir(unwrapped);
    const launch = {
      root: two.root,
      repo: two.a.repo,
      companion: two.a.companion,
      wrapperBin: path.join(two.a.companion, "wrappers", "bin"),
    };
    return { ...two, unwrapped, launch };
  }

  /** One session's runtime up to its first event; `shutdown` ends it as pi does. */
  async function session(
    environment: Record<string, string | undefined>,
    cwd: string,
    registry: (dir: string) => Promise<SessionContextResult>,
  ) {
    const fake = fakePi();
    await createMatePiExtension({
      env: environment,
      cwd,
      argv: ["pi"],
      querySessionContext: registry,
    })(fake.pi);
    const ctx = uiContext(cwd);
    await fake.emit("session_start", { reason: "startup" }, ctx);
    return { fake, ctx, shutdown: () => fake.emit("session_shutdown", { reason: "new" }, ctx) };
  }

  test("a launch's other variables return when the session comes back to the launch folder", async () => {
    const { a, home, registry, unwrapped, launch } = await launchedScenario();
    const extras = {
      MATE_OPENSPEC_ENABLED: "1",
      MATE_REACT_DOCTOR_ENABLED: "1",
      MATE_REACT_DOCTOR_BIN_PATH: "/tmp/acme-react-doctor",
      GRAPHIFY_OUT: "/tmp/acme-graphify-out",
    };
    const environment: Record<string, string | undefined> = {
      ...launchEnvironment(launch),
      ...extras,
    };

    await withEnv("HOME", home, async () => {
      await (await session(environment, a.repo, registry)).shutdown();
      await (await session(environment, unwrapped, registry)).shutdown();
      for (const name of Object.keys(extras)) expect(environment[name]).toBeUndefined();

      await session(environment, a.repo, registry);

      expect(environment).toMatchObject(extras);
    });
  });

  test("a first session that pi started in a folder outside the launch is judged by the registry", async () => {
    const { b, home, registry, launch } = await launchedScenario();
    const environment = launchEnvironment(launch);

    await withEnv("HOME", home, async () => {
      await session(environment, b.repo, registry);

      expect(registry).toHaveBeenCalledWith(b.repo);
      expect(environment.MATE_ARTIFACT_PATH).toBe(b.companion);
      expect(environment.MATE_REPO_ID).toBe("beta");
    });
  });

  test("a sub-agent session in another folder leaves the parent session's variables and guard alone", async () => {
    const { a, home, registry, unwrapped, launch } = await launchedScenario();
    const environment = launchEnvironment(launch);

    await withEnv("HOME", home, async () => {
      const parent = await session(environment, a.repo, registry);

      const child = await session(environment, unwrapped, registry);
      await child.shutdown();

      expect(environment.MATE_ARTIFACT_PATH).toBe(a.companion);
      expect(environment.MATE_REPO_PATH).toBe(a.repo);
      expect(pathEntries(environment)).toContain(launch.wrapperBin);
      /** The parent's guard reads a copy of the launch, not the environment the child may touch. */
      const stored = (globalThis as Record<symbol, Record<string, string> | undefined>)[LAUNCH];
      expect(stored).not.toBe(environment);
      expect(stored?.MATE_ARTIFACT_PATH).toBe(a.companion);

      await parent.shutdown();
    });
  });

  test("a sub-agent in another wrapped repository leaves the process environment to the owner", async () => {
    const { a, b, home, registry, launch } = await launchedScenario();
    const environment = launchEnvironment(launch);

    await withEnv("HOME", home, async () => {
      const owner = await session(environment, a.repo, registry);
      const before = { ...environment };

      const child = await session(environment, b.repo, registry);
      await child.shutdown();

      expect(registry).toHaveBeenCalledWith(b.repo);
      expect(environment).toEqual(before);
      expect(pathEntries(environment)).not.toContain(path.join(b.companion, "wrappers", "bin"));
      await owner.shutdown();
    });
  });

  test("ownership passes on when the owner's session ends", async () => {
    const { a, home, registry, unwrapped, launch } = await launchedScenario();
    const environment = launchEnvironment(launch);

    await withEnv("HOME", home, async () => {
      await (await session(environment, a.repo, registry)).shutdown();
      const next = await session(environment, unwrapped, registry);
      expect(environment.MATE_ARTIFACT_PATH).toBeUndefined();
      expect(pathEntries(environment)).not.toContain(launch.wrapperBin);
      await next.shutdown();

      await session(environment, a.repo, registry);
      expect(environment.MATE_ARTIFACT_PATH).toBe(a.companion);
      expect(pathEntries(environment)).toContain(launch.wrapperBin);
    });
  });

  test("a session that ends while its registry query is pending applies nothing", async () => {
    const { b, home } = await launchedScenario();
    const environment: Record<string, string | undefined> = { PATH: "/usr/bin" };
    let release: (result: SessionContextResult) => void = () => {};
    const slow = mock(() => new Promise<SessionContextResult>((resolve) => (release = resolve)));

    await withEnv("HOME", home, async () => {
      const fake = fakePi();
      await createMatePiExtension({
        env: environment,
        cwd: b.repo,
        argv: ["pi"],
        querySessionContext: slow,
      })(fake.pi);
      const ctx = uiContext(b.repo);
      const starting = fake.emit("session_start", { reason: "startup" }, ctx);
      await fake.emit("session_shutdown", { reason: "new" }, ctx);
      release({
        ok: true,
        checkoutRoot: b.repo,
        context: {
          companionPath: b.companion,
          repositoryPath: b.repo,
          repositoryId: "beta",
          policyJson: "{}",
        },
      });
      await starting;

      expect(environment).toEqual({ PATH: "/usr/bin" });
    });
  });
});

describe("the session variables survive a re-imported module", () => {
  /** pi re-imports an extension's modules (no module cache) on /reload and when the folder changes. */
  const loadFresh = (tag: string) => () => import(`../src/pi/extension-core?instance=${tag}`);

  test("a second module instance withdraws what the first one applied", async () => {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };

    await withEnv("HOME", home, async () => {
      const first = fakePi();
      await createMatePiExtension({
        env,
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
        loadCore: loadFresh("one"),
      })(first.pi);
      await first.emit("session_start", { reason: "startup" }, uiContext(a.repo));
      expect(env.MATE_ARTIFACT_PATH).toBe(a.companion);
      await first.emit("session_shutdown", { reason: "resume" }, uiContext(a.repo));

      const second = fakePi();
      await createMatePiExtension({
        env,
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
        loadCore: loadFresh("two"),
      })(second.pi);
      await second.emit("session_start", { reason: "resume" }, uiContext(unwrapped));

      expect(
        Object.keys(env)
          .filter((name) => name.startsWith("MATE_"))
          .sort(),
      ).toEqual(["MATE_GUIDANCE_JSON"]);
      expect((env.PATH ?? "").split(path.delimiter)).not.toContain(
        path.join(home, ".mate", "runtime", "wrappers", "bin"),
      );
    });
  });
});

describe("variables outside the MATE_ prefix", () => {
  async function launchInAlpha(extra: Record<string, string>) {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const launch = {
      root,
      repo: a.repo,
      companion: a.companion,
      wrapperBin: path.join(a.companion, "wrappers", "bin"),
    };
    const env: Record<string, string | undefined> = { ...launchEnvironment(launch), ...extra };
    return { env, unwrapped, home, registry, a };
  }

  async function resumeOutside(
    env: Record<string, string | undefined>,
    a: { repo: string },
    unwrapped: string,
    registry: (dir: string) => Promise<SessionContextResult>,
    home: string,
    beforeResume: () => void = () => {},
  ) {
    await withEnv("HOME", home, async () => {
      const first = fakePi();
      await createMatePiExtension({
        env,
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(first.pi);
      await first.emit("session_start", { reason: "startup" }, uiContext(a.repo));
      await first.emit("session_shutdown", { reason: "resume" }, uiContext(a.repo));
      beforeResume();
      const second = fakePi();
      await createMatePiExtension({
        env,
        cwd: a.repo,
        argv: ["pi"],
        querySessionContext: registry,
      })(second.pi);
      await second.emit("session_start", { reason: "resume" }, uiContext(unwrapped));
    });
  }

  test("MATE_OPENSPEC_ENABLED and GRAPHIFY_OUT of the launch are withdrawn with the rest", async () => {
    const { env, unwrapped, home, registry, a } = await launchInAlpha({
      MATE_OPENSPEC_ENABLED: "1",
      GRAPHIFY_OUT: "/launch/companion/.graphify/alpha/graphify-out",
      UNRELATED: "keep",
    });

    await resumeOutside(env, a, unwrapped, registry, home);

    expect(env.MATE_OPENSPEC_ENABLED).toBeUndefined();
    expect(env.GRAPHIFY_OUT).toBeUndefined();
    expect(env.UNRELATED).toBe("keep");
    expect(env.MATE_GUIDANCE_JSON).toBe("");
  });

  test("a GRAPHIFY_OUT the user set themselves survives", async () => {
    const { env, unwrapped, home, registry, a } = await launchInAlpha({
      GRAPHIFY_OUT: "/launch/companion/.graphify/alpha/graphify-out",
    });

    await resumeOutside(env, a, unwrapped, registry, home, () => {
      env.GRAPHIFY_OUT = "/my/own/graph";
    });

    expect(env.GRAPHIFY_OUT).toBe("/my/own/graph");
  });

  test("a GRAPHIFY_OUT that was there before a plain session is never touched", async () => {
    const { root, a, home, registry } = await twoWrappedRepositories();
    const unwrapped = path.join(root, "unwrapped");
    await fs.mkdir(unwrapped);
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      GRAPHIFY_OUT: "/my/own/graph",
    };

    await resumeOutside(env, a, unwrapped, registry, home);

    expect(env.GRAPHIFY_OUT).toBe("/my/own/graph");
  });
});

const STATUS_CHANNEL = "mate.pi-extension.status";

function statusContext(cwd: string, mode: string) {
  return {
    cwd,
    hasUI: mode === "tui",
    mode,
    ui: {
      notify: mock((_message: string, _level?: string) => {}),
      setStatus: mock((_key: string, _text: string | undefined) => {}),
    },
  };
}

describe("the footer status", () => {
  test("shows the companion folder as on in an interactive session", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const ctx = statusContext(s.repo, "tui");

    await emit("session_start", { reason: "startup" }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "mate",
      `mate: ${path.basename(s.companion)} · on`,
    );
  });

  test("clears the status when the session shuts down", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
    const ctx = statusContext(s.repo, "tui");
    await emit("session_start", { reason: "startup" }, ctx);

    await emit("session_shutdown", { reason: "quit" }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("mate", undefined);
  });

  for (const mode of ["print", "rpc", "json"]) {
    test(`sets no status in ${mode} mode`, async () => {
      const s = await scenario();
      const { pi, emit } = fakePi();
      await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(pi);
      const ctx = statusContext(s.repo, mode);

      await emit("session_start", { reason: "startup" }, ctx);
      await emit("session_shutdown", { reason: "quit" }, ctx);

      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    });
  }

  test("shows off when activation failed closed, with the companion folder when known", async () => {
    const s = await scenario();
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      loadCore: (async () => {
        throw new Error("broken install");
      }) as never,
    })(pi);
    const ctx = statusContext(s.repo, "tui");

    await emit("session_start", { reason: "startup" }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      "mate",
      `mate: ${path.basename(s.companion)} · off (could not start)`,
    );
  });

  test("shows off without a label when the failure has no companion in sight", async () => {
    const s = await scenario();
    const env = launchEnvironment(s);
    delete env.MATE_ARTIFACT_PATH;
    const { pi, emit } = fakePi();
    await createMatePiExtension({
      env,
      cwd: s.repo,
      argv: ["pi"],
      loadCore: (async () => {
        throw new Error("broken install");
      }) as never,
    })(pi);
    const ctx = statusContext(s.repo, "tui");

    await emit("session_start", { reason: "startup" }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenCalledWith("mate", "mate: off (could not start)");
  });

  test("answers a probe on the status channel with on, then off once activation failed", async () => {
    const s = await scenario();
    const ok = fakePi();
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(ok.pi);
    const probe: { mate?: string } = {};
    (ok.pi as { events: { emit(c: string, d: unknown): void } }).events.emit(STATUS_CHANNEL, probe);
    expect(probe.mate).toBe("on");

    const bad = fakePi();
    await createMatePiExtension({
      env: launchEnvironment(s),
      cwd: s.repo,
      argv: ["pi"],
      loadCore: (async () => {
        throw new Error("broken install");
      }) as never,
    })(bad.pi);
    const failedProbe: { mate?: string } = {};
    (bad.pi as { events: { emit(c: string, d: unknown): void } }).events.emit(
      STATUS_CHANNEL,
      failedProbe,
    );
    expect(failedProbe.mate).toBe("off");
  });

  test("a probe leaves the claim alone: a second load still backs off", async () => {
    const s = await scenario();
    const first = fakePi();
    const second = fakePi(first.bus);
    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(first.pi);
    (first.pi as { events: { emit(c: string, d: unknown): void } }).events.emit(STATUS_CHANNEL, {});

    await createMatePiExtension({ env: launchEnvironment(s), cwd: s.repo, argv: ["pi"] })(
      second.pi,
    );

    expect(second.handlers.size).toBe(0);
  });
});
