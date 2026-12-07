import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { recordCompanionSyncUnfinished } from "../runtime/companion-git-state";
import { MATE_ENV } from "../runtime/env-names";
import { writeProjectionPair } from "../runtime/projection";
import { repoLocalRegistryPath } from "../runtime/repo-local";
import type { MateSlotClaim, MateTuiApi } from "./tui";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function wrappedRepo(): Promise<{ repo: string; companion: string }> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "mate-tui-wrapped-"));
  tempRoots.push(repo);
  const companion = path.join(repo, "companion");
  await fs.mkdir(companion, { recursive: true });
  const registryPath = repoLocalRegistryPath(repo);
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  await fs.writeFile(registryPath, "companions: []\n", "utf8");
  writeProjectionPair(repo, {
    stamp: "deadbeef",
    projection: {
      version: "0.0.0",
      companionPath: companion,
      repositoryPath: repo,
      repositoryId: "acme",
      wrapperBinPath: path.join(companion, "wrappers", "bin"),
      reactDoctorBinPath: path.join(companion, "react-doctor"),
      graphifyOut: path.join(companion, ".graphify", "acme", "graphify-out"),
    },
  });
  return { repo, companion };
}

async function inUnmanagedSession<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const previousCwd = process.cwd();
  const previousEnv = new Map<string, string | undefined>();
  for (const name of Object.values(MATE_ENV)) {
    previousEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  process.chdir(cwd);
  try {
    return await fn();
  } finally {
    process.chdir(previousCwd);
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function fakeApi(): {
  api: MateTuiApi;
  claims: MateSlotClaim[];
  toasts: string[];
  store: Record<string, object>;
} {
  const claims: MateSlotClaim[] = [];
  const toasts: string[] = [];
  const store: Record<string, object> = {};
  const api: MateTuiApi = {
    theme: { text: { muted: "#808080" } },
    ui: {
      slot(claim) {
        claims.push(claim);
        return () => {};
      },
      toast: { show: ({ message }) => toasts.push(message) },
    },
    storage: {
      memory<Value extends object>(key: string, options: { readonly initial: Value }) {
        store[key] ??= structuredClone(options.initial);
        const value = store[key] as Value;
        return [value, (mutation: (draft: Value) => void) => mutation(value)] as const;
      },
    },
  };
  return { api, claims, toasts, store };
}

async function renderPlacements(lines: string[]): Promise<{ footer: string; sidebar: string }> {
  const { repo } = await wrappedRepo();
  const { default: tuiPlugin } = await import("./tui");
  const { testRender } = await import("@opentui/solid");
  const { api, claims, store } = fakeApi();
  const cleanup = await inUnmanagedSession(repo, async () => tuiPlugin.setup(api));
  (store["mate-session-notes"] as { lines: string[] }).lines = lines;
  const frames: Record<string, string> = {};
  for (const claim of claims) {
    // oxlint-disable-next-line no-await-in-loop -- one renderer at a time
    const rendered = await testRender(() => claim.render() as never, { width: 100, height: 12 });
    // oxlint-disable-next-line no-await-in-loop
    await rendered.renderOnce();
    frames[claim.prepend ?? claim.append ?? ""] = rendered.captureCharFrame();
    rendered.renderer.destroy();
  }
  cleanup?.();
  return { footer: frames["home.footer"] ?? "", sidebar: frames["sidebar.content"] ?? "" };
}

describe("Mate OpenCode TUI plugin", () => {
  test("default export is a V2 TUI plugin module", async () => {
    const { default: tuiPlugin } = await import("./tui");

    expect(typeof tuiPlugin.id).toBe("string");
    expect(tuiPlugin.id.length).toBeGreaterThan(0);
    expect(typeof tuiPlugin.setup).toBe("function");
    expect(tuiPlugin).not.toHaveProperty("tui");
  });

  test("claims home footer and sidebar placements from a projection when the environment is empty", async () => {
    const { repo } = await wrappedRepo();
    const { default: tuiPlugin } = await import("./tui");
    const { api, claims } = fakeApi();

    await inUnmanagedSession(repo, async () => tuiPlugin.setup(api));

    expect(claims.map(({ render: _render, ...placement }) => placement)).toEqual([
      { prepend: "home.footer" },
      { append: "sidebar.content" },
    ]);
    for (const claim of claims) expect(typeof claim.render).toBe("function");
  });

  test("polls the session lines and raises a new one as a toast", async () => {
    const { repo, companion } = await wrappedRepo();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-tui-home-"));
    tempRoots.push(home);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const { default: tuiPlugin } = await import("./tui");
    const { api, toasts, store } = fakeApi();
    const ticks: Array<() => void> = [];
    const setInterval = spyOn(globalThis, "setInterval").mockImplementation(((tick: () => void) => {
      ticks.push(tick);
      return { unref() {} };
    }) as never);
    const clearInterval = spyOn(globalThis, "clearInterval").mockImplementation(() => {});

    try {
      await inUnmanagedSession(repo, async () => {
        const cleanup = await tuiPlugin.setup(api);
        const before = [...(store["mate-session-notes"] as { lines: string[] }).lines];
        const atStartup = toasts.length;
        recordCompanionSyncUnfinished(companion, "acme unreachable");
        ticks[0]?.();
        const after = (store["mate-session-notes"] as { lines: string[] }).lines;

        expect(after.length).toBe(before.length + 1);
        expect(after.join("\n")).toContain("acme unreachable");
        expect(toasts).toHaveLength(atStartup + 1);
        expect(toasts.at(-1)).toContain("mate opencode");

        ticks[0]?.();
        expect(toasts).toHaveLength(atStartup + 1);
        cleanup?.();
        expect(clearInterval).toHaveBeenCalled();
      });
    } finally {
      setInterval.mockRestore();
      clearInterval.mockRestore();
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test("raises the notes present at startup as one toast", async () => {
    const { repo, companion } = await wrappedRepo();
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-tui-home-"));
    tempRoots.push(home);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const { default: tuiPlugin } = await import("./tui");
    const { api, toasts } = fakeApi();

    try {
      await inUnmanagedSession(repo, async () => {
        recordCompanionSyncUnfinished(companion, "acme unreachable");
        const cleanup = await tuiPlugin.setup(api);
        cleanup?.();
      });

      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toContain("acme unreachable");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test("the home footer summarizes the notes and the sidebar shows them in full", async () => {
    const notes = ["acme note one", "acme note two", "acme note three"];
    const { footer, sidebar } = await renderPlacements(notes);

    expect(footer).toContain("mate v");
    expect(footer).toContain("mate: 3 notes — see the sidebar");
    for (const note of notes) {
      expect(footer).not.toContain(note);
      expect(sidebar).toContain(note);
    }
  });

  test("the home footer shows no summary line without notes", async () => {
    const { footer } = await renderPlacements([]);

    expect(footer).toContain("mate v");
    expect(footer).not.toContain("see the sidebar");
  });

  test("renders the mate version line in the brand accent, Mate green", async () => {
    const { MATE_VERSION_COLOR } = await import("./tui");
    const { BRAND_COLORS } = await import("../brand");

    expect(MATE_VERSION_COLOR).toBe(BRAND_COLORS.mateGreen.hex);
  });

  test("claims nothing when neither the environment nor a projection resolves", async () => {
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), "mate-tui-unwrapped-"));
    tempRoots.push(bare);
    const { default: tuiPlugin } = await import("./tui");
    const { api, claims } = fakeApi();

    await inUnmanagedSession(bare, async () => tuiPlugin.setup(api));

    expect(claims).toHaveLength(0);
  });

  test("is exported through the core ./opencode/tui subpath, not the ./opencode barrel", async () => {
    const packageJson = JSON.parse(
      await fs.readFile(path.resolve(import.meta.dirname, "..", "..", "package.json"), "utf8"),
    ) as { exports?: Record<string, string> };

    expect(packageJson.exports?.["./opencode/tui"]).toBe("./src/opencode/tui.tsx");
    expect(packageJson.exports?.["./opencode"]).toBe("./src/opencode/index.ts");

    const index = await fs.readFile(path.resolve(import.meta.dirname, "index.ts"), "utf8");
    expect(index).not.toMatch(/from\s+["']\.\/tui["']/);
  });
});
