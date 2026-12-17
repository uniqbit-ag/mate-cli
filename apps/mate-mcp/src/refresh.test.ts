import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { retireSnapshot, SERVE_OWNER, type ForgeCloneResult } from "./forge-clone";
import { GraphRegistry } from "./graph/registry";
import { ToolRefusal } from "./guards";
import { refreshForgeSource, retireUnlessServed, startForgeRefresh } from "./refresh";
import { fullView } from "./scope";
import type { ForgeState, ForgeSync, McpSources } from "./sources";
import { companionOf, forgeStatus, repositoryOf, type ToolContext } from "./tool-context";

const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const OFFLINE = "fetching https://acme.example/acme/app.git failed: Could not resolve host";
const REJECTED = "fetching https://acme.example/acme/app.git failed (the forge rejected the token)";
const NOT_FOUND = "fetching https://acme.example/acme/app.git failed: Repository not found";

let root: string;
let clone: string;

beforeEach(async () => {
  root = await fs.realpath(await createTempDir("acme-mcp-refresh-"));
  clone = path.join(root, "app.git");
  await fs.mkdir(clone);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function syncOf(results: ForgeCloneResult[], state: ForgeState = { commit: FIRST }): ForgeSync {
  return {
    label: "working[0] (acme/app)",
    refreshMinutes: 15,
    state,
    source: { root: clone },
    fetch: async () => results.shift()!,
  };
}

const served = (commit: string, stale?: string, at = clone): ForgeCloneResult => ({
  ok: true,
  root: at,
  commit,
  ...(stale ? { stale } : {}),
});

test("a newer commit is served from the next call on, and an unchanged one logs nothing", async () => {
  const sync = syncOf([served(SECOND), served(SECOND)]);

  expect(await refreshForgeSource(sync)).toEqual({
    line: "working[0] (acme/app): now serving bbbbbbbbbbbb",
  });
  expect(sync.state).toEqual({ commit: SECOND });
  expect(await refreshForgeSource(sync)).toEqual({});
});

test("a companion's new snapshot becomes its root, and the one it replaces is retired", async () => {
  const before = path.join(root, `acme@${SERVE_OWNER}-${FIRST}`);
  const after = path.join(root, `acme@${SERVE_OWNER}-${SECOND}`);
  await Promise.all([fs.mkdir(before), fs.mkdir(after)]);
  const sync = syncOf([served(SECOND, undefined, after)]);
  sync.source.root = before;

  const outcome = await refreshForgeSource(sync);

  expect(outcome.retired).toBe(before);
  expect(sync.source.root).toBe(after);
  await retireSnapshot(before);
  expect(await fs.exists(before)).toBe(false);
  expect(await fs.exists(after)).toBe(true);
});

test("only a snapshot of this run is retired", async () => {
  const other = path.join(root, `acme@1-${FIRST}`);
  const earlierRun = path.join(root, `acme@${process.pid}.00000000-${FIRST}`);
  await Promise.all([fs.mkdir(other), fs.mkdir(earlierRun)]);

  await retireSnapshot(other);
  await retireSnapshot(earlierRun);
  await retireSnapshot(clone);

  expect(await fs.exists(other)).toBe(true);
  expect(await fs.exists(earlierRun)).toBe(true);
  expect(await fs.exists(clone)).toBe(true);
});

test("an unreachable forge keeps the commit, logs once, and clears when it answers again", async () => {
  const sync = syncOf([
    { ok: false, error: OFFLINE, unreachable: true },
    served(FIRST, OFFLINE),
    served(FIRST),
  ]);

  expect((await refreshForgeSource(sync)).line).toBe(
    `working[0] (acme/app): still serving aaaaaaaaaaaa: ${OFFLINE}`,
  );
  expect(sync.state).toEqual({ commit: FIRST, stale: OFFLINE });
  expect(await refreshForgeSource(sync)).toEqual({});
  expect((await refreshForgeSource(sync)).line).toBe("working[0] (acme/app): fetching works again");
  expect(sync.state).toEqual({ commit: FIRST });
});

test("an unreachable forge whose message changes each time still logs once", async () => {
  const later = `${OFFLINE} after 21046 ms`;
  const sync = syncOf([served(FIRST, `${OFFLINE} after 20000 ms`), served(FIRST, later)]);

  expect((await refreshForgeSource(sync)).line).toContain("still serving");
  expect(await refreshForgeSource(sync)).toEqual({});
  expect(sync.state.stale).toBe(later);
});

test("a clone another server holds skips the refresh and changes nothing", async () => {
  const sync = syncOf([{ ok: false, error: "acme busy", busy: true }]);

  expect(await refreshForgeSource(sync)).toEqual({});
  expect(sync.state).toEqual({ commit: FIRST });
});

test("a failure on this machine keeps the commit served, never withheld", async () => {
  const sync = syncOf([{ ok: false, error: "acme checkout failed", local: true }]);

  expect((await refreshForgeSource(sync)).line).toBe(
    "working[0] (acme/app): still serving aaaaaaaaaaaa: acme checkout failed",
  );
  expect(sync.state).toEqual({ commit: FIRST, stale: "acme checkout failed" });
  expect(sync.source.root).toBe(clone);
});

test("an error thrown on this machine keeps the commit served, never withheld", async () => {
  const sync = syncOf([]);
  sync.fetch = async () => {
    throw new Error("ENOSPC: no space left on device");
  };

  expect((await refreshForgeSource(sync)).line).toBe(
    "working[0] (acme/app): still serving aaaaaaaaaaaa: ENOSPC: no space left on device",
  );
  expect(sync.state).toEqual({
    commit: FIRST,
    stale: "ENOSPC: no space left on device",
  });
});

test("a rejected token withholds the source until a fetch works again", async () => {
  const sync = syncOf([
    { ok: false, error: REJECTED, rejected: true },
    served(FIRST, OFFLINE),
    served(SECOND),
  ]);

  expect((await refreshForgeSource(sync)).line).toContain("withheld until a fetch works again");
  expect(sync.state.withheld).toBe(REJECTED);
  expect(await refreshForgeSource(sync)).toEqual({});
  expect(sync.state.withheld).toBe(REJECTED);
  expect((await refreshForgeSource(sync)).line).toBe(
    "working[0] (acme/app): served again; working[0] (acme/app): now serving bbbbbbbbbbbb",
  );
  expect(sync.state).toEqual({ commit: SECOND });
});

test("a snapshot checked out while the source is withheld is retired, not served", async () => {
  const before = path.join(root, `acme@${SERVE_OWNER}-${FIRST}`);
  const unserved = path.join(root, `acme@${SERVE_OWNER}-${SECOND}`);
  await Promise.all([fs.mkdir(before), fs.mkdir(unserved)]);
  const sync = syncOf([served(SECOND, OFFLINE, unserved), served(FIRST, OFFLINE, before)], {
    commit: FIRST,
    withheld: REJECTED,
  });
  sync.source.root = before;

  expect(await refreshForgeSource(sync)).toEqual({ retired: unserved, mark: expect.any(Number) });
  expect(await refreshForgeSource(sync)).toEqual({});
  expect(sync.source.root).toBe(before);
  expect(sync.state).toEqual({ commit: FIRST, withheld: REJECTED });
});

test("a snapshot of a SHA-256 commit is retired too", async () => {
  const snapshot = path.join(root, `acme@${SERVE_OWNER}-${"c".repeat(64)}`);
  await fs.mkdir(snapshot);

  await retireSnapshot(snapshot);

  expect(await fs.exists(snapshot)).toBe(false);
});

test("a repository the token no longer sees withholds the source", async () => {
  const notFound = syncOf([{ ok: false, error: NOT_FOUND }]);
  expect((await refreshForgeSource(notFound)).line).toContain("withheld");
  expect(notFound.state.withheld).toBe(NOT_FOUND);
});

test("a withheld source is refused by every tool and named in list_sources", () => {
  const forge: ForgeState = { commit: FIRST, withheld: REJECTED };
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

  expect(() => companionOf(context, "acme-companion")).toThrow(ToolRefusal);
  expect(() => repositoryOf(context, "acme/app")).toThrow(
    'repository "acme/app": withheld, the forge refused the latest fetch',
  );
  expect(forgeStatus(forge)).toEqual({ status: "withheld: the forge refused the latest fetch" });
  expect(forgeStatus({ commit: FIRST, stale: OFFLINE })).toEqual({
    commit: FIRST,
    status: "stale: the latest sync failed, an earlier commit is served",
  });
  expect(forgeStatus(undefined)).toEqual({});
});

test("only sources with refreshMinutes above 0 are fetched again, and stopping ends it", () => {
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
  try {
    const stop = startForgeRefresh(
      [syncOf([]), { ...syncOf([]), refreshMinutes: 0 }, { ...syncOf([]), refreshMinutes: 5 }],
      () => {},
    );
    expect(timers.map((timer) => timer.minutes)).toEqual([15, 5]);
    stop();
    expect(timers.every((timer) => timer.cleared)).toBe(true);
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("a retired snapshot that a later refresh serves again is kept", async () => {
  const first = path.join(root, `acme@${SERVE_OWNER}-${FIRST}`);
  const second = path.join(root, `acme@${SERVE_OWNER}-${SECOND}`);
  await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
  const sync = syncOf([served(SECOND, undefined, second), served(FIRST, undefined, first)]);
  sync.source.root = first;

  const away = await refreshForgeSource(sync);
  const back = await refreshForgeSource(sync);
  await retireUnlessServed([sync], away.retired!);
  await retireUnlessServed([sync], back.retired!);

  expect(sync.source.root).toBe(first);
  expect(await fs.exists(first)).toBe(true);
  expect(await fs.exists(second)).toBe(false);
});

test("a snapshot another sync of the same clone still serves is kept", async () => {
  const first = path.join(root, `acme@${SERVE_OWNER}-${FIRST}`);
  const second = path.join(root, `acme@${SERVE_OWNER}-${SECOND}`);
  await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
  const moved = syncOf([served(SECOND, undefined, second)]);
  const kept = syncOf([{ ok: false, error: OFFLINE, unreachable: true }]);
  moved.source.root = first;
  kept.source.root = first;

  const outcome = await refreshForgeSource(moved);
  await refreshForgeSource(kept);
  await retireUnlessServed([moved, kept], outcome.retired!);

  expect(kept.source.root).toBe(first);
  expect(await fs.exists(first)).toBe(true);
});

test("a snapshot replaced again is removed only by its latest replacement's timer", async () => {
  const first = path.join(root, `acme@${SERVE_OWNER}-${FIRST}`);
  const second = path.join(root, `acme@${SERVE_OWNER}-${SECOND}`);
  await Promise.all([fs.mkdir(first), fs.mkdir(second)]);
  const sync = syncOf([
    served(SECOND, undefined, second),
    served(FIRST, undefined, first),
    served(SECOND, undefined, second),
  ]);
  sync.source.root = first;

  const early = await refreshForgeSource(sync);
  await refreshForgeSource(sync);
  const late = await refreshForgeSource(sync);
  await retireUnlessServed([sync], early.retired!, early.mark);

  expect(sync.source.root).toBe(second);
  expect(await fs.exists(first)).toBe(true);

  await retireUnlessServed([sync], late.retired!, late.mark);
  expect(await fs.exists(first)).toBe(false);
});
