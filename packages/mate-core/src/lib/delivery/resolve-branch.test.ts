import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { git, initBareRepo } from "../../../test/git-checkouts";
import {
  unlinkedRecord,
  upsertDelivery,
  writeDeliveryRecord,
  type DeliveryRecord,
  type MergeState,
} from "./record";
import {
  deliveryCheckout,
  probeMerge,
  type CheckoutRunner,
  type DeliveryCheckout,
  type MergeProbeResult,
} from "./checkout";
import type { Containment, MergeGit, PatchMatch } from "./merge-git";
import { newBranchBase, resolveDeliveryBranch, worktreeAddArgs } from "./resolve-branch";
import { writeWorkflowBranch } from "../../../test/workflow-branch";
import { WORKFLOW_BRANCH_VERSION } from "../workflow/declaration";
import { createOutcome } from "../workset/record";
import { writeCompanionSettings } from "../../../test/companion-settings";

const WEB = "acme/web";
let companion: string;

const changeDir = (name: string) => path.join(companion, "openspec", "changes", name);

async function record(
  change: string,
  edit: { branch?: string; direct?: boolean; merge?: MergeState },
) {
  let next: DeliveryRecord = unlinkedRecord(change);
  if (edit.branch) {
    next = upsertDelivery(next, WEB, { branch: edit.branch, direct: edit.direct ?? false });
  }
  if (edit.merge) {
    next = upsertDelivery(next, WEB, {
      merge: { state: edit.merge, source: "git", checkedAt: "2026-11-05T00:00:00.000Z" },
    });
  }
  await writeDeliveryRecord(changeDir(change), next);
}

async function dependsOn(change: string, dependencies: string[]): Promise<void> {
  await fs.writeFile(
    path.join(changeDir(change), "proposal.md"),
    `---\nchange: ${change}\ndependsOn: ${JSON.stringify(dependencies)}\n---\n`,
  );
}

async function workset(id: string, changes: string[], ticket?: string): Promise<void> {
  await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate/scratchpad", `${id}.yaml`),
    `id: ${id}\nrepositories: [${WEB}]\nchanges: ${JSON.stringify(changes)}\n${ticket ? `ticket: ${ticket}\n` : ""}`,
  );
}

async function branchTemplate(template: string, kinds?: string[]): Promise<void> {
  const config = path.join(companion, ".mate", "config");
  await fs.mkdir(config, { recursive: true });
  if (!kinds) {
    await fs.writeFile(
      path.join(config, "framework.yaml"),
      `type: companion\ncapabilities:\n  - name: openspec\n    branchTemplate: ${JSON.stringify(template)}\n`,
    );
    return;
  }
  await fs.writeFile(
    path.join(config, "framework.yaml"),
    "type: companion\ncapabilities:\n  - name: openspec\n",
  );
  writeWorkflowBranch(companion, { template, kinds });
}

const checkoutWith = (
  branches: string[],
  overrides: Partial<DeliveryCheckout> = {},
): DeliveryCheckout => {
  const refs = branches.map((branch) =>
    branch.startsWith("origin/") ? `refs/remotes/${branch}` : `refs/heads/${branch}`,
  );
  return {
    hasRef: async (ref) => refs.includes(ref),
    listRefs: async (prefixes) => refs.filter((ref) => prefixes.some((p) => ref.startsWith(p))),
    defaultBranch: async () => "main",
    mergeProbe: async () => null,
    ...overrides,
  };
};

const existing = (...branches: string[]) => checkoutWith(branches);

const holding = (refs: string[], overrides: Partial<DeliveryCheckout> = {}) =>
  checkoutWith(
    refs.map((ref) => ref.replace(/^refs\/(heads|remotes)\//, "")),
    overrides,
  );

const resolve = (worksetId: string, checkout: DeliveryCheckout | null, ticket?: string) =>
  resolveDeliveryBranch(
    checkout,
    { companionPath: companion, repository: WEB, worksetId },
    ticket ? { ticket } : {},
  );

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "resolve-branch-"));
  await writeCompanionSettings(companion);
  for (const change of ["acme-fix", "acme-a", "acme-b", "acme-api", "acme-ui", "acme-worker"]) {
    await fs.mkdir(changeDir(change), { recursive: true });
  }
});

afterEach(async () => {
  await fs.rm(companion, { recursive: true, force: true });
});

describe("resolveDeliveryBranch", () => {
  test("computes workset/<id> without records or branches", async () => {
    expect(await resolve("acme-fix", existing())).toEqual({
      worksetId: "acme-fix",
      branch: "workset/acme-fix",
      source: "new",
      inheritedFrom: [],
      diagnostics: [],
    });
  });

  test("a given ticket names the computed branch", async () => {
    expect(await resolve("acme-fix", existing(), "ABC-123")).toMatchObject({
      branch: "workset/ABC-123-acme-fix",
      diagnostics: [],
    });
  });

  test("a recorded branch wins for every caller", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-a", { branch: "feature/acme" });
    const resolution = await resolve(
      "acme-login",
      existing("workset/ABC-123-acme-login"),
      "ABC-123",
    );
    expect(resolution.branch).toBe("feature/acme");
  });

  test("differing recorded branches resolve to none", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-a", { branch: "feature/acme" });
    await record("acme-b", { branch: "workset/acme-login" });
    const resolution = await resolve("acme-login", existing());
    expect(resolution.branch).toBeNull();
    expect(resolution.diagnostics.join()).toContain("feature/acme, workset/acme-login");
  });

  test("a direct delivery is not the Workset's branch", async () => {
    await record("acme-fix", { branch: "main", direct: true });
    expect((await resolve("acme-fix", existing())).branch).toBe("workset/acme-fix");
  });

  test("a given ticket names its own branch over an existing plain one", async () => {
    const resolution = await resolve("acme-fix", existing("workset/acme-fix"), "ABC-123");
    expect(resolution).toMatchObject({ branch: "workset/ABC-123-acme-fix", source: "new" });
    expect(resolution.diagnostics.join()).toContain("Existing workset/acme-fix is not used");
  });

  test("a different ticket on a recorded ticket branch names the rename", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-a", { branch: "workset/abc-1-acme-login" });
    const resolution = await resolve("acme-login", existing(), "ABC-2");
    expect(resolution.branch).toBe("workset/abc-1-acme-login");
    expect(resolution.diagnostics.join()).toContain(
      "run `git branch -m workset/abc-1-acme-login workset/ABC-2-acme-login`, then `mate artifact link acme-a acme-b --repository acme/web --branch workset/ABC-2-acme-login`",
    );
    const same = await resolve("acme-login", existing(), "ABC-1");
    expect(same.diagnostics.join()).not.toContain("git branch -m");
  });

  test("a given ticket keeps a recorded branch and says so", async () => {
    await record("acme-fix", { branch: "workset/acme-fix" });
    const resolution = await resolve("acme-fix", existing("workset/acme-fix"), "ABC-123");
    expect(resolution.branch).toBe("workset/acme-fix");
    expect(resolution.diagnostics.join()).toContain("Ticket ABC-123 does not name the branch");
  });

  test("an existing ticketed branch comes before the plain one", async () => {
    const resolution = await resolve(
      "acme-fix",
      existing("workset/acme-fix", "workset/ABC-123-acme-fix"),
      "ABC-123",
    );
    expect(resolution.branch).toBe("workset/ABC-123-acme-fix");
  });

  test("an existing underscore-ticket branch is reused without a ticket", async () => {
    const resolution = await resolve("acme-login", existing("workset/ACME_X-123-acme-login"));
    expect(resolution).toMatchObject({ branch: "workset/ACME_X-123-acme-login", source: "local" });
  });

  test("changes without a branch do not conflict with a ticketed one", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-a", { branch: "workset/ABC-123-acme-login" });
    const resolution = await resolve("acme-login", existing());
    expect(resolution).toMatchObject({ branch: "workset/ABC-123-acme-login", diagnostics: [] });
  });

  test("a canary ticket in a record names nothing", async () => {
    await fs.writeFile(
      path.join(changeDir("acme-fix"), "delivery.yaml"),
      "version: 1\nchange: acme-fix\nticket: ABC-123\ndeliveries: []\n",
    );
    expect((await resolve("acme-fix", existing())).branch).toBe("workset/acme-fix");
  });

  test("an identity collision resolves to none", async () => {
    await workset("acme-fix", ["acme-a"]);
    const resolution = await resolve("acme-fix", existing());
    expect(resolution.branch).toBeNull();
    expect(resolution.diagnostics.join()).toContain("collide");
  });

  test("an invalid Workset record resolves to none", async () => {
    await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
    await fs.writeFile(path.join(companion, ".mate/scratchpad", "acme-bad.yaml"), "id: wrong\n");
    const resolution = await resolve("acme-fix", existing());
    expect(resolution.branch).toBeNull();
    expect(resolution.diagnostics.join()).toContain("acme-bad.yaml");
  });

  test("without a checkout the computed name is used", async () => {
    expect((await resolve("acme-fix", null, "ABC-123")).branch).toBe("workset/ABC-123-acme-fix");
  });

  test("source reports a local branch before origin, then remote-only", async () => {
    expect(
      await resolve("acme-fix", existing("workset/acme-fix", "origin/workset/acme-fix")),
    ).toMatchObject({ branch: "workset/acme-fix", source: "local" });
    expect(await resolve("acme-fix", existing("origin/workset/acme-fix"))).toMatchObject({
      branch: "workset/acme-fix",
      source: "remote",
    });
  });

  test("a remote-only plain branch does not take a given ticket's place", async () => {
    expect(await resolve("acme-fix", existing("origin/workset/acme-fix"), "ABC-123")).toMatchObject(
      { branch: "workset/ABC-123-acme-fix", source: "new" },
    );
  });

  test("a recorded branch reports where it lives", async () => {
    await record("acme-fix", { branch: "feature/acme" });
    expect(await resolve("acme-fix", existing("origin/feature/acme"))).toMatchObject({
      branch: "feature/acme",
      source: "remote",
    });
  });

  test("without a checkout the source is unknown", async () => {
    expect((await resolve("acme-fix", null)).source).toBeNull();
  });

  test("a change and its Workset id resolve alike", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-b", { branch: "workset/ABC-123-acme-login" });
    const byChange = await resolveDeliveryBranch(existing(), {
      companionPath: companion,
      repository: WEB,
      change: "acme-a",
    });
    expect(byChange).toEqual(await resolve("acme-login", existing()));
    expect(byChange.branch).toBe("workset/ABC-123-acme-login");
  });
});

describe("ticket branches found by name", () => {
  const find = (...refs: string[]) => resolve("acme-fix", holding(refs));

  test("without a ticket the single ticket branch is found", async () => {
    expect(await find("refs/remotes/origin/workset/ABC-7-acme-fix")).toMatchObject({
      branch: "workset/ABC-7-acme-fix",
      source: "remote",
      diagnostics: [],
    });
  });

  test("a lower-case key is used with a warning", async () => {
    const resolution = await find("refs/remotes/origin/workset/abc-7-acme-fix");
    expect(resolution).toMatchObject({ branch: "workset/abc-7-acme-fix", source: "remote" });
    expect(resolution.diagnostics.join()).toContain(
      "may be the branch of another Workset abc-7-acme-fix",
    );
  });

  test("an existing plain branch comes first", async () => {
    expect(
      (await find("refs/heads/workset/acme-fix", "refs/heads/workset/ABC-7-acme-fix")).branch,
    ).toBe("workset/acme-fix");
  });

  test("several ticket branches resolve to none", async () => {
    const resolution = await find(
      "refs/heads/workset/ABC-7-acme-fix",
      "refs/remotes/origin/workset/ABC-8-acme-fix",
    );
    expect(resolution.branch).toBeNull();
    expect(resolution.diagnostics.join()).toContain(
      "several ticket branches (workset/ABC-7-acme-fix, workset/ABC-8-acme-fix)",
    );
  });

  test("another Workset's branch is not a ticket branch", async () => {
    expect((await find("refs/heads/workset/ABC-7-old-acme-fix")).branch).toBe("workset/acme-fix");
  });
});

describe("a team branch template", () => {
  const find = async (template: string, refs: string[], ticket?: string) => {
    await branchTemplate(template);
    return resolve("acme-fix", holding(refs), ticket);
  };

  test("names a new branch with and without a ticket", async () => {
    expect(await find("feature/{ticket}-{workset}", [], "ABC-123")).toMatchObject({
      branch: "feature/ABC-123-acme-fix",
      source: "new",
      diagnostics: [],
    });
    expect((await find("feature/{ticket}/{workset}", [])).branch).toBe("feature/acme-fix");
    expect((await find("feature/{workset}", [], "ABC-123")).branch).toBe("feature/acme-fix");
  });

  test("finds a ticket branch again without the ticket", async () => {
    expect(
      await find("feature/{ticket}/{workset}", ["refs/heads/feature/ABC-123/acme-fix"]),
    ).toMatchObject({ branch: "feature/ABC-123/acme-fix", source: "local", diagnostics: [] });
  });

  test("falls back to a branch made under the default template", async () => {
    const plain = await find("feature/{ticket}-{workset}", ["refs/heads/workset/acme-fix"]);
    expect(plain.branch).toBe("workset/acme-fix");
    expect(plain.diagnostics.join()).toContain("follows the default template");
    const ticketed = await find("feature/{ticket}-{workset}", [
      "refs/remotes/origin/workset/ABC-7-acme-fix",
    ]);
    expect(ticketed).toMatchObject({ branch: "workset/ABC-7-acme-fix", source: "remote" });
  });

  test("a branch under the template wins over one under the default", async () => {
    const resolution = await find("feature/{ticket}-{workset}", [
      "refs/heads/workset/acme-fix",
      "refs/heads/feature/ABC-1-acme-fix",
    ]);
    expect(resolution).toMatchObject({ branch: "feature/ABC-1-acme-fix", diagnostics: [] });
  });

  test("a recorded branch is kept after the template changes", async () => {
    await record("acme-fix", { branch: "workset/acme-fix" });
    expect((await find("feature/{ticket}-{workset}", [])).branch).toBe("workset/acme-fix");
  });

  test("an explicit ticket finds its branch under the default template", async () => {
    const resolution = await find(
      "feature/{ticket}-{workset}",
      ["refs/heads/workset/ABC-1-acme-fix"],
      "ABC-1",
    );
    expect(resolution).toMatchObject({ branch: "workset/ABC-1-acme-fix", source: "local" });
    expect(resolution.diagnostics).toHaveLength(1);
    expect(resolution.diagnostics[0]).toContain("follows the default template");
  });

  test("an explicit ticket reports a plain branch under the default template", async () => {
    const resolution = await find(
      "feature/{ticket}-{workset}",
      ["refs/heads/workset/acme-fix"],
      "ABC-1",
    );
    expect(resolution.branch).toBe("feature/ABC-1-acme-fix");
    expect(resolution.diagnostics.join()).toContain("Existing workset/acme-fix is not used");
  });

  test("a ticket the template has no place for is reported", async () => {
    const resolution = await find("feature/{workset}", [], "ABC-123");
    expect(resolution.branch).toBe("feature/acme-fix");
    expect(resolution.diagnostics.join()).toContain("has no {ticket}");
  });

  test("a recorded default-template branch gets the rename hint", async () => {
    await record("acme-fix", { branch: "workset/ABC-1-acme-fix" });
    const resolution = await find("feature/{ticket}-{workset}", [], "XYZ-2");
    expect(resolution.branch).toBe("workset/ABC-1-acme-fix");
    expect(resolution.diagnostics.join()).toContain(
      "git branch -m workset/ABC-1-acme-fix feature/XYZ-2-acme-fix",
    );
  });

  test("a template without {ticket} gives no rename hint", async () => {
    await record("acme-fix", { branch: "workset/ABC-1-acme-fix" });
    const resolution = await find("feature/{workset}", [], "XYZ-2");
    expect(resolution.branch).toBe("workset/ABC-1-acme-fix");
    expect(resolution.diagnostics.join()).toContain("has no {ticket}");
    expect(resolution.diagnostics.join()).not.toContain("git branch -m");
  });

  test("a template without {ticket} lists no refs", async () => {
    let listedCount = 0;
    await branchTemplate("feature/{workset}");
    await resolve(
      "acme-fix",
      checkoutWith([], {
        listRefs: async () => {
          listedCount += 1;
          return [];
        },
      }),
    );
    expect(listedCount).toBe(1);
  });

  test("an invalid template applies the default and is named apart", async () => {
    await branchTemplate("feature/{user}-{workset}");
    const resolution = await resolve("acme-fix", existing());
    expect(resolution.branch).toBe("workset/acme-fix");
    expect(resolution.diagnostics).toEqual([]);
    expect(resolution.templateDiagnostic).toContain("unknown placeholder {user}");
  });
});

describe("a branch template with {kind}", () => {
  const KINDS = ["feature", "bugfix", "app"];
  const find = async (refs: string[], options: { ticket?: string; kind?: string } = {}) => {
    await branchTemplate("{kind}/{ticket}-{workset}", KINDS);
    return resolveDeliveryBranch(
      holding(refs),
      { companionPath: companion, repository: WEB, worksetId: "acme-fix" },
      options,
    );
  };

  test("a new branch takes the given kind, else the default", async () => {
    expect(await find([])).toMatchObject({
      branch: "feature/acme-fix",
      source: "new",
    });
    expect(await find([], { kind: "bugfix", ticket: "ABC-123" })).toMatchObject({
      branch: "bugfix/ABC-123-acme-fix",
      source: "new",
      diagnostics: [],
    });
  });

  test("an unlisted kind leaves none", async () => {
    expect(await find(["refs/heads/feature/acme-fix"], { kind: "Hotfix" })).toMatchObject({
      branch: null,
      source: null,
      diagnostics: ["Unknown kind Hotfix; the branch template's kinds are feature, bugfix, app."],
    });
  });

  test("an existing branch of another kind is found", async () => {
    expect(await find(["refs/heads/bugfix/ABC-123-acme-fix"])).toMatchObject({
      branch: "bugfix/ABC-123-acme-fix",
      source: "local",
      diagnostics: [],
    });
    expect(await find(["refs/remotes/origin/app/acme-fix"])).toMatchObject({
      branch: "app/acme-fix",
      source: "remote",
    });
  });

  test("an explicit ticket finds its branch under another kind", async () => {
    expect(await find(["refs/heads/bugfix/ABC-123-acme-fix"], { ticket: "ABC-123" })).toMatchObject(
      { branch: "bugfix/ABC-123-acme-fix", diagnostics: [] },
    );
  });

  test("branches under several kinds leave none", async () => {
    const resolution = await find(["refs/heads/feature/acme-fix", "refs/heads/bugfix/acme-fix"]);
    expect(resolution.branch).toBe(null);
    expect(resolution.diagnostics.join()).toContain("feature/acme-fix, bugfix/acme-fix");
    const ticketed = await find([
      "refs/heads/feature/ABC-1-acme-fix",
      "refs/heads/bugfix/ABC-2-acme-fix",
    ]);
    expect(ticketed.branch).toBe(null);
    expect(ticketed.diagnostics.join()).toContain("bugfix/ABC-2-acme-fix, feature/ABC-1-acme-fix");
    const mixed = await find(["refs/heads/feature/acme-fix", "refs/heads/bugfix/ABC-1-acme-fix"]);
    expect(mixed.branch).toBe(null);
    expect(mixed.diagnostics.join()).toContain("feature/acme-fix, bugfix/ABC-1-acme-fix");
  });

  test("a plain and a ticket branch under one kind resolve to the plain one", async () => {
    expect(
      await find(["refs/heads/feature/acme-fix", "refs/heads/feature/ABC-1-acme-fix"]),
    ).toMatchObject({ branch: "feature/acme-fix", diagnostics: [] });
  });

  test("a given kind narrows the search and names the new branch", async () => {
    expect(await find(["refs/heads/bugfix/acme-fix"], { kind: "bugfix" })).toMatchObject({
      branch: "bugfix/acme-fix",
      source: "local",
      diagnostics: [],
    });
    expect(await find([], { kind: "bugfix" })).toMatchObject({
      branch: "bugfix/acme-fix",
      source: "new",
      diagnostics: [],
    });
  });

  test("a given kind leaves none while a branch under another kind exists", async () => {
    const plain = await find(["refs/heads/feature/acme-fix"], { kind: "bugfix" });
    expect(plain).toMatchObject({ branch: null, source: null });
    expect(plain.diagnostics).toEqual([
      "Workset acme-fix already has feature/acme-fix under another kind; to change its kind before it is pushed, run `git branch -m feature/acme-fix bugfix/acme-fix`, else record the branch to deliver with `mate artifact link acme-fix --repository acme/web --branch <branch>`.",
    ]);
    const ticketed = await find(["refs/remotes/origin/app/ABC-1-acme-fix"], {
      kind: "bugfix",
      ticket: "ABC-1",
    });
    expect(ticketed.branch).toBe(null);
    expect(ticketed.diagnostics.join()).toContain("already has app/ABC-1-acme-fix");
    expect(ticketed.diagnostics.join()).not.toContain("git branch -m");
    const unrecorded = await find(["refs/heads/feature/ABC-1-acme-fix"], { kind: "bugfix" });
    expect(unrecorded.branch).toBe(null);
    expect(unrecorded.diagnostics.join()).toContain(
      "git branch -m feature/ABC-1-acme-fix bugfix/ABC-1-acme-fix",
    );
  });

  test("the rival remedy renames only what clears the refusal", async () => {
    const retitled = await find(["refs/heads/feature/OLD-1-acme-fix"], {
      kind: "bugfix",
      ticket: "NEW-2",
    });
    expect(retitled.diagnostics.join()).toContain(
      "git branch -m feature/OLD-1-acme-fix bugfix/NEW-2-acme-fix",
    );
    const pushed = await find(
      ["refs/heads/feature/acme-fix", "refs/remotes/origin/feature/acme-fix"],
      { kind: "bugfix" },
    );
    expect(pushed.diagnostics.join()).not.toContain("git branch -m");
    const two = await find(["refs/heads/feature/acme-fix", "refs/heads/app/acme-fix"], {
      kind: "bugfix",
    });
    expect(two.diagnostics).toEqual([
      "Workset acme-fix already has feature/acme-fix, app/acme-fix under another kind; record the branch to deliver with `mate artifact link acme-fix --repository acme/web --branch <branch>`.",
    ]);
  });

  test("a refusal names no unused branch", async () => {
    const resolution = await find(["refs/heads/workset/acme-fix", "refs/heads/feature/acme-fix"], {
      kind: "bugfix",
    });
    expect(resolution.branch).toBe(null);
    expect(resolution.diagnostics.join()).not.toContain("is not used");
  });

  test("an explicit ticket keeps the existing branch's kind", async () => {
    const resolution = await find(["refs/heads/bugfix/acme-fix"], { ticket: "ABC-1" });
    expect(resolution).toMatchObject({ branch: "bugfix/ABC-1-acme-fix", source: "new" });
    expect(resolution.diagnostics.join()).toContain(
      "Existing bugfix/acme-fix is not used: ticket ABC-1 names bugfix/ABC-1-acme-fix",
    );
  });

  test("an explicit ticket leaves none while branches exist under several kinds", async () => {
    const mixed = await find(["refs/heads/bugfix/acme-fix", "refs/heads/app/acme-fix"], {
      ticket: "ABC-1",
    });
    expect(mixed).toMatchObject({ branch: null, source: null });
    expect(mixed.diagnostics.join()).toContain(
      "has branches under several kinds (bugfix/acme-fix, app/acme-fix)",
    );
  });

  test("a record's ticket branch leaves none while a branch exists under another kind", async () => {
    await workset("acme-login", [], "ABC-1");
    await branchTemplate("{kind}/{ticket}-{workset}", KINDS);
    const refs = ["refs/heads/bugfix/acme-login", "refs/heads/feature/ABC-1-acme-login"];
    const login = (kind?: string) =>
      resolveDeliveryBranch(
        holding(refs),
        { companionPath: companion, repository: WEB, worksetId: "acme-login" },
        kind ? { kind } : {},
      );
    const resolution = await login();
    expect(resolution).toMatchObject({ branch: null, source: null });
    expect(resolution.diagnostics.join()).toContain(
      "has branches under several kinds (bugfix/acme-login, feature/ABC-1-acme-login)",
    );
    expect((await login("feature")).branch).toBe("feature/ABC-1-acme-login");
  });

  test("a given kind skips the default template's branch and names it", async () => {
    const resolution = await find(["refs/heads/workset/acme-fix"], { kind: "bugfix" });
    expect(resolution).toMatchObject({ branch: "bugfix/acme-fix", source: "new" });
    expect(resolution.diagnostics).toEqual([
      "Existing workset/acme-fix is not used: kind bugfix names bugfix/acme-fix; to keep it, run `mate artifact link acme-fix --repository acme/web --branch workset/acme-fix`.",
    ]);
    const ticketed = await find(["refs/heads/workset/ABC-1-acme-fix"], {
      kind: "bugfix",
      ticket: "ABC-1",
    });
    expect(ticketed.branch).toBe("bugfix/ABC-1-acme-fix");
    expect(ticketed.diagnostics.join()).toContain("Existing workset/ABC-1-acme-fix is not used");
  });

  test("without a kind the default template's branch still resolves", async () => {
    const resolution = await find(["refs/heads/workset/acme-fix"]);
    expect(resolution.branch).toBe("workset/acme-fix");
    expect(resolution.diagnostics.join()).toContain("follows the default template");
  });

  test("a branch under the replaced capability template is still found", async () => {
    const config = path.join(companion, ".mate", "config");
    await fs.mkdir(config, { recursive: true });
    await fs.writeFile(
      path.join(config, "framework.yaml"),
      'type: companion\ncapabilities:\n  - name: openspec\n    branchTemplate: "team/{workset}"\n',
    );
    writeWorkflowBranch(companion, { template: "{kind}/{workset}", kinds: KINDS });
    const resolve = (kind?: string) =>
      resolveDeliveryBranch(
        holding(["refs/heads/team/acme-fix"]),
        { companionPath: companion, repository: WEB, worksetId: "acme-fix" },
        kind ? { kind } : {},
      );
    expect(await resolve()).toMatchObject({ branch: "team/acme-fix", source: "local" });
    const kinded = await resolve("bugfix");
    expect(kinded.branch).toBe("bugfix/acme-fix");
    expect(kinded.diagnostics.join()).toContain("Existing team/acme-fix is not used");
  });

  test("a new branch takes the kind the Workset records in another repository", async () => {
    await writeDeliveryRecord(
      changeDir("acme-fix"),
      upsertDelivery(unlinkedRecord("acme-fix"), "acme/api", {
        branch: "bugfix/acme-fix",
        direct: false,
      }),
    );
    expect(await find([])).toMatchObject({ branch: "bugfix/acme-fix", source: "new" });
  });

  test("a recorded ticket branch under another kind still carries the ticket", async () => {
    await record("acme-fix", { branch: "feature/ABC-1-acme-fix" });
    const resolution = await find([], { kind: "bugfix", ticket: "ABC-1" });
    expect(resolution.diagnostics).toEqual([
      "Kind bugfix does not name the branch: feature/ABC-1-acme-fix already delivers Workset acme-fix.",
    ]);
  });

  test("a recorded branch keeps its kind", async () => {
    await record("acme-fix", { branch: "feature/acme-fix" });
    const resolution = await find([], { kind: "bugfix" });
    expect(resolution.branch).toBe("feature/acme-fix");
    expect(resolution.diagnostics.join()).toContain("Kind bugfix does not name the branch");
  });

  test("the rename hint keeps the recorded branch's kind", async () => {
    await record("acme-fix", { branch: "bugfix/ABC-1-acme-fix" });
    const resolution = await find([], { ticket: "XYZ-2" });
    expect(resolution.diagnostics.join()).toContain(
      "git branch -m bugfix/ABC-1-acme-fix bugfix/XYZ-2-acme-fix",
    );
  });

  test("refs are listed in one call across kinds", async () => {
    const listed: string[][] = [];
    await branchTemplate("{kind}/{ticket}-{workset}", KINDS);
    await resolveDeliveryBranch(
      checkoutWith([], {
        listRefs: async (prefixes) => {
          listed.push(prefixes);
          return [];
        },
      }),
      { companionPath: companion, repository: WEB, worksetId: "acme-fix" },
    );
    expect(listed).toHaveLength(2);
    expect(listed[0]).toEqual([
      "refs/heads/feature/",
      "refs/remotes/origin/feature/",
      "refs/heads/bugfix/",
      "refs/remotes/origin/bugfix/",
      "refs/heads/app/",
      "refs/remotes/origin/app/",
    ]);
  });

  test("a kind the template has no place for is reported", async () => {
    await branchTemplate("feature/{workset}");
    const resolution = await resolveDeliveryBranch(
      existing(),
      { companionPath: companion, repository: WEB, worksetId: "acme-fix" },
      { kind: "bugfix" },
    );
    expect(resolution.branch).toBe("feature/acme-fix");
    expect(resolution.diagnostics.join()).toContain("has no {kind}");
  });
});

describe("an id that reads as a ticket key", () => {
  const OTHER = "refs/heads/bugfix/oauth-2-login";
  const login = async (refs: string[], options: { ticket?: string; kind?: string } = {}) => {
    await branchTemplate("{kind}/{ticket}-{workset}", ["feature", "bugfix"]);
    return resolveDeliveryBranch(
      holding(refs),
      { companionPath: companion, repository: WEB, worksetId: "login" },
      options,
    );
  };
  const known = {
    Workset: () => workset("oauth-2-login", []),
    change: () => fs.mkdir(changeDir("oauth-2-login"), { recursive: true }),
    "archived change": () =>
      fs.mkdir(changeDir("archive/2026-11-05-oauth-2-login"), { recursive: true }),
  };

  for (const [what, create] of Object.entries(known)) {
    test(`another ${what}'s branch is not this Workset's`, async () => {
      await create();
      expect(await login([OTHER])).toMatchObject({ branch: "feature/login", source: "new" });
      expect(await login([OTHER], { kind: "feature" })).toMatchObject({
        branch: "feature/login",
        diagnostics: [],
      });
      expect(await login([OTHER], { ticket: "ABC-1" })).toMatchObject({
        branch: "feature/ABC-1-login",
        diagnostics: [],
      });
      expect(await login([OTHER, "refs/heads/feature/login"])).toMatchObject({
        branch: "feature/login",
        source: "local",
        diagnostics: [],
      });
    });
  }

  test("of an unknown id neither rivals nor refuses, but is named", async () => {
    expect(await login([OTHER, "refs/heads/feature/login"])).toMatchObject({
      branch: "feature/login",
      diagnostics: [],
    });
    expect((await login([OTHER, "refs/heads/feature/ABC-1-login"])).branch).toBe(
      "feature/ABC-1-login",
    );
    for (const options of [{ kind: "feature" }, { ticket: "ABC-1" }]) {
      const resolution = await login([OTHER], options);
      expect(resolution).toMatchObject({ source: "new" });
      expect(resolution.branch).toStartWith("feature/");
      expect(resolution.diagnostics.join()).toContain("Existing bugfix/oauth-2-login is not used");
      expect(resolution.diagnostics.join()).not.toContain("git branch -m");
    }
  });

  test("a lower-case branch with the given ticket still rivals", async () => {
    const resolution = await login(["refs/heads/bugfix/abc-1-login"], {
      kind: "feature",
      ticket: "ABC-1",
    });
    expect(resolution.branch).toBeNull();
    expect(resolution.diagnostics.join()).toContain("already has bugfix/abc-1-login");
  });
});

describe("a branch another change records", () => {
  const login = (checkout: DeliveryCheckout, options = {}) =>
    resolveDeliveryBranch(
      checkout,
      { companionPath: companion, repository: WEB, worksetId: "login" },
      options,
    );

  test("is not taken for a Workset without a record", async () => {
    await branchTemplate("feature/{ticket}-{workset}");
    await record("acme-a", { branch: "feature/login" });
    const refused = await login(existing("feature/login"));
    expect(refused).toMatchObject({ branch: null, source: null });
    expect(refused.diagnostics.join()).toContain("feature/login already delivers change acme-a");
    expect(await login(existing("feature/login"), { ticket: "ABC-1" })).toMatchObject({
      branch: "feature/ABC-1-login",
      source: "new",
    });
  });

  test.each([
    ["workset/{ticket}-{workset}", "workset/login"],
    ["feature/{ticket}-{workset}", "feature/login"],
  ])("under %s is the recorded Workset's whose id it holds", async (template, branch) => {
    await branchTemplate(template);
    await record("acme-a", { branch });
    for (const changes of [[], ["acme-a"]]) {
      await workset("login", changes);
      expect(await login(existing(branch))).toMatchObject({
        branch,
        source: "local",
        diagnostics: [],
      });
    }
  });

  test("is not taken when another Workset lists the change", async () => {
    await branchTemplate("feature/{ticket}-{workset}");
    await workset("login", []);
    await workset("sso", ["acme-a"]);
    await record("acme-a", { branch: "feature/login" });
    expect((await login(existing("feature/login"))).branch).toBeNull();
  });

  test("is passed over for the Workset's own branch", async () => {
    await branchTemplate("{kind}/{ticket}-{workset}", ["feature", "bugfix"]);
    await record("acme-a", { branch: "feature/login" });
    expect(await login(existing("feature/login", "bugfix/login"))).toMatchObject({
      branch: "bugfix/login",
      source: "local",
      diagnostics: [],
    });
  });

  test("no longer blocks once its delivery is merged or dropped", async () => {
    await branchTemplate("feature/{ticket}-{workset}");
    await record("acme-a", { branch: "feature/login", merge: "merged" });
    expect(await login(existing("feature/login"))).toMatchObject({
      branch: "feature/login",
      diagnostics: [],
    });
    await record("acme-a", { branch: "feature/login", merge: "closed-unmerged" });
    expect(await login(existing("feature/login"))).toMatchObject({
      branch: "feature/login",
      diagnostics: [expect.stringContaining("delivered change acme-a, which was dropped")],
    });
  });
});

describe("a given ticket over other existing branches", () => {
  test("names the Workset's branch with another ticket", async () => {
    await branchTemplate("feature/{ticket}-{workset}");
    for (const old of ["feature/OLD-1-acme-fix", "workset/OLD-1-acme-fix"]) {
      const resolution = await resolve("acme-fix", existing(old), "ABC-123");
      expect(resolution).toMatchObject({ branch: "feature/ABC-123-acme-fix", source: "new" });
      expect(resolution.diagnostics).toEqual([
        `Existing ${old} is not used: ticket ABC-123 names feature/ABC-123-acme-fix; to keep it, run \`mate artifact link acme-fix --repository acme/web --branch ${old}\`.`,
      ]);
    }
  });

  test("a replaced template without {ticket} does not carry it", async () => {
    await branchTemplate("team/{workset}");
    writeWorkflowBranch(companion, { template: "feature/{ticket}-{workset}" });
    const resolution = await resolve("acme-fix", existing("team/acme-fix"), "ABC-123");
    expect(resolution).toMatchObject({ branch: "feature/ABC-123-acme-fix", source: "new" });
    expect(resolution.diagnostics.join()).toContain("Existing team/acme-fix is not used");
    expect((await resolve("acme-fix", existing("team/acme-fix"))).branch).toBe("team/acme-fix");

    await workset("acme-login", [], "ABC-1");
    const recorded = await resolve("acme-login", existing("team/acme-login"));
    expect(recorded.branch).toBe("team/acme-login");
    expect(recorded.diagnostics.join()).toContain("Ticket ABC-1 does not name the branch");
    expect(
      (await resolve("acme-login", existing("team/acme-login", "feature/acme-login"))).branch,
    ).toBe("feature/acme-login");
  });
});

describe("probeMerge", () => {
  const HEAD = "a".repeat(40);
  const gitWith = (state: {
    onDefault?: boolean;
    firstParent?: boolean;
    containing?: Containment;
    match?: PatchMatch | null;
  }): MergeGit => ({
    isRepository: async () => true,
    originUrl: async () => null,
    tip: async () => HEAD,
    localTip: async () => null,
    remoteTip: async () => null,
    dirtyWorktree: async () => null,
    aheadOf: async () => false,
    hasCommit: async () => true,
    isAncestor: async () => state.onDefault ?? false,
    neverAdvanced: async () => null,
    onFirstParent: async () => state.firstParent ?? false,
    patchMatch: async () => state.match ?? null,
    supportsContainment: async () => state.containing !== "unknown",
    contains: async () => null,
    firstContaining: async () => state.containing ?? "none",
    lastFetchedAt: async () => null,
    fetch: async () => ({ ok: true }),
    pullRefs: async () => null,
    fetchPullHead: async () => null,
  });
  const probe = (state: Parameters<typeof gitWith>[0]) =>
    probeMerge(gitWith(state), "main", "workset/acme-api", undefined);

  test("a merge commit or a default-branch commit containing the head reads merged", async () => {
    expect(await probe({ onDefault: true, firstParent: false })).toBe("merged");
    expect(await probe({ containing: { commit: "b".repeat(40), committedAt: "t" } })).toBe(
      "merged",
    );
  });

  test("on Git without containment, a squash or rebase match reads squashed", async () => {
    for (const style of ["squash", "rebase"] as const) {
      expect(await probe({ containing: "unknown", match: { commit: HEAD, style } })).toBe(
        "squashed",
      );
    }
  });

  test("a head on the default branch's own line, or no match, reads open", async () => {
    expect(await probe({ onDefault: true, firstParent: true })).toBe("open");
    expect(await probe({})).toBe("open");
  });
});

describe("deliveryCheckout", () => {
  test("splits for-each-ref output and treats a failure as no refs", async () => {
    const listing = deliveryCheckout("/acme", async () => ({
      code: 0,
      stdout: "refs/heads/workset/a\nrefs/heads/workset/b\n",
      stderr: "",
    }));
    expect(await listing.listRefs(["refs/heads/workset/"])).toEqual([
      "refs/heads/workset/a",
      "refs/heads/workset/b",
    ]);
    const failing = deliveryCheckout("/acme", async () => ({ code: 1, stdout: "", stderr: "" }));
    expect(await failing.listRefs(["refs/heads/"])).toEqual([]);
    expect(await failing.defaultBranch()).toBe("main");
  });

  test("every query runs through the given runner", async () => {
    const calls: string[] = [];
    const run: CheckoutRunner = async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "symbolic-ref") return { code: 0, stdout: "origin/trunk\n", stderr: "" };
      if (args[0] === "for-each-ref") {
        return { code: 0, stdout: "refs/heads/workset/acme\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    const checkout = deliveryCheckout("/acme", run);
    expect(await checkout.hasRef("refs/heads/workset/acme")).toBe(false);
    expect(await checkout.listRefs(["refs/heads/workset/"])).toEqual(["refs/heads/workset/acme"]);
    expect(await checkout.defaultBranch()).toBe("trunk");
    expect(await checkout.mergeProbe("workset/acme", undefined)).toBe("open");
    expect(calls).toContain("rev-parse --verify --quiet refs/heads/workset/acme");
    expect(calls).toContain("for-each-ref --format=%(refname) refs/heads/workset/");
    expect(calls).toContain("rev-parse --verify --quiet refs/remotes/origin/workset/acme^{commit}");
  });
});

describe("Workset record ticket", () => {
  test("names the branch of a Workset without changes", async () => {
    await workset("acme-login", [], "ABC-123");
    expect((await resolve("acme-login", existing())).branch).toBe("workset/ABC-123-acme-login");
  });

  test("the caller's ticket wins", async () => {
    await workset("acme-login", [], "ABC-123");
    expect((await resolve("acme-login", existing(), "ABC-456")).branch).toBe(
      "workset/ABC-456-acme-login",
    );
  });

  test("a recorded or existing branch still wins", async () => {
    await workset("acme-login", ["acme-a"], "ABC-123");
    expect((await resolve("acme-login", existing("workset/acme-login"))).branch).toBe(
      "workset/acme-login",
    );
    await record("acme-a", { branch: "feature/acme" });
    expect((await resolve("acme-login", existing())).branch).toBe("feature/acme");
  });

  test("a changed record ticket keeps the branch the first one named", async () => {
    await workset("acme-login", [], "ABC-2");
    const resolution = await resolve(
      "acme-login",
      checkoutWith(["origin/workset/ABC-1-acme-login"], {
        listRefs: async () => ["refs/remotes/origin/workset/ABC-1-acme-login"],
      }),
    );
    expect(resolution).toMatchObject({ branch: "workset/ABC-1-acme-login", source: "remote" });
    expect(resolution.diagnostics.join()).toContain("Ticket ABC-2 does not name the branch");
  });

  test("link and worktree resolve the same name for a member change", async () => {
    await workset("acme-login", ["acme-a"], "ABC-123");
    const byChange = await resolveDeliveryBranch(existing(), {
      companionPath: companion,
      repository: WEB,
      change: "acme-a",
    });
    expect(byChange.branch).toBe("workset/ABC-123-acme-login");
  });
});

describe("a resolved branch already merged", () => {
  const probing = (branches: string[], answer: MergeProbeResult, calls: string[] = []) =>
    checkoutWith(branches, {
      mergeProbe: async (branch) => {
        calls.push(branch);
        return answer;
      },
    });

  test("a recorded branch is kept and named as merged", async () => {
    await workset("acme-login", ["acme-a", "acme-b"]);
    await record("acme-a", { branch: "workset/acme-login", merge: "merged" });
    const resolution = await resolve(
      "acme-login",
      probing(["workset/acme-login", "origin/workset/acme-login"], "merged"),
    );
    expect(resolution.branch).toBe("workset/acme-login");
    expect(resolution.diagnostics).toEqual([
      "workset/acme-login is already merged into origin/main; rebase it onto origin/main before continuing on it, or record a new branch with --branch.",
    ]);
  });

  test("an existing unrecorded branch is kept and named as merged", async () => {
    const resolution = await resolve("acme-fix", probing(["workset/acme-fix"], "merged"));
    expect(resolution).toMatchObject({ branch: "workset/acme-fix", source: "local" });
    expect(resolution.diagnostics.join()).toContain(
      "workset/acme-fix is already merged into origin/main",
    );
  });

  test("a squash-merged branch names a rebase", async () => {
    await record("acme-fix", { branch: "workset/acme-fix" });
    const resolution = await resolve("acme-fix", probing(["workset/acme-fix"], "squashed"));
    expect(resolution.branch).toBe("workset/acme-fix");
    expect(resolution.diagnostics).toEqual([
      "workset/acme-fix looks squash-merged into origin/main; rebase it onto origin/main before continuing on it, or record a new branch with --branch.",
    ]);
  });

  test("a branch squash-merged in Git gets a remedy that Git accepts", async () => {
    const root = path.join(companion, "git");
    await fs.mkdir(root);
    const clone = path.join(root, "acme");
    git(root, "clone", "-q", initBareRepo(root), clone);
    git(clone, "switch", "-q", "-c", "workset/acme-fix");
    await fs.writeFile(path.join(clone, "acme.txt"), "acme\n");
    git(clone, "add", "acme.txt");
    git(clone, "commit", "-q", "-m", "acme");
    git(clone, "switch", "-q", "main");
    git(clone, "merge", "-q", "--squash", "workset/acme-fix");
    git(clone, "commit", "-q", "-m", "squash acme");
    git(clone, "push", "-q", "origin", "main");

    const { diagnostics } = await resolve("acme-fix", deliveryCheckout(clone));
    expect(diagnostics.join()).toContain("rebase it onto origin/main");
    git(clone, "switch", "-q", "workset/acme-fix");
    expect(() => git(clone, "merge", "--ff-only", "origin/main")).toThrow();
    git(clone, "rebase", "-q", "origin/main");
    expect((await resolve("acme-fix", deliveryCheckout(clone))).diagnostics).toEqual([]);
  });

  test("an open branch adds no diagnostic", async () => {
    await record("acme-fix", { branch: "workset/acme-fix" });
    expect((await resolve("acme-fix", probing(["workset/acme-fix"], "open"))).diagnostics).toEqual(
      [],
    );
  });

  test("a branch that does not exist yet is not probed", async () => {
    await record("acme-fix", { branch: "workset/acme-fix" });
    const calls: string[] = [];
    expect((await resolve("acme-fix", probing([], "merged", calls))).diagnostics).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("an inherited branch is not probed again", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api", merge: "open" });
    const calls: string[] = [];
    const resolution = await resolve("acme-worker", probing(["workset/acme-api"], "merged", calls));
    expect(resolution).toMatchObject({ branch: "workset/acme-api", diagnostics: [] });
    expect(calls).toEqual([]);
  });
});

describe("dependsOn inheritance", () => {
  test("a later slice continues on its dependency's open branch", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/ABC-123-acme-api" });
    const resolution = await resolve("acme-worker", existing("workset/ABC-123-acme-api"));
    expect(resolution).toMatchObject({
      branch: "workset/ABC-123-acme-api",
      source: "local",
      inheritedFrom: ["acme-api"],
    });
  });

  test("a dependency never checked for a merge is inherited with a warning", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api" });
    const unchecked = await resolve("acme-worker", existing("workset/acme-api"));
    expect(unchecked.diagnostics.join()).toContain(
      "never checked; if it is merged, run `mate artifact link acme-api --refresh`",
    );
    await record("acme-api", { branch: "workset/acme-api", merge: "open" });
    expect((await resolve("acme-worker", existing("workset/acme-api"))).diagnostics).toEqual([]);
  });

  describe("a local merge probe for a dependency never checked", () => {
    const probing = (answer: MergeProbeResult, calls: string[] = []) =>
      resolve(
        "acme-worker",
        checkoutWith(["workset/acme-api"], {
          mergeProbe: async (branch) => {
            calls.push(branch);
            return answer;
          },
        }),
      );

    beforeEach(async () => {
      await dependsOn("acme-worker", ["acme-api"]);
      await record("acme-api", { branch: "workset/acme-api" });
    });

    test("an open branch is inherited without a diagnostic", async () => {
      expect(await probing("open")).toMatchObject({
        branch: "workset/acme-api",
        inheritedFrom: ["acme-api"],
        diagnostics: [],
      });
    });

    test("a merged branch is not inherited and is named", async () => {
      const resolution = await probing("merged");
      expect(resolution.branch).toBe("workset/acme-worker");
      expect(resolution.diagnostics.join()).toContain(
        "workset/acme-api of acme-api is merged into the default branch",
      );
    });

    test("a squash-merged branch is not inherited and names the way back", async () => {
      const resolution = await probing("squashed");
      expect(resolution.branch).toBe("workset/acme-worker");
      expect(resolution.diagnostics.join()).toContain(
        "looks squash-merged into the default branch; it is not inherited. If it is still open, run `mate artifact link acme-api --confirm-open`",
      );
    });

    test("a recorded merge state is not probed", async () => {
      await record("acme-api", { branch: "workset/acme-api", merge: "open" });
      const calls: string[] = [];
      expect((await probing("merged", calls)).branch).toBe("workset/acme-api");
      expect(calls).toEqual([]);
    });
  });

  test("its own recorded branch wins over the dependency's", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api" });
    await record("acme-worker", { branch: "feature/worker" });
    expect((await resolve("acme-worker", existing("workset/acme-api"))).branch).toBe(
      "feature/worker",
    );
  });

  test("a merged or dropped dependency is not inherited", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    for (const merge of ["merged", "closed-unmerged"] as const) {
      await record("acme-api", { branch: "workset/acme-api", merge });
      expect((await resolve("acme-worker", existing("workset/acme-api"))).branch).toBe(
        "workset/acme-worker",
      );
    }
  });

  test("an open merge state is inherited", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api", merge: "open" });
    expect((await resolve("acme-worker", existing("origin/workset/acme-api"))).branch).toBe(
      "workset/acme-api",
    );
  });

  test("a deleted dependency branch is not inherited", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api" });
    expect((await resolve("acme-worker", existing())).branch).toBe("workset/acme-worker");
  });

  test("without a checkout an unsettled dependency branch is inherited", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api" });
    expect((await resolve("acme-worker", null)).branch).toBe("workset/acme-api");
  });

  test("a direct dependency delivery is not inherited", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "main", direct: true });
    expect((await resolve("acme-worker", existing("main"))).branch).toBe("workset/acme-worker");
  });

  test("dependencies on different branches inherit none", async () => {
    await dependsOn("acme-worker", ["acme-api", "acme-ui"]);
    await record("acme-api", { branch: "workset/acme-api" });
    await record("acme-ui", { branch: "workset/acme-ui" });
    const resolution = await resolve(
      "acme-worker",
      existing("workset/acme-api", "workset/acme-ui"),
    );
    expect(resolution.branch).toBe("workset/acme-worker");
    expect(resolution.diagnostics.join()).toContain("workset/acme-api, workset/acme-ui");
  });

  test("dependencies sharing one branch are inherited", async () => {
    await dependsOn("acme-worker", ["acme-api", "acme-ui"]);
    await record("acme-api", { branch: "workset/acme-api" });
    await record("acme-ui", { branch: "workset/acme-api" });
    expect(await resolve("acme-worker", existing("workset/acme-api"))).toMatchObject({
      branch: "workset/acme-api",
      inheritedFrom: ["acme-api", "acme-ui"],
    });
  });

  test("an inherited branch is not renamed by a ticket", async () => {
    await dependsOn("acme-worker", ["acme-api"]);
    await record("acme-api", { branch: "workset/acme-api" });
    const resolution = await resolve("acme-worker", existing("workset/acme-api"), "ABC-123");
    expect(resolution.branch).toBe("workset/acme-api");
    expect(resolution.diagnostics.join()).toContain("Ticket ABC-123 does not name the branch");
  });
});

describe("worktreeAddArgs", () => {
  test("checks out, tracks, or starts the branch by source", () => {
    expect(worktreeAddArgs({ branch: "workset/acme", source: "local" }, "/wt")).toEqual([
      "worktree",
      "add",
      "--end-of-options",
      "/wt",
      "workset/acme",
    ]);
    expect(worktreeAddArgs({ branch: "workset/acme", source: "remote" }, "/wt")).toEqual([
      "worktree",
      "add",
      "--track",
      "-b",
      "workset/acme",
      "--end-of-options",
      "/wt",
      "origin/workset/acme",
    ]);
    expect(worktreeAddArgs({ branch: "workset/acme", source: "new" }, "/wt")).toEqual([
      "worktree",
      "add",
      "--no-track",
      "-b",
      "workset/acme",
      "--end-of-options",
      "/wt",
      "origin/HEAD",
    ]);
  });
});

describe("newBranchBase", () => {
  const refs =
    (...names: string[]) =>
    async (ref: string) =>
      names.some((name) => ref === `refs/remotes/origin/${name}`);

  test("origin/HEAD, else origin/main or origin/master, else HEAD", async () => {
    expect(await newBranchBase(refs("HEAD", "main"))).toBe("origin/HEAD");
    expect(await newBranchBase(refs("main"))).toBe("origin/main");
    expect(await newBranchBase(refs("master"))).toBe("origin/master");
    expect(await newBranchBase(refs())).toBe("HEAD");
  });

  test("a new branch starts from the given base", () => {
    expect(
      worktreeAddArgs({ branch: "workset/acme", source: "new" }, "/wt", "origin/main"),
    ).toEqual([
      "worktree",
      "add",
      "--no-track",
      "-b",
      "workset/acme",
      "--end-of-options",
      "/wt",
      "origin/main",
    ]);
  });
});

describe("changes of a declared artifact type, without OpenSpec", () => {
  const noteDir = (name: string) => path.join(companion, "notes", name);

  async function note(name: string, branch?: string, dependencies: string[] = []): Promise<void> {
    await fs.mkdir(noteDir(name), { recursive: true });
    await fs.writeFile(
      path.join(noteDir(name), "note.md"),
      `---\ndependsOn: ${JSON.stringify(dependencies)}\n---\n`,
    );
    const record = unlinkedRecord(name);
    if (branch) {
      await writeDeliveryRecord(
        noteDir(name),
        upsertDelivery(record, WEB, { branch, direct: false }),
      );
    }
  }

  async function declare(branch = ""): Promise<void> {
    const config = path.join(companion, ".mate", "config");
    await fs.mkdir(config, { recursive: true });
    await fs.writeFile(
      path.join(config, "framework.yaml"),
      `type: companion\nengines:\n  mate: ">=${WORKFLOW_BRANCH_VERSION}"\ncapabilities: []\n`,
    );
    await fs.writeFile(
      path.join(config, "workflow.yaml"),
      `version: 1
${branch}artifacts:
  acme-note:
    change: notes/{name}/
    archive: notes-history/{id}/
    published: [index.md]
    publish:
      apply: { run: "acme-note merge {change}" }
stages:
  - id: submit
    artifact: acme-note
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`,
    );
  }

  const ofChange = (change: string, checkout: DeliveryCheckout, options = {}) =>
    resolveDeliveryBranch(checkout, { companionPath: companion, repository: WEB, change }, options);

  test("a kind keeps the recorded branch", async () => {
    await declare('branch:\n  template: "{kind}/{workset}"\n  kinds: [feature, bugfix]\n');
    await note("acme-login", "team/custom");
    const result = await ofChange("acme-login", existing("team/custom"), { kind: "bugfix" });
    expect(result.branch).toBe("team/custom");
    expect(result.diagnostics.join()).toContain("Kind bugfix does not name the branch");
  });

  test("the branch of a dependsOn change is inherited", async () => {
    await declare();
    await note("acme-base", "team/base");
    await note("acme-login", undefined, ["acme-base"]);
    expect(await ofChange("acme-login", existing("team/base"))).toMatchObject({
      branch: "team/base",
      inheritedFrom: ["acme-base"],
    });
  });

  test("another active or archived change's branch is not taken", async () => {
    await declare();
    await note("login");
    await note("oauth-2-login");
    await fs.mkdir(path.join(companion, "notes-history", "2026-01-02-sso-3-login"), {
      recursive: true,
    });
    expect(
      await ofChange("login", existing("workset/oauth-2-login", "workset/sso-3-login")),
    ).toMatchObject({ branch: "workset/login", source: "new" });
  });

  test("a branch another change of the type records is not taken", async () => {
    await declare("branch:\n  template: feature/{workset}\n");
    await note("login");
    await note("acme-other", "feature/login");
    const refused = await ofChange("login", existing("feature/login"));
    expect(refused.branch).toBeNull();
    expect(refused.diagnostics.join()).toContain("already delivers change acme-other");
    expect((await createOutcome(companion, { text: "Login" }, [WEB])).id).toBe("login-2");
  });
});

describe("a Workset known only by its Delivery Branch", () => {
  const ofChange = (change: string, repository: string, checkout: DeliveryCheckout, options = {}) =>
    resolveDeliveryBranch(checkout, { companionPath: companion, repository, change }, options);

  test("a template branch names the Workset in further repositories", async () => {
    await branchTemplate("{kind}/{ticket}-{workset}", ["feature", "bugfix"]);
    for (const change of ["acme-a", "acme-b"]) await record(change, { branch: "bugfix/login" });
    expect(await ofChange("acme-b", "acme/api", existing("origin/bugfix/login"))).toMatchObject({
      worksetId: "login",
      branch: "bugfix/login",
      source: "remote",
    });
  });

  test.each([
    ["workset/login", "login"],
    ["feature/login", "acme-a"],
  ])("a ticket keeps recorded %s, of Workset %s", async (branch, worksetId) => {
    if (branch.startsWith("feature/")) await branchTemplate("feature/{ticket}-{workset}");
    await record("acme-a", { branch });
    const result = await ofChange("acme-a", WEB, existing(branch), { ticket: "ABC-2" });
    expect(result).toMatchObject({ worksetId, branch });
  });
});
