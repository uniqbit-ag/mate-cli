import { expect, test } from "bun:test";

import type { ForgeCloneResult } from "./forge-clone";
import { GraphRegistry } from "./graph/registry";
import { ToolRefusal } from "./guards";
import { refreshForgeSource, startForgeRefresh } from "./refresh";
import { fullView } from "./scope";
import type { ForgeState, ForgeSync, McpSources } from "./sources";
import { companionOf, forgeStatus, repositoryOf, type ToolContext } from "./tool-context";

const FIRST = "a".repeat(40);
const SECOND = "b".repeat(40);
const OFFLINE = "fetching https://acme.example/acme/app.git failed: Could not resolve host";
const REJECTED = "fetching https://acme.example/acme/app.git failed (the forge rejected the token)";

function syncOf(results: ForgeCloneResult[], state: ForgeState = { commit: FIRST }): ForgeSync {
  return {
    label: "working[0] (acme/app)",
    refreshMinutes: 15,
    state,
    fetch: async () => results.shift()!,
  };
}

const served = (commit: string, stale?: string): ForgeCloneResult => ({
  ok: true,
  root: "/cache/acme/app.git",
  commit,
  ...(stale ? { stale } : {}),
});

test("a newer commit is served from the next call on, and an unchanged one logs nothing", async () => {
  const sync = syncOf([served(SECOND), served(SECOND)]);

  expect(await refreshForgeSource(sync)).toBe("working[0] (acme/app): now serving bbbbbbbbbbbb");
  expect(sync.state).toEqual({ commit: SECOND });
  expect(await refreshForgeSource(sync)).toBeNull();
});

test("an unreachable forge keeps the commit, logs once, and clears when it answers again", async () => {
  const sync = syncOf([served(FIRST, OFFLINE), served(FIRST, OFFLINE), served(FIRST)]);

  expect(await refreshForgeSource(sync)).toBe(
    `working[0] (acme/app): still serving aaaaaaaaaaaa: ${OFFLINE}`,
  );
  expect(sync.state).toEqual({ commit: FIRST, stale: OFFLINE });
  expect(await refreshForgeSource(sync)).toBeNull();
  expect(await refreshForgeSource(sync)).toBe("working[0] (acme/app): fetching works again");
  expect(sync.state).toEqual({ commit: FIRST });
});

test("a rejected token withholds the source until the forge accepts it again", async () => {
  const sync = syncOf([
    { ok: false, error: REJECTED, rejected: true },
    served(FIRST, OFFLINE),
    served(SECOND),
  ]);

  expect(await refreshForgeSource(sync)).toContain("withheld until the forge accepts the token");
  expect(sync.state.withheld).toBe(REJECTED);
  expect(await refreshForgeSource(sync)).toBeNull();
  expect(sync.state.withheld).toBe(REJECTED);
  expect(await refreshForgeSource(sync)).toBe(
    "working[0] (acme/app): served again; working[0] (acme/app): now serving bbbbbbbbbbbb",
  );
  expect(sync.state).toEqual({ commit: SECOND });
});

test("another failure, or a fetch that throws, keeps serving the commit and names why", async () => {
  const sync = syncOf([]);
  sync.fetch = async () => {
    throw new Error("acme spawn failure");
  };

  expect(await refreshForgeSource(sync)).toBe(
    "working[0] (acme/app): still serving aaaaaaaaaaaa: acme spawn failure",
  );
  expect(sync.state).toEqual({ commit: FIRST, stale: "acme spawn failure" });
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
    'repository "acme/app": withheld, the forge rejected the server\'s token',
  );
  expect(forgeStatus(forge)).toEqual({ status: "withheld: the forge rejected the server's token" });
  expect(forgeStatus({ commit: FIRST, stale: OFFLINE })).toEqual({
    commit: FIRST,
    status: "stale: the latest fetch failed, an earlier commit is served",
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
