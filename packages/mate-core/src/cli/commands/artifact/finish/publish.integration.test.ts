import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { git, initRepo } from "../../../../../test/git-checkouts";
import {
  archiveLocally,
  canonicalSpec,
  makeStagingFixture,
  proposeLocally,
  REAL_OPENSPEC,
  requirement,
  showAt,
  type StagingFixture,
} from "../../../../../test/staging-fixture";
import { publishSubmitted } from "../../../../lib/delivery/staging/publish";
import { submitGroups } from "../../../../lib/delivery/staging/submit";
import {
  companionContext,
  type LaunchContext,
} from "../../../../lib/orchestrator/framework-context";
import { runArtifactSubmitCommand } from "../delivery/submit";
import { runArtifactPublishCommand, type PublishCommandDeps } from "./command";
import type { FinishResult } from "./engine";

const TIMEOUT = 120_000;
const fixtures: StagingFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function setup(): Promise<StagingFixture> {
  const fixture = await makeStagingFixture({ widget: canonicalSpec("widget", "Widget renders") });
  fixtures.push(fixture);
  return fixture;
}

function deps(fixture: StagingFixture, companion: string, out: string[]): PublishCommandDeps {
  return {
    ensureUnambiguousCompanion: async () => undefined,
    resolveContext: async () =>
      ({
        companionPath: companion,
        repositoryId: "acme",
        configStore: {} as LaunchContext["configStore"],
        workingRepoStore: {} as LaunchContext["workingRepoStore"],
      }) as LaunchContext,
    loadCapabilities: async () => [{ name: "openspec" }],
    worktreeCleanup: { readWorksets: async () => ({ worksets: [], problems: [] }) },
    publishSubmitted: (companionPath, target, publishDeps) =>
      publishSubmitted(companionPath, target, {
        ...publishDeps,
        runOpenSpec: fixture.runOpenSpec,
        tmpRoot: fixture.root,
      }),
    stdout: (line) => out.push(line),
    stderr: () => {},
  };
}

async function submit(
  fixture: StagingFixture,
  companion: string,
  name: string,
  options: Parameters<typeof proposeLocally>[3],
): Promise<void> {
  proposeLocally(fixture, companion, name, { ...options, state: "submitted" });
  await submitGroups(companion, [name], {
    tmpRoot: fixture.root,
    stateHome: path.join(fixture.root, "home"),
  });
}

const mainHead = (fixture: StagingFixture): string =>
  git(fixture.remote, "rev-parse", "main").trim();

function productCheckout(fixture: StagingFixture, companion: string): string {
  const bare = path.join(fixture.root, "origins", "product.git");
  git(fixture.root, "clone", "-q", "--bare", initRepo(path.join(fixture.root, "source")), bare);
  const main = path.join(fixture.root, "src", "product");
  fs.mkdirSync(path.dirname(main), { recursive: true });
  git(fixture.root, "clone", "-q", bare, main);
  const url = "https://git.acme.test/acme/product.git";
  git(main, "remote", "set-url", "origin", url);
  git(main, "config", `url.${bare}.insteadOf`, url);
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(companion, ".mate", "config", "registry.yaml"),
    `repos:\n  - id: product\n    path: ${main}\n`,
  );
  return main;
}

function linkedProduct(fixture: StagingFixture): string {
  const product = initRepo(path.join(fixture.root, "product"));
  git(product, "remote", "add", "origin", "https://git.acme.test/acme/product.git");
  return product;
}

function mergeBranches(product: string, ...branches: string[]): void {
  for (const branch of branches) {
    git(product, "switch", "-q", "-c", branch);
    git(product, "commit", "-q", "--allow-empty", "-m", `feat: ${branch}`);
    git(product, "switch", "-q", "main");
    git(product, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch);
  }
  for (const branch of ["main", ...branches]) {
    git(product, "update-ref", `refs/remotes/origin/${branch}`, branch);
  }
}

const LOGIN_BRANCH = "workset/acme-login";
const LOGIN_GROUP = `acme_product/${LOGIN_BRANCH}`;
const inboxFiles = (fixture: StagingFixture): string[] =>
  git(fixture.remote, "ls-tree", "-r", "--name-only", "mate/inbox").trim().split("\n");
const inboxRecord = (fixture: StagingFixture, change: string): string | null =>
  showAt(fixture.remote, "mate/inbox", `openspec/changes/${change}/delivery.yaml`);

describe.skipIf(!REAL_OPENSPEC)("settling a group whose inbox holds only change folders", () => {
  async function submittedLogin(merged = false) {
    const fixture = await setup();
    const companion = fixture.clone("acme-companion");
    await submit(fixture, companion, "acme-login", {
      branch: LOGIN_BRANCH,
      merged,
      deltas: { widget: requirement("ADDED", "Widget logs in", "The widget SHALL log in.") },
    });
    expect(inboxFiles(fixture).filter((file) => file.startsWith(".mate/"))).toEqual([]);
    const product = linkedProduct(fixture);
    const out: string[] = [];
    const publishDeps = deps(fixture, companion, out);
    publishDeps.settleLinked = async () => ({ recorded: [], warning: null });
    publishDeps.deliveryEnvironment = {
      loadLinkedRepositories: async () => [{ id: "product", path: product }],
      loadGitAutoMode: async () => false,
    };
    return { fixture, companion, product, publishDeps, out };
  }

  const publishedRecord = (fixture: StagingFixture, result: FinishResult): string | null =>
    showAt(fixture.remote, "main", `openspec/changes/archive/${result.anchorName}/delivery.yaml`);

  test(
    "--refresh records a merge Git finds and publishes",
    async () => {
      const { fixture, product, publishDeps, out } = await submittedLogin();
      mergeBranches(product, LOGIN_BRANCH);

      await runArtifactPublishCommand([LOGIN_GROUP, "--refresh", "--json"], publishDeps);

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result).toMatchObject({ status: "ok", commit: mainHead(fixture) });
      expect(publishedRecord(fixture, result)).toMatch(/state: merged\n\s+source: git/);
    },
    TIMEOUT,
  );

  test(
    "--refresh publishes a merge recorded before",
    async () => {
      const { fixture, publishDeps, out } = await submittedLogin(true);

      await runArtifactPublishCommand([LOGIN_GROUP, "--refresh", "--json"], publishDeps);

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result).toMatchObject({ status: "ok", commit: mainHead(fixture) });
      expect(publishedRecord(fixture, result)).toMatch(/state: merged\n\s+source: user/);
    },
    TIMEOUT,
  );

  test(
    "--confirm-merged records the answer and publishes",
    async () => {
      const { fixture, publishDeps, out } = await submittedLogin();

      await runArtifactPublishCommand([LOGIN_GROUP, "--confirm-merged", "--json"], publishDeps);

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result).toMatchObject({ status: "ok", commit: mainHead(fixture) });
      expect(publishedRecord(fixture, result)).toMatch(/state: merged\n\s+source: user/);
    },
    TIMEOUT,
  );

  test.each([
    ["--confirm-open", "open"],
    ["--confirm-dropped", "closed-unmerged"],
  ])(
    "%s records the answer in the inbox and holds the group",
    async (flag, state) => {
      const { fixture, publishDeps, out } = await submittedLogin();
      const before = mainHead(fixture);

      await runArtifactPublishCommand([LOGIN_GROUP, flag, "--json"], publishDeps);

      expect(JSON.parse(out[0]!)).toMatchObject({ status: "held", reason: "unmerged" });
      expect(inboxRecord(fixture, "acme-login")).toMatch(
        new RegExp(`state: ${state}\\n\\s+source: user`),
      );
      expect(mainHead(fixture)).toBe(before);
    },
    TIMEOUT,
  );

  test.each([
    {
      name: "scoped to several children",
      children: ["product", "tools"],
      scoped: ["acme/product", "acme/tools"],
      named: "the change is scoped to its children acme/product, acme/tools",
    },
    {
      name: "scoped to no child",
      children: ["lib", "tools"],
      scoped: ["acme/product"],
      named: "the change is scoped to none of its children (acme/lib, acme/tools)",
    },
  ])(
    "in an Umbrella Repository, --confirm-merged for a change $name asks for --repository",
    async ({ children, scoped, named }) => {
      const fixture = await setup();
      const companion = fixture.clone("acme-companion");
      const change = proposeLocally(fixture, companion, "acme-login", {
        branch: LOGIN_BRANCH,
        state: "submitted",
        deltas: { widget: requirement("ADDED", "Widget logs in", "The widget SHALL log in.") },
      });
      for (const repository of scoped.slice(1)) {
        const proposal = path.join(change, "proposal.md");
        const scope = "  - repository: acme/product\n    area: packages/web\n";
        const text = fs.readFileSync(proposal, "utf8");
        expect(text).toContain(scope);
        fs.writeFileSync(
          proposal,
          text.replace(scope, `${scope}  - repository: ${repository}\n    area: .\n`),
        );
        fs.appendFileSync(
          path.join(change, "delivery.yaml"),
          `  - repository: ${repository}\n    branch: ${LOGIN_BRANCH}\n`,
        );
      }
      await submitGroups(companion, ["acme-login"], {
        tmpRoot: fixture.root,
        stateHome: path.join(fixture.root, "home"),
      });
      const umbrella = path.join(fixture.root, "umbrella");
      fs.mkdirSync(umbrella);
      for (const child of children) {
        const checkout = initRepo(path.join(umbrella, child));
        git(checkout, "remote", "add", "origin", `https://git.acme.test/acme/${child}.git`);
      }
      const out: string[] = [];
      const publishDeps = deps(fixture, companion, out);
      const resolveContext = publishDeps.resolveContext!;
      publishDeps.resolveContext = async (cwd) => ({
        ...(await resolveContext(cwd)),
        repository: { id: "umbrella", path: umbrella },
      });
      publishDeps.deliveryEnvironment = {
        loadLinkedRepositories: async () => [],
        loadGitAutoMode: async () => false,
      };
      const refs = git(fixture.remote, "show-ref");

      await runArtifactPublishCommand([LOGIN_GROUP, "--confirm-merged", "--json"], publishDeps);

      const refused = JSON.parse(out[0]!) as FinishResult;
      expect(refused.status).toBe("error");
      expect(refused.message).toBe(
        `mate: the Working Repository ${umbrella} is an Umbrella Repository and ${named}; pass --repository <org/repo>.`,
      );
      expect(process.exitCode).toBe(1);
      expect(git(fixture.remote, "show-ref")).toBe(refs);

      await runArtifactPublishCommand(
        [
          LOGIN_GROUP,
          "--confirm-merged",
          ...scoped.flatMap((name) => ["--repository", name]),
          "--json",
        ],
        publishDeps,
      );

      const result = JSON.parse(out[1]!) as FinishResult;
      expect(result.status).toBe("ok");
      expect(
        publishedRecord(fixture, result)?.match(/state: merged\n\s+source: user/g),
      ).toHaveLength(scoped.length);
    },
    TIMEOUT,
  );

  test(
    "--confirm-merged for a change without a delivery branch says how to record one",
    async () => {
      const { fixture, companion, publishDeps, out } = await submittedLogin();
      const change = proposeLocally(fixture, companion, "acme-unlinked", {
        state: "submitted",
        deltas: { widget: requirement("ADDED", "Widget waits", "The widget SHALL wait.") },
      });
      fs.writeFileSync(
        path.join(change, "delivery.yaml"),
        "version: 1\nchange: acme-unlinked\nstate: submitted\ndeliveries: []\n",
      );
      await submitGroups(companion, ["acme-unlinked"], {
        tmpRoot: fixture.root,
        stateHome: path.join(fixture.root, "home"),
      });
      const refs = git(fixture.remote, "show-ref");

      await runArtifactPublishCommand(
        ["change/acme-unlinked", "--confirm-merged", "--json"],
        publishDeps,
      );

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result.status).toBe("error");
      expect(result.message).toContain("acme-unlinked has no single delivery branch to confirm");
      const remedy = "mate artifact submit acme-unlinked --repository <org/repo> --branch <branch>";
      expect(result.message).toContain(remedy);
      expect(process.exitCode).toBe(1);
      expect(git(fixture.remote, "show-ref")).toBe(refs);

      const branch = "workset/acme-unlinked";
      await runArtifactSubmitCommand(
        remedy
          .replace("<org/repo>", "acme/product")
          .replace("<branch>", branch)
          .split(" ")
          .slice(3),
        {
          ensureUnambiguousCompanion: async () => undefined,
          resolveContext: publishDeps.resolveContext,
          loadCapabilities: publishDeps.loadCapabilities,
          ...publishDeps.deliveryEnvironment,
          runOpenSpec: fixture.runOpenSpec,
          tmpRoot: fixture.root,
          stateHome: path.join(fixture.root, "home"),
          stdout: () => {},
          stderr: () => {},
        },
      );
      await runArtifactPublishCommand(
        [`acme_product/${branch}`, "--confirm-merged", "--json"],
        publishDeps,
      );

      expect(JSON.parse(out[1]!)).toMatchObject({ status: "ok", commit: mainHead(fixture) });
    },
    TIMEOUT,
  );

  test(
    "--refresh settles a dependency's group in the same run",
    async () => {
      const { fixture, companion, product, publishDeps, out } = await submittedLogin();
      await submit(fixture, companion, "acme-search", {
        branch: "workset/acme-search",
        dependsOn: ["acme-login"],
        deltas: { widget: requirement("ADDED", "Widget searches", "The widget SHALL search.") },
      });
      mergeBranches(product, LOGIN_BRANCH, "workset/acme-search");

      await runArtifactPublishCommand(
        ["acme_product/workset/acme-search", "--refresh", "--json"],
        publishDeps,
      );

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result.status).toBe("ok");
      expect(result.dependencies?.map(({ group, status }) => [group, status])).toEqual([
        [LOGIN_GROUP, "ok"],
      ]);
    },
    TIMEOUT,
  );

  test.each(["--refresh", "--confirm-merged"])(
    "a companion without its own settings stops %s before anything is written",
    async (flag) => {
      const { fixture, companion, publishDeps } = await submittedLogin();
      const settings = path.join(companion, ".mate", "config", "framework.yaml");
      fs.rmSync(settings);
      delete publishDeps.loadCapabilities;
      delete publishDeps.settleLinked;
      publishDeps.resolveContext = async () => companionContext(companion) as LaunchContext;
      const refs = git(fixture.remote, "show-ref");

      await expect(
        runArtifactPublishCommand([LOGIN_GROUP, flag, "--json"], publishDeps),
      ).rejects.toThrow(`${settings} is missing`);

      expect(fs.existsSync(settings)).toBe(false);
      expect(git(fixture.remote, "show-ref")).toBe(refs);
    },
    TIMEOUT,
  );
});

describe.skipIf(!REAL_OPENSPEC)("mate artifact publish against a companion remote", () => {
  test(
    "an earlier Mate's local archive publishes from the checkout with a trailer and no tag",
    async () => {
      const fixture = await setup();
      const companion = fixture.clone("acme-companion");
      const anchor = archiveLocally(fixture, companion, "acme-legacy", {
        deltas: { widget: requirement("ADDED", "Widget is legacy", "The widget SHALL be old.") },
      });
      const out: string[] = [];

      await runArtifactPublishCommand([anchor, "--json"], deps(fixture, companion, out));

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result).toMatchObject({ status: "ok", tag: null, anchorName: anchor });
      expect(result.commit).toBe(mainHead(fixture));
      expect(git(companion, "rev-parse", "HEAD").trim()).toBe(result.commit!);
      expect(
        git(
          fixture.remote,
          "log",
          "-1",
          "--format=%(trailers:key=Mate-Artifact,valueonly)",
          "main",
        ).trim(),
      ).toBe(`openspec/${anchor}`);
      expect(git(fixture.remote, "tag", "--list").trim()).toBe("");
    },
    TIMEOUT,
  );

  test(
    "pushes a publication an older version committed and tagged locally, once",
    async () => {
      const fixture = await setup();
      const companion = fixture.clone("acme-companion");
      const anchor = archiveLocally(fixture, companion, "acme-legacy", {
        deltas: { widget: requirement("ADDED", "Widget is legacy", "The widget SHALL be old.") },
      });
      git(companion, "add", "-A");
      git(companion, "commit", "-qm", `chore(openspec): finish ${anchor}`);
      git(companion, "tag", "-a", `openspec/${anchor}`, "-m", `Publish ${anchor}`);
      const out: string[] = [];

      await runArtifactPublishCommand(["acme-legacy", "--json"], deps(fixture, companion, out));

      expect(JSON.parse(out[0]!)).toMatchObject({ status: "ok", resumed: true, tag: null });
      expect(mainHead(fixture)).toBe(git(companion, "rev-parse", "HEAD").trim());
      expect(git(fixture.remote, "tag", "--list").trim()).toBe(`openspec/${anchor}`);
    },
    TIMEOUT,
  );

  test(
    "--all publishes a publishable group after a conflicting one and exits non-zero",
    async () => {
      const fixture = await setup();
      const seed = mainHead(fixture);
      const beta = fixture.clone("acme-beta");
      await submit(fixture, beta, "acme-beta", {
        branch: "workset/acme-beta",
        merged: true,
        deltas: {
          widget: `## MODIFIED Requirements\n\n### Requirement: Widget renders\nThe widget SHALL hum.\n**Area:** \`packages/web\`\n\n#### Scenario: Works\n- **WHEN** used\n- **THEN** it works\n`,
        },
      });
      const out: string[] = [];
      await runArtifactPublishCommand(["acme-beta", "--json"], deps(fixture, beta, out));
      expect((JSON.parse(out[0]!) as FinishResult).status).toBe("ok");

      const alpha = fixture.clone("acme-alpha");
      await submit(fixture, alpha, "acme-alpha", {
        branch: "workset/acme-alpha",
        merged: true,
        specBase: seed,
        deltas: {
          widget: `## MODIFIED Requirements\n\n### Requirement: Widget renders\nThe widget SHALL glow.\n**Area:** \`packages/web\`\n\n#### Scenario: Works\n- **WHEN** used\n- **THEN** it works\n`,
        },
      });
      await submit(fixture, alpha, "acme-gamma", {
        branch: "workset/acme-gamma",
        merged: true,
        deltas: { widget: requirement("ADDED", "Widget shines", "The widget SHALL shine.") },
      });
      const all: string[] = [];

      await runArtifactPublishCommand(["--all", "--json"], deps(fixture, alpha, all));

      const results = JSON.parse(all[0]!) as FinishResult[];
      expect(results.map((result) => [result.group, result.status])).toEqual([
        ["acme_product/workset/acme-alpha", "conflict"],
        ["acme_product/workset/acme-gamma", "ok"],
      ]);
      expect(results[0]).toMatchObject({
        blocked: true,
        conflict: { requirement: "Widget renders" },
      });
      expect(showAt(fixture.remote, "main", "openspec/specs/widget/spec.md")).toContain(
        "Widget shines",
      );
      expect(process.exitCode).toBe(1);
    },
    TIMEOUT,
  );

  test(
    "removes the worktree of a Delivery Group published from a checkout that lags behind",
    async () => {
      const fixture = await setup();
      const companion = fixture.clone("acme-companion");
      await submit(fixture, companion, "acme-login", {
        branch: "workset/acme-login",
        merged: true,
        deltas: { widget: requirement("ADDED", "Widget logs in", "The widget SHALL log in.") },
      });
      const product = productCheckout(fixture, companion);
      const worktree = path.join(fixture.root, "src", "product.worktrees", "acme-login");
      git(product, "worktree", "add", "-q", "-b", "workset/acme-login", worktree, "origin/HEAD");
      const behind = git(companion, "rev-parse", "HEAD").trim();
      const out: string[] = [];
      const publishDeps = deps(fixture, companion, out);
      const publish = publishDeps.publishSubmitted!;
      publishDeps.publishSubmitted = async (...args) => {
        const publication = await publish(...args);
        git(companion, "reset", "-q", "--hard", behind);
        fs.rmSync(path.join(companion, "openspec", "changes", "acme-login"), {
          recursive: true,
          force: true,
        });
        return publication;
      };

      await runArtifactPublishCommand(["acme-login", "--json"], publishDeps);

      const result = JSON.parse(out[0]!) as FinishResult;
      expect(result.status).toBe("ok");
      expect(fs.existsSync(path.join(companion, "openspec", "changes", "archive"))).toBe(false);
      expect(result.worktrees).toEqual({
        removed: [{ workset: "acme-login", repository: "acme/product", path: worktree }],
        kept: [],
        warnings: [],
      });
      expect(fs.existsSync(worktree)).toBe(false);
      expect(git(product, "branch", "--list", "workset/acme-login")).toContain(
        "workset/acme-login",
      );
    },
    TIMEOUT,
  );
});
