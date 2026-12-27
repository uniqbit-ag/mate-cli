import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProtectionReason, TicketFormat, WorkingRepoGit } from "./branches";
import type { DeliveryEnvironment } from "./environment";
import type { MergeGit } from "./merge-git";
import {
  DELIVERY_FILE,
  readDeliveryRecord,
  unlinkedRecord,
  upsertDelivery,
  writeDeliveryRecord,
} from "./record";
import {
  recordDelivery,
  type DeliveryOutcome,
  type DeliveryRefusal,
  type DeliveryRequest,
  type DeliveryResult,
} from "./record-delivery";
import type { LocalMergeAccess } from "./refresh";
import { parseRemote } from "./remote";
import type { RepositoryAccess } from "./repository-access";
import { writeCompanionSettings } from "../../../test/companion-settings";

const APP = "acme/acme-app";
const LIB = "acme/acme-lib";
const NOW = "2026-10-28T10:00:00.000Z";
const TIP = "d".repeat(40);
const SQUASH = "e".repeat(40);

let companion: string;

interface FakeRepository {
  protectedBranches?: Record<string, ProtectionReason>;
  checkout?: "merged" | "waiting";
}

function fakeLocal(repository: string, merged: boolean, lookups: string[]): LocalMergeAccess {
  const git: MergeGit = {
    isRepository: async () => true,
    originUrl: async () => `git@github.com:${repository}.git`,
    tip: async (branch) => {
      lookups.push(`${repository}#${branch}`);
      return TIP;
    },
    localTip: async () => null,
    remoteTip: async () => null,
    dirtyWorktree: async () => null,
    aheadOf: async () => false,
    hasCommit: async () => true,
    isAncestor: async () => false,
    neverAdvanced: async () => null,
    onFirstParent: async () => false,
    patchMatch: async () => null,
    supportsContainment: async () => true,
    contains: async () => merged,
    firstContaining: async () => (merged ? { commit: SQUASH, committedAt: NOW } : "none"),
    lastFetchedAt: async () => null,
    fetch: async () => ({ ok: true }),
    pullRefs: async () => [{ number: 70, ref: "pull", commit: TIP }],
    fetchPullHead: async () => null,
  };
  return {
    git,
    defaultBranch: "main",
    fetch: async () => ({ ok: true }),
    remote: async () => parseRemote(`git@github.com:${repository}.git`),
    pullRefs: () => git.pullRefs(),
  };
}

function fakeAccess(repositories: Record<string, FakeRepository> = {}) {
  const lookups: string[] = [];
  const accessFor = (repository: string): RepositoryAccess => {
    const fake = repositories[repository] ?? {};
    return {
      defaultBranch: async () => "main",
      protection: async (branch) => {
        const reason = fake.protectedBranches?.[branch] ?? null;
        return { protected: reason !== null, reason };
      },
      ...(fake.checkout
        ? { local: async () => fakeLocal(repository, fake.checkout === "merged", lookups) }
        : {}),
    };
  };
  return { accessFor, lookups };
}

function git(existing: string[] = [], current = "change/x"): WorkingRepoGit {
  return {
    currentBranch: async () => current,
    defaultBranch: async () => "main",
    remoteUrl: async () => "git@github.com:acme/acme-app.git",
    unpushedCommits: async () => [],
    branchExists: async (branch) => existing.includes(branch),
    hasRef: async (ref) => existing.some((branch) => ref === `refs/heads/${branch}`),
    listRefs: async (prefixes) =>
      existing
        .map((branch) => `refs/heads/${branch}`)
        .filter((ref) => prefixes.some((prefix) => ref.startsWith(prefix))),
  };
}

function environment(
  options: {
    slug?: string | null;
    branches?: string[];
    current?: string;
    ticket?: TicketFormat;
  } = {},
): DeliveryEnvironment {
  const slug = options.slug === undefined ? APP : options.slug;
  return {
    companionPath: companion,
    workingRepo: {
      path: "/repo",
      slug,
      git: git(options.branches, options.current),
    },
    protectedPatterns: [],
    ...(options.ticket ? { ticket: { format: options.ticket, diagnostic: null } } : {}),
  };
}

const changeDir = (name: string) => path.join(companion, "openspec", "changes", name);

async function run(
  request: DeliveryRequest,
  repositories: Record<string, FakeRepository> = {},
  env: DeliveryEnvironment = environment(),
): Promise<DeliveryOutcome & { lookups: string[] }> {
  const { accessFor, lookups } = fakeAccess(repositories);
  const outcome = await recordDelivery(env, request, {
    now: () => new Date(NOW),
    repositoryAccess: accessFor,
  });
  return { ...outcome, lookups };
}

function results(outcome: DeliveryOutcome): DeliveryResult[] {
  if (!("results" in outcome)) throw new Error(`expected results, got ${JSON.stringify(outcome)}`);
  return outcome.results;
}

const written = (change: string) => readDeliveryRecord(changeDir(change));

async function workset(id: string, changes: string[]): Promise<void> {
  await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate/scratchpad", `${id}.yaml`),
    `id: ${id}\nrepositories: [${APP}]\nchanges: ${JSON.stringify(changes)}\n`,
  );
}

describe("spec base", () => {
  const HEAD = "a".repeat(40);
  const record = (request: DeliveryRequest, head: string | null = HEAD) =>
    recordDelivery(environment(), request, {
      now: () => new Date(NOW),
      repositoryAccess: fakeAccess().accessFor,
      companionDeltaBase: async () => head,
    });

  test("the first write keeps the companion's HEAD, later writes leave it", async () => {
    await record({ changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } });
    expect((await written("x"))?.specBase).toBe(HEAD);

    await record(
      { changes: ["x"], edit: { pr: "https://github.com/acme/acme-app/pull/1" } },
      "b".repeat(40),
    );
    expect((await written("x"))?.specBase).toBe(HEAD);
  });

  test("--spec-base writes a record with only the base", async () => {
    await record({ changes: ["x"], specBase: true });
    expect(await written("x")).toMatchObject({ change: "x", specBase: HEAD, deliveries: [] });
  });

  test("--spec-base needs no repository", async () => {
    const outcome = await recordDelivery(
      environment({ slug: null }),
      { changes: ["x"], specBase: true },
      { repositoryAccess: fakeAccess().accessFor, companionDeltaBase: async () => HEAD },
    );
    expect("refusal" in outcome).toBe(false);
    expect((await written("x"))?.specBase).toBe(HEAD);
  });

  test("a settlement outside the user's checkout leaves a missing base unset", async () => {
    await record({
      changes: ["x"],
      edit: { delivery: { branch: "change/x", direct: false } },
      inboxWorktree: true,
    });
    const settled = await written("x");
    expect(settled?.deliveries).toHaveLength(1);
    expect(settled?.specBase).toBeUndefined();
  });

  test("a read writes nothing", async () => {
    await record({ changes: ["x"] });
    expect(await written("x")).toBeNull();
  });
});

describe("Workset branch defaults", () => {
  test("read-only resolution exposes a default without writing delivery", async () => {
    await workset("acme-login", ["x"]);
    expect(results(await run({ changes: ["x"] }))[0]).toMatchObject({
      defaultBranch: "workset/acme-login",
      diagnostics: [],
    });
    expect(await written("x")).toBeNull();
  });

  test("suggestion prefers Workset, then legacy, then nothing", async () => {
    for (const branches of [["workset/x", "change/x"], ["change/x"], []]) {
      const outcome = await run(
        { changes: ["x"], requireDelivery: true },
        {},
        environment({ branches }),
      );
      expect(outcome).toMatchObject({
        needsBranch: { defaultBranch: "workset/x", suggestedBranch: branches[0] ?? null },
      });
    }
  });

  test("invalid resolution never suggests an existing Workset branch", async () => {
    await workset("acme-invalid", []);
    await fs.writeFile(path.join(companion, ".mate/scratchpad/acme-invalid.yaml"), "id: wrong\n");
    const outcome = await run(
      { changes: ["x"], requireDelivery: true },
      {},
      environment({ branches: ["workset/x", "change/x"] }),
    );
    expect(outcome).toMatchObject({
      needsBranch: { defaultBranch: null, suggestedBranch: "change/x" },
    });
    if (!("needsBranch" in outcome)) throw new Error("expected branch question");
    expect(outcome.needsBranch.diagnostics.join()).toContain("acme-invalid.yaml");
  });

  test("regrouping keeps a recorded branch as the Workset's default", async () => {
    await link("x", "workset/x");
    await workset("acme-login", ["x"]);
    const result = results(await run({ changes: ["x"] }))[0];
    expect(result.defaultBranch).toBe("workset/x");
    expect(result.diagnostics).toEqual([]);
  });

  test("regrouping preserves differing recorded branches and reports them", async () => {
    await link("x", "workset/x");
    await link("a", "workset/acme-login");
    await workset("acme-login", ["x", "a"]);
    for (const refresh of [false, true]) {
      const result = results(await run({ changes: ["x"], refresh }))[0];
      expect(result.defaultBranch).toBeNull();
      expect(result.record.deliveries[0].branch).toBe("workset/x");
      expect(result.diagnostics.join()).toContain(
        "record different branches for acme/acme-app (workset/x, workset/acme-login)",
      );
    }
    expect((await written("x"))?.deliveries[0].branch).toBe("workset/x");
  });
});

async function link(change: string, branch: string, repository = APP): Promise<void> {
  await writeDeliveryRecord(
    changeDir(change),
    upsertDelivery(unlinkedRecord(change), repository, { branch }),
  );
}

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "record-delivery-"));
  await writeCompanionSettings(companion);
  for (const change of ["x", "a", "b"]) await fs.mkdir(changeDir(change), { recursive: true });
});

afterEach(async () => {
  await fs.rm(companion, { recursive: true, force: true });
});

describe("recordDelivery refusals", () => {
  const cases: Array<{
    name: string;
    request: DeliveryRequest;
    repositories?: Record<string, FakeRepository>;
    env?: () => DeliveryEnvironment;
    refusal: DeliveryRefusal;
  }> = [
    {
      name: "an unknown change",
      request: { changes: ["nope"], edit: { delivery: { branch: "b", direct: false } } },
      refusal: { reason: "unknown-change", change: "nope" },
    },
    {
      name: "an edit without an identifiable repository",
      request: { changes: ["x"], edit: { delivery: { notApplicable: "docs" } } },
      env: () => environment({ slug: null }),
      refusal: { reason: "no-repository" },
    },
    {
      name: "a protected branch without direct",
      request: { changes: ["x"], edit: { delivery: { branch: "main", direct: false } } },
      repositories: { [APP]: { protectedBranches: { main: "default" } } },
      refusal: { reason: "protected-branch", branch: "main", protection: "default" },
    },
    {
      name: "another repository's protected branch",
      request: {
        changes: ["x"],
        repository: LIB,
        edit: { delivery: { branch: "release/2", direct: false } },
      },
      repositories: { [LIB]: { protectedBranches: { "release/2": "pattern" } } },
      refusal: { reason: "protected-branch", branch: "release/2", protection: "pattern" },
    },
    {
      name: "a PR without a delivery branch",
      request: { changes: ["x"], edit: { pr: "https://github.com/acme/acme-app/pull/1" } },
      refusal: { reason: "no-delivery-branch", change: "x", repository: APP, for: "pr" },
    },
    {
      name: "a confirmation without a delivery branch",
      request: { changes: ["x"], edit: { confirm: "merged" } },
      refusal: { reason: "no-delivery-branch", change: "x", repository: APP, for: "confirm" },
    },
  ];

  for (const { name, request, repositories, env, refusal } of cases) {
    test(`refuses ${name} and writes nothing`, async () => {
      const outcome = await run(request, repositories, env?.());
      expect("refusal" in outcome && outcome.refusal).toEqual(refusal);
      expect(await written("x")).toBeNull();
    });
  }

  test("an archived change is unknown unless archived changes are included", async () => {
    const archived = path.join(companion, "openspec", "changes", "archive", "2026-10-01-old");
    await fs.mkdir(archived, { recursive: true });
    const edit = { delivery: { branch: "change/old", direct: false } };
    const outcome = await run({ changes: ["old"], edit });
    expect("refusal" in outcome && outcome.refusal).toEqual({
      reason: "unknown-change",
      change: "old",
    });
    const [result] = results(await run({ changes: ["old"], edit, includeArchived: true }));
    expect(result).toMatchObject({
      archived: true,
      path: "openspec/changes/archive/2026-10-01-old",
    });
    expect(await readDeliveryRecord(archived)).toMatchObject({
      deliveries: [{ repository: APP, branch: "change/old" }],
    });
  });

  test("a refusal for a later change leaves earlier changes unwritten", async () => {
    await link("a", "change/a");
    const outcome = await run({ changes: ["a", "b"], edit: { pr: "https://x/pull/1" } });
    expect("refusal" in outcome && outcome.refusal).toMatchObject({ change: "b", for: "pr" });
    expect((await written("a"))?.deliveries[0].pr).toBeUndefined();
  });
});

describe("recordDelivery edits", () => {
  test("a branch is recorded for the Working Repository and written", async () => {
    const [result] = results(
      await run({ changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } }),
    );
    expect(result).toMatchObject({
      change: "x",
      path: "openspec/changes/x",
      archived: false,
      settlement: { status: "waiting" },
    });
    expect((await written("x"))?.deliveries).toEqual([{ repository: APP, branch: "change/x" }]);
  });

  test("a protected branch is recorded as a direct delivery without a protection check", async () => {
    const [result] = results(
      await run(
        { changes: ["x"], edit: { delivery: { branch: "main", direct: true } } },
        { [APP]: { protectedBranches: { main: "default" } } },
      ),
    );
    expect(result.record.deliveries).toEqual([{ repository: APP, branch: "main", direct: true }]);
  });

  test("--direct records a direct delivery on an unprotected branch", async () => {
    const [result] = results(
      await run({ changes: ["x"], edit: { delivery: { branch: "change/x", direct: true } } }),
    );
    expect(result.record.deliveries).toEqual([
      { repository: APP, branch: "change/x", direct: true },
    ]);
  });

  test("a named repository's delivery is edited instead of the Working Repository's", async () => {
    const [result] = results(
      await run({
        changes: ["x"],
        repository: LIB,
        edit: { delivery: { branch: "change/x", direct: false } },
      }),
    );
    expect(result.record.deliveries).toEqual([{ repository: LIB, branch: "change/x" }]);
  });

  test("a not-applicable reason is recorded", async () => {
    const [result] = results(
      await run({ changes: ["x"], edit: { delivery: { notApplicable: "specification only" } } }),
    );
    expect(result.settlement.status).toBe("not-applicable");
  });

  test("several changes share one branch in one call", async () => {
    const all = results(
      await run({
        changes: ["a", "b"],
        edit: { delivery: { branch: "feature/f", direct: false } },
      }),
    );
    expect(all.map((result) => result.record.deliveries[0].branch)).toEqual([
      "feature/f",
      "feature/f",
    ]);
    expect((await written("b"))?.deliveries[0].branch).toBe("feature/f");
  });

  test("a PR is recorded on an existing branch", async () => {
    await link("x", "change/x");
    const pr = "https://github.com/acme/acme-app/pull/9";
    const [result] = results(await run({ changes: ["x"], edit: { pr } }));
    expect(result.record.deliveries[0].pr).toBe(pr);
  });

  test("a confirmation is recorded with source user and the clock", async () => {
    await link("x", "change/x");
    for (const [confirm, status] of [
      ["merged", "merged"],
      ["closed-unmerged", "dropped"],
      ["open", "waiting"],
    ] as const) {
      const [result] = results(await run({ changes: ["x"], edit: { confirm } }));
      expect(result.record.deliveries[0].merge).toEqual({
        state: confirm,
        source: "user",
        checkedAt: NOW,
      });
      expect(result.settlement.status).toBe(status);
    }
  });

  test("a confirmation without a Working Repository uses the one recorded repository", async () => {
    await link("x", "change/x", LIB);
    const [result] = results(
      await run({ changes: ["x"], edit: { confirm: "open" } }, {}, environment({ slug: null })),
    );
    expect(result.record.deliveries[0]).toMatchObject({
      repository: LIB,
      merge: { state: "open", source: "user" },
    });
  });

  test("a confirmation with a branch edit still needs a Working Repository", async () => {
    await link("x", "change/x", LIB);
    const outcome = await run(
      { changes: ["x"], edit: { confirm: "open", delivery: { branch: "other", direct: false } } },
      {},
      environment({ slug: null }),
    );
    expect("refusal" in outcome && outcome.refusal).toEqual({ reason: "no-repository" });
  });

  test("a confirmation without a Working Repository or recorded branch is refused", async () => {
    const outcome = await run(
      { changes: ["x"], edit: { confirm: "open" } },
      {},
      environment({ slug: null }),
    );
    expect("refusal" in outcome && outcome.refusal).toEqual({ reason: "no-repository" });
    expect(await written("x")).toBeNull();
  });

  test("without an edit or refresh the record is only read", async () => {
    const [result] = results(await run({ changes: ["x"] }));
    expect(result.settlement.status).toBe("unlinked");
    await expect(fs.stat(path.join(changeDir("x"), DELIVERY_FILE))).rejects.toThrow();
  });
});

describe("recordDelivery refresh", () => {
  test("a head the default branch contains is recorded as merged with source git", async () => {
    await link("x", "change/x");
    const [result] = results(
      await run({ changes: ["x"], refresh: true }, { [APP]: { checkout: "merged" } }),
    );
    expect(result.record.deliveries[0]).toMatchObject({
      head: TIP,
      merge: { state: "merged", source: "git", mergeCommit: SQUASH, mergedAt: NOW, checkedAt: NOW },
    });
    expect(result.record.deliveries[0].merge).not.toHaveProperty("mergedBy");
    expect((await written("x"))?.deliveries[0].merge?.state).toBe("merged");
  });

  test("without a linked checkout the outcome asks for an answer and Git is not asked", async () => {
    await link("x", "change/x");
    const outcome = await run({ changes: ["x"], refresh: true });
    expect(outcome.lookups).toEqual([]);
    expect(results(outcome)[0].outcomes[0]).toMatchObject({
      needsAnswer: true,
      answerReason: "no-checkout",
    });
  });

  test("a confirmation after a refresh wins over the Git answer", async () => {
    await link("x", "change/x");
    const [result] = results(
      await run(
        { changes: ["x"], refresh: true, edit: { confirm: "closed-unmerged" } },
        { [APP]: { checkout: "merged" } },
      ),
    );
    expect(result.record.deliveries[0].merge).toMatchObject({
      state: "closed-unmerged",
      source: "user",
    });
  });

  test("a direct delivery is never settled by a refresh; it goes to the user", async () => {
    await writeDeliveryRecord(
      changeDir("x"),
      upsertDelivery(unlinkedRecord("x"), APP, { branch: "main", direct: true }),
    );
    const outcome = await run({ changes: ["x"], refresh: true }, { [APP]: { checkout: "merged" } });
    const [result] = results(outcome);
    expect(result.record.deliveries[0].merge).toBeUndefined();
    expect(result.outcomes[0]).toEqual({
      repository: APP,
      branch: "main",
      result: "unknown",
      needsAnswer: true,
      answerReason: "direct",
    });
    expect(outcome.lookups).toEqual([]);
  });

  test("changes sharing a branch are checked once", async () => {
    await link("a", "feature/f");
    await link("b", "feature/f");
    const outcome = await run(
      { changes: ["a", "b"], refresh: true },
      { [APP]: { checkout: "merged" } },
    );
    expect(outcome.lookups).toEqual([`${APP}#feature/f`]);
    expect(results(outcome).map((result) => result.settlement.status)).toEqual([
      "merged",
      "merged",
    ]);
  });

  test("a named repository limits the refresh to its delivery", async () => {
    await writeDeliveryRecord(
      changeDir("x"),
      upsertDelivery(upsertDelivery(unlinkedRecord("x"), APP, { branch: "a" }), LIB, {
        branch: "b",
      }),
    );
    const outcome = await run(
      { changes: ["x"], repository: LIB, refresh: true },
      { [APP]: { checkout: "waiting" }, [LIB]: { checkout: "waiting" } },
    );
    expect(outcome.lookups).toEqual([`${LIB}#b`]);
  });

  test("an edited PR is kept; a PR the remote advertises fills only a delivery without one", async () => {
    await writeDeliveryRecord(
      changeDir("x"),
      upsertDelivery(upsertDelivery(unlinkedRecord("x"), APP, { branch: "a" }), LIB, {
        branch: "b",
      }),
    );
    const [result] = results(
      await run(
        {
          changes: ["x"],
          refresh: true,
          fetch: true,
          edit: { pr: "https://github.com/acme/acme-app/pull/12" },
        },
        { [APP]: { checkout: "waiting" }, [LIB]: { checkout: "waiting" } },
      ),
    );
    expect(result.record.deliveries.map((delivery) => delivery.pr)).toEqual([
      "https://github.com/acme/acme-app/pull/12",
      "https://github.com/acme/acme-lib/pull/70",
    ]);
  });
});

describe("recordDelivery requireDelivery", () => {
  test("without a delivery it answers needsBranch, suggesting the existing default branch", async () => {
    const outcome = await run(
      { changes: ["x"], refresh: true, requireDelivery: true },
      {},
      environment({ branches: ["change/x"] }),
    );
    expect("needsBranch" in outcome && outcome.needsBranch).toMatchObject({
      change: "x",
      suggestedBranch: "change/x",
      record: { deliveries: [] },
    });
    expect(outcome.lookups).toEqual([]);
    expect(await written("x")).toBeNull();
  });

  test("no suggestion when the default branch does not exist", async () => {
    const outcome = await run({ changes: ["x"], requireDelivery: true });
    expect("needsBranch" in outcome && outcome.needsBranch.suggestedBranch).toBeNull();
  });

  test("a delivery edit answers the question and the record is refreshed and written", async () => {
    const [result] = results(
      await run({
        changes: ["x"],
        refresh: true,
        requireDelivery: true,
        edit: { delivery: { branch: "change/x", direct: false } },
      }),
    );
    expect(result.outcomes).toHaveLength(1);
    expect((await written("x"))?.deliveries[0].branch).toBe("change/x");
  });

  test("a refresh writes an unlinked record when no delivery is required", async () => {
    const [result] = results(await run({ changes: ["x"], refresh: true }));
    expect(result.settlement.status).toBe("unlinked");
    expect(await written("x")).toMatchObject({ deliveries: [] });
  });
});

describe("recordDelivery with a local checkout", () => {
  const HEAD = "c".repeat(40);

  function withCheckout() {
    const { accessFor } = fakeAccess();
    const fetches: string[] = [];
    const repositoryAccess = (repository: string): RepositoryAccess => ({
      ...accessFor(repository),
      local: async () => {
        const local = fakeLocal(repository, false, []);
        return {
          ...local,
          git: { ...local.git, tip: async () => HEAD },
          fetch: async (branch) => {
            fetches.push(branch);
            return { ok: true };
          },
        };
      },
    });
    return { repositoryAccess, fetches };
  }

  test("recording a branch keeps its local head", async () => {
    const { repositoryAccess } = withCheckout();
    await recordDelivery(
      environment(),
      { changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } },
      { now: () => new Date(NOW), repositoryAccess },
    );
    expect((await written("x"))?.deliveries[0]).toMatchObject({ branch: "change/x", head: HEAD });
  });

  test("a refresh fetches with Git mode auto or --fetch, and never otherwise", async () => {
    const linkedRecord = upsertDelivery(unlinkedRecord("x"), APP, { branch: "change/x" });
    const cases: Array<[boolean, boolean, string[]]> = [
      [false, false, []],
      [true, false, ["change/x"]],
      [false, true, ["change/x"]],
    ];
    for (const [auto, fetch, expected] of cases) {
      await writeDeliveryRecord(changeDir("x"), linkedRecord);
      const { repositoryAccess, fetches } = withCheckout();
      const env = { ...environment(), gitAutoMode: auto };
      const outcome = await recordDelivery(
        env,
        { changes: ["x"], refresh: true, fetch },
        { now: () => new Date(NOW), repositoryAccess },
      );
      expect(fetches).toEqual(expected);
      expect(results(outcome)[0].outcomes[0]).toMatchObject({ answerReason: "not-on-default" });
    }
  });
});

describe("tickets", () => {
  const jira = (options: { branches?: string[]; current?: string } = {}) =>
    environment({ ...options, ticket: "jira" });

  test("--ticket is refused while tickets are off and writes nothing", async () => {
    const outcome = await run({ changes: ["x"], edit: { ticket: "ABC-123" } });
    expect(outcome).toMatchObject({ refusal: { reason: "tickets-off" } });
    expect(await written("x")).toBeNull();
  });

  test("a ticket records the branch it names and stores no ticket", async () => {
    const [result] = results(
      await run({ changes: ["x"], edit: { ticket: "ABC-123" } }, {}, jira()),
    );
    expect(await written("x")).toEqual({
      version: 1,
      change: "x",
      deliveries: [{ repository: APP, branch: "workset/ABC-123-x" }],
    });
    expect(result.defaultBranch).toBe("workset/ABC-123-x");
    expect(result.settlement.status).toBe("waiting");
  });

  test("a ticket names its own branch over an unrecorded plain one and says so", async () => {
    const [result] = results(
      await run(
        { changes: ["x"], edit: { ticket: "ABC-123" } },
        {},
        jira({ branches: ["workset/x"] }),
      ),
    );
    expect((await written("x"))?.deliveries).toEqual([
      { repository: APP, branch: "workset/ABC-123-x" },
    ]);
    expect(result.diagnostics.join()).toContain("Existing workset/x is not used");
  });

  test("a ticket branch made without a record is found again without the ticket", async () => {
    const [result] = results(
      await run({ changes: ["x"] }, {}, jira({ branches: ["workset/ABC-123-x"] })),
    );
    expect(result.defaultBranch).toBe("workset/ABC-123-x");
  });

  test("a ticket does not replace a direct or not-applicable delivery", async () => {
    for (const delivery of [
      { branch: "main", direct: true },
      { notApplicable: "docs only" },
    ] as const) {
      await writeDeliveryRecord(changeDir("x"), upsertDelivery(unlinkedRecord("x"), APP, delivery));
      const outcome = await run({ changes: ["x"], edit: { ticket: "ABC-123" } }, {}, jira());
      expect(outcome).toMatchObject({
        refusal: { reason: "settled-delivery", change: "x", repository: APP },
      });
      expect((await written("x"))?.deliveries).toMatchObject([delivery]);
    }
  });

  test("a ticket keeps a recorded branch", async () => {
    await link("x", "feature/acme");
    await run({ changes: ["x"], edit: { ticket: "ABC-123" } }, {}, jira());
    expect((await written("x"))?.deliveries).toMatchObject([{ branch: "feature/acme" }]);
  });

  test("a ticket is refused when no branch resolves", async () => {
    await workset("acme-one", ["x"]);
    await workset("acme-two", ["x"]);
    const outcome = await run({ changes: ["x"], edit: { ticket: "ABC-123" } }, {}, jira());
    expect(outcome).toMatchObject({ refusal: { reason: "no-resolved-branch", change: "x" } });
    expect(await written("x")).toBeNull();
  });

  test("a ticket naming a protected branch is refused", async () => {
    const outcome = await run(
      { changes: ["x"], edit: { ticket: "ABC-123" } },
      { [APP]: { protectedBranches: { "workset/ABC-123-x": "pattern" } } },
      jira(),
    );
    expect(outcome).toMatchObject({
      refusal: { reason: "protected-branch", branch: "workset/ABC-123-x" },
    });
    expect(await written("x")).toBeNull();
  });

  test("a canary ticket in a record names no default branch", async () => {
    await fs.writeFile(
      path.join(changeDir("x"), "delivery.yaml"),
      "version: 1\nchange: x\nticket: ABC-123\ndeliveries: []\n",
    );
    for (const env of [environment(), jira()]) {
      const [result] = results(await run({ changes: ["x"] }, {}, env));
      expect(result.defaultBranch).toBe("workset/x");
      expect(result.settlement.status).toBe("unlinked");
      expect(result.diagnostics.join()).toContain(
        "holds only ticket ABC-123, which mate no longer reads",
      );
    }
  });

  test("ticketCandidate comes from the current branch only with jira", async () => {
    const current = "feature/ABC-123-retry";
    const [on] = results(await run({ changes: ["x"] }, {}, jira({ current })));
    expect(on).toMatchObject({ ticketFormat: "jira", ticketCandidate: "ABC-123" });
    const [off] = results(await run({ changes: ["x"] }, {}, environment({ current })));
    expect(off).toMatchObject({ ticketFormat: "none", ticketCandidate: null });
    expect(await written("x")).toBeNull();
  });

  test("ticketCandidate prefers the recorded branch and matches lowercase keys", async () => {
    await link("x", "feature/xyz-9-acme");
    const current = "feature/ABC-123-retry";
    const [recorded] = results(await run({ changes: ["x"] }, {}, jira({ current })));
    expect(recorded.ticketCandidate).toBe("XYZ-9");
  });
});

describe("recordDelivery in an Umbrella Repository", () => {
  let child: string;

  beforeEach(async () => {
    child = await fs.mkdtemp(path.join(os.tmpdir(), "record-delivery-acme-app-"));
    const inChild = (...args: string[]) => execFileSync("git", ["-C", child, ...args]);
    inChild("init", "-q", "-b", "main");
    inChild(
      "-c",
      "user.name=acme",
      "-c",
      "user.email=acme@acme.test",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "first",
    );
    inChild("switch", "-q", "-c", "change/x");
  });

  afterEach(async () => {
    await fs.rm(child, { recursive: true, force: true });
  });

  const scope = (...repositories: string[]) =>
    fs.writeFile(
      path.join(changeDir("x"), "proposal.md"),
      `---\nscopes:\n${repositories.map((repository) => `  - repository: ${repository}\n    area: .\n`).join("")}---\n`,
    );

  const umbrella = (): DeliveryEnvironment => ({
    companionPath: companion,
    workingRepo: {
      path: "/acme",
      slug: null,
      git: git(["workset/x"], "workset/x"),
      umbrellaChildren: [APP, LIB],
    },
    protectedPatterns: [],
    checkoutOf: async (repository) => (repository === APP ? child : null),
  });

  test("the only scoped child's checkout is read, not the umbrella's", async () => {
    await scope(APP);
    const outcome = await run({ changes: ["x"], requireDelivery: true }, {}, umbrella());
    expect(outcome).toMatchObject({ needsBranch: { suggestedBranch: "change/x" } });
  });

  test("the only scoped child takes an edit", async () => {
    await scope(APP);
    await run(
      { changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } },
      {},
      umbrella(),
    );
    expect((await written("x"))?.deliveries).toEqual([
      expect.objectContaining({ repository: APP, branch: "change/x" }),
    ]);
  });

  test("a child only the tasks name takes an edit", async () => {
    await fs.writeFile(
      path.join(changeDir("x"), "tasks.md"),
      `---\nscopes:\n  - repository: ${APP}\n    area: .\n---\n`,
    );
    await run(
      { changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } },
      {},
      umbrella(),
    );
    expect((await written("x"))?.deliveries).toEqual([
      expect.objectContaining({ repository: APP, branch: "change/x" }),
    ]);
  });

  test("an edit scoped to two children is refused naming both", async () => {
    await scope(APP, LIB);
    const outcome = await run(
      { changes: ["x"], edit: { delivery: { branch: "change/x", direct: false } } },
      {},
      umbrella(),
    );
    expect(outcome).toMatchObject({
      refusal: { reason: "umbrella-repository", umbrella: "/acme", scoped: [APP, LIB] },
    });
    expect(await written("x")).toBeNull();
  });
});

describe("branch template", () => {
  const team = async (template: string): Promise<DeliveryEnvironment> => {
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      `type: companion\ncapabilities:\n  - name: openspec\n    branchTemplate: ${JSON.stringify(template)}\n`,
    );
    return environment({ ticket: "jira" });
  };

  test("a ticket records the team template's branch", async () => {
    const outcome = await run(
      { changes: ["x"], edit: { ticket: "ABC-123" } },
      {},
      await team("feature/{ticket}-{workset}"),
    );
    expect((await written("x"))?.deliveries).toEqual([
      { repository: APP, branch: "feature/ABC-123-x" },
    ]);
    expect(results(outcome)[0].diagnostics).toEqual([]);
  });

  test("an invalid template applies the default and is reported", async () => {
    const [result] = results(
      await run({ changes: ["x"] }, {}, await team("feature/{user}-{workset}")),
    );
    expect(result.defaultBranch).toBe("workset/x");
    expect(result.diagnostics.join()).toContain("unknown placeholder {user}");
  });
});
