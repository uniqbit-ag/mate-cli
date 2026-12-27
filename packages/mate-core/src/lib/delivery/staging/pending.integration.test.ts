import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { git } from "../../../../test/git-checkouts";
import { makeProductRepo, productEnvironment, PRODUCT } from "../../../../test/product-repo";
import {
  changeLocally,
  makeStagingFixture,
  mergedYaml,
  type StagingFixture,
} from "../../../../test/staging-fixture";
import { researchType } from "../../../../test/research-type";
import type { DeliveryEnvironment } from "../environment";
import { discoverSubmitted } from "./pending";
import { submitGroups } from "./submit";

const TIMEOUT = 60_000;
const INBOX = "mate/inbox";
const fixtures: StagingFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function setup(): Promise<StagingFixture> {
  const fixture = await makeStagingFixture();
  fixtures.push(fixture);
  return fixture;
}

async function submit(fixture: StagingFixture, companion: string, name: string): Promise<void> {
  changeLocally(companion, name, { branch: `workset/${name}`, state: "submitted" });
  const [submission] = await submitGroups(companion, [name], {
    tmpRoot: fixture.root,
    stateHome: path.join(fixture.root, "home"),
  });
  expect(submission?.status).toBe("pushed");
}

function discover(fixture: StagingFixture, companion: string) {
  return discoverSubmitted(companion, {
    fetch: true,
    tmpRoot: fixture.root,
    stateHome: path.join(fixture.root, "home"),
  });
}

describe("discoverSubmitted", () => {
  test(
    "lists a submitted change with where to read it, also without a fetch",
    async () => {
      const fixture = await setup();
      await submit(fixture, fixture.clone("acme-mine"), "acme-login");
      const other = fixture.clone("acme-other");

      const found = await discover(fixture, other);

      expect(found).toMatchObject({
        stale: false,
        pendingBranch: INBOX,
        ref: `refs/remotes/origin/${INBOX}`,
      });
      expect(found.error).toBeUndefined();
      expect(found.groups.map((group) => group.group)).toEqual(["acme_product/workset/acme-login"]);
      const change = found.groups[0]!.changes[0]!;
      expect(change.path).toBe("openspec/changes/acme-login");
      expect(git(other, "show", `${found.ref}:${change.path}/delivery.yaml`)).toContain(
        "state: submitted",
      );

      const offline = await discoverSubmitted(other, { fetch: false, tmpRoot: fixture.root });
      expect(offline.stale).toBe(true);
      expect(offline.groups).toHaveLength(1);
    },
    TIMEOUT,
  );

  test(
    "a remote without an inbox lists nothing",
    async () => {
      const fixture = await setup();

      const found = await discover(fixture, fixture.clone("acme-other"));

      expect(found).toMatchObject({ stale: false, pendingBranch: INBOX, groups: [] });
      expect(found.error).toBeUndefined();
    },
    TIMEOUT,
  );

  test(
    "a change the default branch already archived is no longer listed",
    async () => {
      const fixture = await setup();
      await submit(fixture, fixture.clone("acme-mine"), "acme-login");
      const admin = fixture.clone("acme-publisher");
      git(admin, "fetch", "-q", "origin", `${INBOX}:refs/remotes/origin/${INBOX}`);
      git(admin, "checkout", "-q", `origin/${INBOX}`, "--", "openspec/changes/acme-login");
      fs.mkdirSync(path.join(admin, "openspec", "changes", "archive"), { recursive: true });
      git(
        admin,
        "mv",
        "openspec/changes/acme-login",
        "openspec/changes/archive/2026-11-01-acme-login",
      );
      git(admin, "commit", "-qm", "publish acme-login");
      git(admin, "push", "-q", "origin", "HEAD:main");

      expect((await discover(fixture, fixture.clone("acme-other"))).groups).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "a change whose type touches no Working Repository is publishable without a delivery",
    async () => {
      const fixture = await setup();
      const type = researchType();
      const companion = fixture.clone("acme-mine");
      const folder = path.join(companion, "research", "acme-auth-options");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "note.md"), "acme auth options\n");
      fs.writeFileSync(
        path.join(folder, "delivery.yaml"),
        "version: 1\nchange: acme-auth-options\nstate: submitted\ndeliveries: []\n",
      );
      const options = { tmpRoot: fixture.root, stateHome: path.join(fixture.root, "home") };
      const [submission] = await submitGroups(companion, ["acme-auth-options"], {
        ...options,
        artifactType: type,
      });
      expect(submission?.status).toBe("pushed");

      const found = await discoverSubmitted(fixture.clone("acme-other"), {
        ...options,
        fetch: true,
        type,
      });

      expect(found.groups).toMatchObject([
        {
          publishable: true,
          changes: [
            {
              name: "acme-auth-options",
              type: "research",
              delivery: { status: "not-applicable" },
            },
          ],
        },
      ]);
    },
    TIMEOUT,
  );
});

describe("settlement against the scopes", () => {
  const scopes = (...repositories: string[]): string =>
    `---\nscopes:\n${repositories.map((repository) => `  - repository: ${repository}\n    area: .\n`).join("")}---\n`;
  const delivered = (repository: string, branch: string): string =>
    `  - repository: ${repository}\n    branch: ${branch}\n${mergedYaml}`;

  test.each([
    {
      name: "a repository dropped from the proposal but left in the tasks",
      files: {
        "proposal.md": scopes("acme/product"),
        "tasks.md": scopes("acme/product", "acme/web"),
      },
      deliveries: [delivered("acme/product", "workset/acme-login")],
      group: { group: "acme_product/workset/acme-login", publishable: true },
      missing: [],
    },
    {
      name: "tasks alone, whose branches differ",
      files: { "tasks.md": scopes("acme/web", "acme/product") },
      deliveries: [
        delivered("acme/product", "workset/acme-login"),
        delivered("acme/web", "workset/acme-web"),
      ],
      group: { group: "acme_product/workset/acme-login", publishable: true },
      missing: [],
    },
    {
      name: "a second repository in the proposal",
      files: { "proposal.md": scopes("acme/product", "acme/web") },
      deliveries: [delivered("acme/product", "workset/acme-login")],
      group: { publishable: false },
      missing: ["acme/web"],
    },
    {
      name: "a second repository in a legacy frontmatter delta",
      files: {
        "proposal.md": scopes("acme/product"),
        "specs/acme/spec.md": scopes("acme/web"),
      },
      deliveries: [delivered("acme/product", "workset/acme-login")],
      group: { publishable: false },
      missing: ["acme/web"],
    },
  ])(
    "$name",
    async ({ files, deliveries, group, missing }) => {
      const fixture = await setup();
      const companion = fixture.clone("acme-mine");
      const change = path.join(companion, "openspec", "changes", "acme-login");
      const contents = {
        ...files,
        "delivery.yaml": `version: 1\nchange: acme-login\nstate: submitted\ndeliveries:\n${deliveries.join("")}`,
      };
      for (const [file, text] of Object.entries(contents)) {
        fs.mkdirSync(path.dirname(path.join(change, file)), { recursive: true });
        fs.writeFileSync(path.join(change, file), text);
      }
      const [submission] = await submitGroups(companion, ["acme-login"], {
        tmpRoot: fixture.root,
        stateHome: path.join(fixture.root, "home"),
      });
      expect(submission?.status).toBe("pushed");

      const found = await discover(fixture, fixture.clone("acme-other"));

      expect(found.groups).toMatchObject([{ ...group, changes: [{ delivery: { missing } }] }]);
    },
    TIMEOUT,
  );
});

describe("merge check", () => {
  const BRANCH = "workset/acme-login";

  async function squashMerged() {
    const fixture = await setup();
    const product = makeProductRepo(fixture.root);
    product.commitOn(BRANCH, "login.txt", "login\n");
    const companion = fixture.clone("acme-mine");
    await submit(fixture, companion, "acme-login");
    product.squashMerge(BRANCH, "Acme login (#42)");
    return { fixture, product, companion, environment: productEnvironment(companion, product) };
  }

  function check(
    fixture: StagingFixture,
    companion: string,
    environment: DeliveryEnvironment,
    budgetMs = 30_000,
  ) {
    return discoverSubmitted(companion, {
      fetch: true,
      tmpRoot: fixture.root,
      stateHome: path.join(fixture.root, "home"),
      checkMerges: { environment: async () => environment, budgetMs },
    });
  }

  test(
    "a squash merge in a linked checkout makes the group publishable without recording it",
    async () => {
      const { fixture, companion, environment } = await squashMerged();
      const tip = git(fixture.remote, "rev-parse", INBOX).trim();

      const found = await check(fixture, companion, environment);

      expect(found.mergeCheck).toEqual({ ran: true, unchecked: [] });
      const group = found.groups[0]!;
      expect(group).toMatchObject({ publishable: true, needsRefresh: true });
      expect(group.changes[0]).toMatchObject({
        delivery: { status: "merged" },
        found: [{ repository: PRODUCT, branch: BRANCH }],
        merges: [],
      });
      expect(group.changes[0]!.delivery.record?.deliveries[0]?.merge).toBeUndefined();
      expect(git(fixture.remote, "rev-parse", INBOX).trim()).toBe(tip);
    },
    TIMEOUT,
  );

  test(
    "no delivery to check resolves no environment",
    async () => {
      const fixture = await setup();

      const found = await discoverSubmitted(fixture.clone("acme-other"), {
        fetch: true,
        tmpRoot: fixture.root,
        checkMerges: { environment: () => Promise.reject(new Error("acme")), budgetMs: 30_000 },
      });

      expect(found.mergeCheck).toEqual({ ran: true, unchecked: [] });
    },
    TIMEOUT,
  );

  test(
    "a group publishable through a dependency's found merge needs a refresh too",
    async () => {
      const { fixture, companion, environment } = await squashMerged();
      const ui = changeLocally(companion, "acme-ui", {
        state: "submitted",
        files: { "design.md": "---\ndependsOn: [acme-login]\n---\n" },
      });
      fs.writeFileSync(
        path.join(ui, "delivery.yaml"),
        "version: 1\nchange: acme-ui\nstate: submitted\ndeliveries:\n  - repository: acme/product\n    branch: workset/acme-ui\n    merge:\n      state: merged\n      source: user\n      checkedAt: 2026-11-24T00:00:00Z\n",
      );
      const [submission] = await submitGroups(companion, ["acme-ui"], {
        tmpRoot: fixture.root,
        stateHome: path.join(fixture.root, "home"),
      });
      expect(submission?.status).toBe("pushed");

      const found = await check(fixture, companion, environment);

      const dependent = found.groups.find((group) => group.group.endsWith("workset/acme-ui"));
      expect(dependent).toMatchObject({ publishable: true, needsRefresh: true });
      expect(dependent!.changes[0]!.found).toBeUndefined();
    },
    TIMEOUT,
  );

  test(
    "an unlinked repository and a delivery not checked in time keep their stored state",
    async () => {
      const { fixture, companion, environment } = await squashMerged();
      const unlinked = { ...environment, workingRepo: null, checkoutOf: async () => null };

      const results = [
        await check(fixture, companion, unlinked),
        await check(fixture, companion, environment, 0),
      ];

      for (const result of results) {
        expect(result.groups[0]).toMatchObject({ publishable: false });
        expect(result.groups[0]!.needsRefresh).toBeUndefined();
        expect(result.groups[0]!.changes[0]).toMatchObject({ delivery: { status: "waiting" } });
      }
      expect(results.map((result) => result.mergeCheck?.unchecked)).toEqual([
        [],
        [{ change: "acme-login", repository: PRODUCT, branch: BRANCH }],
      ]);
    },
    TIMEOUT,
  );

  test(
    "a failed fetch or link lookup leaves the delivery unchecked with a warning",
    async () => {
      const { fixture, product, companion, environment } = await squashMerged();
      const failingLookup = {
        ...environment,
        checkoutOf: () => Promise.reject(new Error("acme registry")),
      };

      const lookup = await check(fixture, companion, failingLookup);
      git(product.clone, "remote", "set-url", "origin", path.join(fixture.root, "missing.git"));
      const fetch = await check(fixture, companion, environment);

      for (const [result, cause] of [
        [lookup, "acme registry"],
        [fetch, "git fetch failed"],
      ] as const) {
        expect(result.groups[0]!.changes[0]).toMatchObject({ delivery: { status: "waiting" } });
        expect(result.mergeCheck).toMatchObject({
          ran: true,
          unchecked: [{ change: "acme-login", repository: PRODUCT, branch: BRANCH }],
        });
        expect(result.mergeCheck?.warning).toContain(cause);
      }
    },
    TIMEOUT,
  );

  test(
    "the budget stops a fetch that hangs",
    async () => {
      const { fixture, product, companion, environment } = await squashMerged();
      git(product.clone, "config", "protocol.ext.allow", "always");
      git(product.clone, "remote", "set-url", "origin", "ext::sleep 25");

      const started = Date.now();
      const found = await check(fixture, companion, environment, 1_000);

      expect(Date.now() - started).toBeLessThan(10_000);
      expect(found.groups[0]!.changes[0]).toMatchObject({ delivery: { status: "waiting" } });
      expect(found.mergeCheck).toEqual({
        ran: true,
        unchecked: [{ change: "acme-login", repository: PRODUCT, branch: BRANCH }],
      });
    },
    TIMEOUT,
  );
});

describe("touched parts", () => {
  test(
    "a submitted change lists the requirements it rewrites or removes",
    async () => {
      const fixture = await setup();
      const mine = fixture.clone("acme-mine");
      changeLocally(mine, "acme-login", {
        files: {
          "specs/acme-auth/spec.md":
            "## MODIFIED Requirements\n\n### Requirement: Login\nThe acme-auth SHALL work.\n\n## ADDED Requirements\n\n### Requirement: Logout\nThe acme-auth SHALL end.\n\n## REMOVED Requirements\n\n### Requirement: Token\n",
        },
      });
      await submit(fixture, mine, "acme-login");

      const found = await discover(fixture, fixture.clone("acme-other"));

      expect(found.groups[0]?.changes[0]).toMatchObject({
        name: "acme-login",
        origin: "others",
        author: "acme-mine",
        touches: [
          { capability: "acme-auth", requirement: "Login" },
          { capability: "acme-auth", requirement: "Token" },
        ],
      });
    },
    TIMEOUT,
  );
});
