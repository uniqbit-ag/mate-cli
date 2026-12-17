import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { git } from "../../../packages/mate-core/test/git-checkouts";
import { makeForgeRepository } from "../test/mcp-fixtures";
import type { McpForgeConfig } from "./config";
import { syncForgeClone, type ForgeCloneResult } from "./forge-clone";
import {
  openForgeSource,
  startForgeRefresh,
  type ForgeReading,
  type ForgeSource,
  type ForgeSyncFn,
} from "./forge-source";
import { GraphRegistry } from "./graph/registry";
import { ToolRefusal } from "./guards";
import { fullView } from "./scope";
import type { McpSources } from "./sources";
import { companionOf, forgeStatus, repositoryOf, type ToolContext } from "./tool-context";

const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const LABEL = "working[0] (acme/app)";
const OFFLINE = "fetching https://acme.example/acme/app.git failed: Could not resolve host";
const REJECTED = "fetching https://acme.example/acme/app.git failed (the forge rejected the token)";
const NOT_FOUND = "fetching https://acme.example/acme/app.git failed: Repository not found";
const TOKEN = "acme-fake-token-0004";

let root: string;
let clone: string;
let forgeRoot: string;
let cacheRoot: string;

beforeEach(async () => {
  root = await fs.realpath(await createTempDir("acme-mcp-forge-source-"));
  clone = path.join(root, "app.git");
  forgeRoot = path.join(root, "forge");
  cacheRoot = path.join(root, "cache");
  await Promise.all([fs.mkdir(clone), fs.mkdir(forgeRoot)]);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

type Step = ForgeCloneResult | (() => Promise<ForgeCloneResult>);

/** A sync answering `steps` in order, the first at the start; records each lock timeout. */
function scripted(steps: Step[], timeouts: Array<number | undefined> = []): ForgeSyncFn {
  return async (lockTimeoutMs) => {
    timeouts.push(lockTimeoutMs);
    const step = steps.shift()!;
    return typeof step === "function" ? step() : step;
  };
}

/** Collects replaced snapshots' releases, to run them when a test says the delay is over. */
function deferred() {
  const pending: Array<() => Promise<void>> = [];
  return {
    defer: (release: () => Promise<void>) => void pending.push(release),
    elapse: async () => {
      for (const release of pending.splice(0)) await release();
    },
  };
}

async function open(sync: ForgeSyncFn, defer?: (release: () => Promise<void>) => void) {
  const opened = await openForgeSource({
    label: LABEL,
    refreshMinutes: 15,
    sync,
    ...(defer ? { defer } : {}),
  });
  if (!opened.ok) throw new Error(opened.error);
  return opened.source;
}

const served = (commit: string, stale?: string): ForgeCloneResult => ({
  ok: true,
  root: clone,
  commit,
  ...(stale ? { stale } : {}),
});

const reading = (overrides: Partial<ForgeReading> = {}): ForgeReading => ({
  root: clone,
  commit: FIRST,
  ...overrides,
});

function fileForge(): McpForgeConfig {
  return {
    id: "acme-gitlab",
    kind: "gitlab",
    url: `file://${forgeRoot}`,
    tokenEnv: "ACME_TOKEN",
    refreshMinutes: 15,
  };
}

/** Syncs the companion `acme/acme-companion` of the file forge, as a served companion does. */
const companionSync: ForgeSyncFn = (lockTimeoutMs) =>
  syncForgeClone(
    { forge: fileForge(), token: TOKEN, repository: "acme/acme-companion" },
    {
      cacheRoot,
      redact: (text) => text,
      ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
    },
  );

const makeCompanionForge = () =>
  makeForgeRepository(forgeRoot, "acme/acme-companion", { "README.md": "# Acme\n" });

test("a start that fails serves nothing and names the failure", async () => {
  const opened = await openForgeSource({
    label: LABEL,
    refreshMinutes: 15,
    sync: scripted([{ ok: false, error: REJECTED, rejected: true }]),
  });

  expect(opened).toEqual({ ok: false, error: REJECTED });
});

test("a start waits as long as the sync allows, a refresh only briefly", async () => {
  const timeouts: Array<number | undefined> = [];
  const source = await open(scripted([served(FIRST), served(FIRST)], timeouts));

  await source.refresh();

  expect(timeouts).toEqual([undefined, 5000]);
});

test("a newer commit is served from the next call on, and an unchanged one logs nothing", async () => {
  const source = await open(scripted([served(FIRST), served(SECOND), served(SECOND)]));

  expect(await source.refresh()).toBe("working[0] (acme/app): now serving bbbbbbbbbbbb");
  expect(source.current()).toEqual(reading({ commit: SECOND }));
  expect(await source.refresh()).toBeUndefined();
});

test("an unreachable forge keeps the commit, logs once, and clears when it answers again", async () => {
  const source = await open(
    scripted([
      served(FIRST),
      { ok: false, error: OFFLINE, unreachable: true },
      served(FIRST, OFFLINE),
      served(FIRST),
    ]),
  );

  expect(await source.refresh()).toBe(`${LABEL}: still serving aaaaaaaaaaaa: ${OFFLINE}`);
  expect(source.current()).toEqual(reading({ stale: OFFLINE }));
  expect(await source.refresh()).toBeUndefined();
  expect(await source.refresh()).toBe(`${LABEL}: fetching works again`);
  expect(source.current()).toEqual(reading());
});

test("a start on the cached commit reports it stale", async () => {
  const source = await open(scripted([served(FIRST, OFFLINE)]));

  expect(source.current()).toEqual(reading({ stale: OFFLINE }));
});

test("an unreachable forge whose message changes each time still logs once", async () => {
  const later = `${OFFLINE} after 21046 ms`;
  const source = await open(
    scripted([served(FIRST), served(FIRST, `${OFFLINE} after 20000 ms`), served(FIRST, later)]),
  );

  expect(await source.refresh()).toContain("still serving");
  expect(await source.refresh()).toBeUndefined();
  expect(source.current().stale).toBe(later);
});

test("a clone another server holds skips the refresh and changes nothing", async () => {
  const source = await open(
    scripted([served(FIRST), { ok: false, error: "acme busy", busy: true }]),
  );

  expect(await source.refresh()).toBeUndefined();
  expect(source.current()).toEqual(reading());
});

test("a failure on this machine keeps the commit served, never withheld", async () => {
  const source = await open(
    scripted([served(FIRST), { ok: false, error: "acme checkout failed", local: true }]),
  );

  expect(await source.refresh()).toBe(
    "working[0] (acme/app): still serving aaaaaaaaaaaa: acme checkout failed",
  );
  expect(source.current()).toEqual(reading({ stale: "acme checkout failed" }));
});

test("an error thrown on this machine keeps the commit served, never withheld", async () => {
  const source = await open(
    scripted([
      served(FIRST),
      async () => {
        throw new Error("ENOSPC: no space left on device");
      },
    ]),
  );

  expect(await source.refresh()).toBe(
    "working[0] (acme/app): still serving aaaaaaaaaaaa: ENOSPC: no space left on device",
  );
  expect(source.current()).toEqual(reading({ stale: "ENOSPC: no space left on device" }));
});

test("a rejected token withholds the source until a fetch works again", async () => {
  const source = await open(
    scripted([
      served(FIRST),
      { ok: false, error: REJECTED, rejected: true },
      served(FIRST, OFFLINE),
      served(SECOND),
    ]),
  );

  expect(await source.refresh()).toContain("withheld until a fetch works again");
  expect(source.current().withheld).toBe(REJECTED);
  expect(await source.refresh()).toBeUndefined();
  expect(source.current().withheld).toBe(REJECTED);
  expect(await source.refresh()).toBe(
    "working[0] (acme/app): served again; working[0] (acme/app): now serving bbbbbbbbbbbb",
  );
  expect(source.current()).toEqual(reading({ commit: SECOND }));
});

test("a repository the token no longer sees withholds the source", async () => {
  const source = await open(scripted([served(FIRST), { ok: false, error: NOT_FOUND }]));

  expect(await source.refresh()).toContain("withheld");
  expect(source.current().withheld).toBe(NOT_FOUND);
});

test("a withheld source is refused by every tool and named in list_sources", () => {
  const forge: ForgeSource = {
    label: LABEL,
    refreshMinutes: 15,
    current: () => reading({ root: "/cache/acme/app.git", withheld: REJECTED }),
    refresh: async () => undefined,
  };
  const sources: McpSources = {
    companions: [{ id: "acme-companion", root: "/cache/acme/companion", forge }],
    repositories: [
      {
        repository: "acme/app",
        root: "/cache/acme/app.git",
        companionId: "acme-companion",
        resolvedBy: "forge",
        bare: true,
        forge,
      },
    ],
  };
  const context: ToolContext = {
    sources: fullView(sources),
    log: () => {},
    graphs: new GraphRegistry(),
  };
  const stale: ForgeSource = { ...forge, current: () => reading({ stale: OFFLINE }) };

  expect(() => companionOf(context, "acme-companion")).toThrow(ToolRefusal);
  expect(() => repositoryOf(context, "acme/app")).toThrow(
    'repository "acme/app": withheld, the forge refused the latest fetch',
  );
  expect(forgeStatus(forge)).toEqual({ status: "withheld: the forge refused the latest fetch" });
  expect(forgeStatus(stale)).toEqual({
    commit: FIRST,
    status: "stale: the latest sync failed, an earlier commit is served",
  });
  expect(forgeStatus(undefined)).toEqual({});
});

test("only sources with refreshMinutes above 0 are fetched again, and stopping ends it", async () => {
  const timers: Array<{ minutes: number; cleared: boolean }> = [];
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = ((_: () => void, ms: number) => {
    const timer = { minutes: ms / 60_000, cleared: false, unref: () => {} };
    timers.push(timer);
    return timer;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((timer: { cleared: boolean }) => {
    timer.cleared = true;
  }) as unknown as typeof clearInterval;
  const every = (refreshMinutes: number): ForgeSource => ({
    label: LABEL,
    refreshMinutes,
    current: () => reading(),
    refresh: async () => undefined,
  });
  try {
    const stop = startForgeRefresh([every(15), every(0), every(5)], () => {});
    expect(timers.map((timer) => timer.minutes)).toEqual([15, 5]);
    stop();
    expect(timers.every((timer) => timer.cleared)).toBe(true);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("a refresh that throws is logged, never left unhandled", async () => {
  const realSet = globalThis.setInterval;
  let tick!: () => void;
  globalThis.setInterval = ((callback: () => void) => {
    tick = callback;
    return { unref: () => {} };
  }) as unknown as typeof setInterval;
  const lines: string[] = [];
  try {
    startForgeRefresh(
      [
        {
          label: LABEL,
          refreshMinutes: 5,
          current: () => reading(),
          refresh: () => Promise.reject(new Error("EBUSY")),
        },
      ],
      (line) => lines.push(line),
    );
  } finally {
    globalThis.setInterval = realSet;
  }
  tick();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(lines).toEqual([`${LABEL}: refresh failed: EBUSY`]);
});

test("a companion's new snapshot becomes its root, and the one it replaces goes once the delay is over", async () => {
  const forge = await makeCompanionForge();
  const later = deferred();
  const source = await open(companionSync, later.defer);
  const before = source.current().root;
  await forge.push({ "a.txt": "acme\n" });

  expect(await source.refresh()).toContain("now serving");

  const after = source.current().root;
  expect(after).not.toBe(before);
  expect(await fs.exists(before)).toBe(true);
  await later.elapse();
  expect(await fs.exists(before)).toBe(false);
  expect(await fs.readFile(path.join(after, "a.txt"), "utf8")).toBe("acme\n");
});

test("a replaced snapshot a refresh serves again before the delay is over is kept", async () => {
  const forge = await makeCompanionForge();
  const later = deferred();
  const source = await open(companionSync, later.defer);
  const first = source.current();
  await forge.push({ "a.txt": "acme\n" });
  await source.refresh();
  const second = source.current().root;
  git(forge.bare, "update-ref", "refs/heads/main", first.commit);

  await source.refresh();
  await later.elapse();

  expect(source.current()).toEqual(first);
  expect(await fs.exists(first.root)).toBe(true);
  expect(await fs.exists(second)).toBe(false);
});

test("a snapshot another source of the same clone still serves is kept", async () => {
  const forge = await makeCompanionForge();
  const later = deferred();
  const moved = await open(companionSync, later.defer);
  const kept = await open(companionSync, later.defer);
  const first = kept.current().root;
  expect(moved.current().root).toBe(first);
  await forge.push({ "a.txt": "acme\n" });

  await moved.refresh();
  await later.elapse();
  expect(await fs.exists(first)).toBe(true);

  await kept.refresh();
  await later.elapse();
  expect(await fs.exists(first)).toBe(false);
  expect(kept.current().root).toBe(moved.current().root);
});

test("a snapshot checked out while the source is withheld is removed, never served", async () => {
  const forge = await makeCompanionForge();
  let unserved = "";
  const source = await open(
    scripted([
      () => companionSync(),
      { ok: false, error: REJECTED, rejected: true },
      async () => {
        const result = await companionSync();
        if (result.ok) unserved = result.root;
        return result.ok ? { ...result, stale: OFFLINE } : result;
      },
    ]),
  );
  const before = source.current();
  await source.refresh();
  await forge.push({ "a.txt": "acme\n" });

  expect(await source.refresh()).toBeUndefined();

  expect(source.current()).toEqual({ ...before, withheld: REJECTED });
  expect(unserved).not.toBe("");
  expect(await fs.exists(unserved)).toBe(false);
  expect(await fs.exists(before.root)).toBe(true);
});
