import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import {
  commitAll,
  git,
  type GitTeam,
  gitTeam,
  write,
  writeChange,
} from "../../../../../../test/workset-git";
import { createStudioAccess } from "./access";
import type { StudioChange, StudioCompanionPayload, StudioShippedChange } from "./payload";
import { companionDigest } from "./selection";
import { createStudioFetch } from "./server";
import type { StudioApp } from "./studio-app";
import { createWorkServices, type WorkRequest } from "./work";

let team: GitTeam;
let companion: string;
let teammate: string;
let digest: string;

const complete = (name: string): StudioChange => ({
  name,
  artifacts: ["proposal", "specs", "design", "tasks"].map((id) => ({ id, status: "done" })),
  completedTasks: 0,
});

function link(clone: string): void {
  const working = path.join(team.root, `${path.basename(clone)}-web`);
  fs.mkdirSync(working, { recursive: true });
  git(team.root, "init", "-q", working);
  git(working, "remote", "add", "origin", "https://github.com/acme/web.git");
  write(clone, ".mate/config/registry.yaml", `repos:\n  - id: acme-web\n    path: ${working}\n`);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".mate/\n");
}

function allow(...agents: string[]): void {
  write(companion, ".mate/config/framework.yaml", `allowedAgents: [${agents.join(", ")}]\n`);
}

beforeEach(async () => {
  team = await gitTeam();
  companion = team.clone("author", { name: "Acme Author", email: "author@acme.test" });
  teammate = team.clone("teammate", { name: "Acme Teammate", email: "mate@acme.test" });
  link(companion);
  allow("claude");
  for (const skill of ["mate-apply-change", "mate-explore-change", "mate-propose-change"]) {
    fs.mkdirSync(path.join(companion, ".claude/skills", skill), { recursive: true });
  }
  digest = companionDigest(companion);
});

afterEach(() => team.cleanup());

function handlerFor(
  options: { token?: string; app?: StudioApp; unreadable?: string; shippedProblem?: string } = {},
) {
  return createStudioFetch(
    {
      collectStudioInventory: async () => ({
        companions: [{ path: companion, health: "ready", pairings: [] }],
      }),
      assembleCompanionPayload: async (companionPath) => {
        if (options.unreadable) return { error: { companionPath, reason: options.unreadable } };
        const changes = fs.existsSync(path.join(companionPath, "openspec/changes"))
          ? fs
              .readdirSync(path.join(companionPath, "openspec/changes"))
              .filter((name) => name !== "archive")
              .map(complete)
          : [];
        return {
          companionPath,
          changes,
          specs: [],
          shipped: [],
          ...(options.shippedProblem ? { shippedProblem: options.shippedProblem } : {}),
          topology: null,
          worksets: [],
          linkedRepositories: ["acme/web"],
          ticketFormat: "none",
          worksetProblems: [],
          warnings: [],
        } as unknown as StudioCompanionPayload;
      },
    },
    {
      ...(options.app ? { app: options.app } : {}),
      ...(options.token
        ? {
            access: createStudioAccess({
              invocation: "serve",
              hostname: "localhost",
              port: () => 80,
              token: options.token,
            }),
          }
        : {}),
    },
  );
}

const act = (handler: ReturnType<typeof handlerFor>, request: WorkRequest) =>
  handler.services.workAction(digest, request);

describe("Work on a plain installation", () => {
  test("offers Scratchpad, Local work and Remote work", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    expect(await act(handler, { action: "capture", text: "Acme audit log." })).toEqual({
      ok: true,
    });
    const work = await handler.services.work(digest);
    const buckets = Object.fromEntries(work.cards.map((card) => [card.id, card.bucket]));
    expect(buckets).toEqual({ "acme-audit-log": "scratchpad", "acme-login": "local" });
    const idea = work.cards.find((card) => card.id === "acme-audit-log")!;
    expect(idea.offers.map((offer) => offer.action)).toEqual([
      "explore-workset",
      "propose-workset",
    ]);
    expect(work.operator).toEqual({ id: "author@acme.test", label: "Acme Author" });
    handler.close();
  });
});

describe("a Workset linking a declared artifact type's work", () => {
  beforeEach(() => {
    write(companion, ".mate/config/framework.yaml", 'engines:\n  mate: ">=1.0.2-canary.11"\n');
    write(
      companion,
      ".mate/config/workflow.yaml",
      "version: 1\nartifacts:\n  research:\n    change: research/{name}/\n    archive: notes/research/{id}/\n    delivery: none\n    reviews: { brief: brief.md }\n    publish:\n      apply: { builtin: archive-only }\n",
    );
    write(
      companion,
      ".mate/config/workflows/research.yaml",
      "version: 1\nstages:\n  - id: research\n    steps: [{ skill: acme-research }]\n  - id: review\n    review: [brief]\n  - id: submit\n    artifact: research\n    steps: [{ skill: mate-submit-change }]\n  - id: publish\n    steps: [{ skill: mate-publish-artifact }]\n",
    );
    write(
      companion,
      ".mate/scratchpad/acme-a.yaml",
      "id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [acme-question]\ncreatedAt: 2026-12-21T00:00:00.000Z\n",
    );
    write(companion, "research/acme-question/brief.md", "# Brief\n");
    write(companion, "research/acme-question/delivery-path.yaml", "path: research\n");
  });

  const cardOf = async () =>
    (await handlerFor().services.work(digest)).cards.find((card) => card.id === "acme-a")!;

  test("active declared work is placed by its path and offers no propose", async () => {
    write(
      companion,
      "research/acme-question/delivery.yaml",
      "version: 1\nchange: acme-question\nstages:\n  research:\n    - acme-research\ndeliveries: []\n",
    );
    const card = await cardOf();
    expect(card).toMatchObject({
      stage: "human-review",
      members: [{ name: "acme-question", stage: "human-review" }],
    });
    expect(card.offers).toEqual([]);
  });

  test("a dropped member is named by its reason", async () => {
    write(
      companion,
      "research/acme-question/delivery.yaml",
      "version: 1\nchange: acme-question\nstate: dropped\nstages:\n  research:\n    - acme-research\ndeliveries: []\n",
    );
    const card = await cardOf();
    expect(card.members).toEqual([
      expect.objectContaining({ name: "acme-question", problem: "dropped" }),
    ]);
    expect(card.diagnostics).toEqual(["acme-question is dropped"]);
  });

  test("declared work alone offers no share or start", async () => {
    const card = await cardOf();
    expect(card.actions.share).toContain("only declared work");
    expect(card.actions["start-manual"]).toContain("only declared work");
  });

  test("active declared work is labelled by its own stage", async () => {
    const card = await cardOf();
    expect(card).toMatchObject({ stage: "propose", stageLabel: "Research" });
    expect(card.members).toEqual([expect.objectContaining({ stageLabel: "Research" })]);
  });

  test("an OpenSpec change in apply keeps its offer beside declared work at propose", async () => {
    writeChange(companion, "acme-login");
    write(companion, "openspec/changes/acme-login/tasks.md", "- [x] 1.1 Do it\n");
    write(
      companion,
      ".mate/scratchpad/acme-a.yaml",
      "id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [acme-question, acme-login]\ncreatedAt: 2026-12-21T00:00:00.000Z\n",
    );
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [{ ...complete("acme-login"), completedTasks: 1 }],
        shipped: [],
        skills: { claude: ["mate-apply-change", "mate-propose-change"], opencode: [], agents: [] },
      }),
    });
    const card = (await work.work(companion)).cards.find((each) =>
      each.members.some((member) => member.name === "acme-question"),
    )!;
    expect(card.stage).toBe("propose");
    expect(card.offers.map(({ action, subject }) => ({ action, subject }))).toEqual([
      { action: "apply-change", subject: "acme-login" },
    ]);
  });

  test("a submitted OpenSpec change stays refused beside unsubmitted declared work", async () => {
    writeChange(companion, "acme-login");
    write(
      companion,
      "openspec/changes/acme-login/delivery.yaml",
      "version: 1\nchange: acme-login\nstate: submitted\ndeliveries: []\n",
    );
    write(
      companion,
      ".mate/scratchpad/acme-a.yaml",
      "id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [acme-question, acme-login]\ncreatedAt: 2026-12-21T00:00:00.000Z\n",
    );
    const card = await cardOf();
    expect(card.stage).toBe("propose");
    expect(card.actions.share).toContain("submitted for publication");
    expect(card.actions["start-manual"]).toContain("submitted for publication");
  });
});

describe("manual continuation", () => {
  test("offers copyable prompts; a start writes nothing", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    const before = (await handler.services.work(digest)).cards.find(
      (card) => card.id === "acme-login",
    )!;
    expect(before.offers).toEqual([
      {
        action: "apply-change",
        subject: "acme-login",
        label: "Apply",
        prompts: { claude: "/mate-apply-change acme-login" },
      },
    ]);
    const status = git(companion, "status", "--porcelain");
    const started = await act(handler, {
      action: "start-manual",
      workset: "acme-login",
      members: ["acme-login"],
    });
    expect(started).toEqual({ ok: true, offers: before.offers });
    expect(git(companion, "status", "--porcelain")).toBe(status);
    handler.close();
  });

  test("a changed runtime selection and its skills count without a refresh", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    const prompts = async () =>
      (await handler.services.work(digest)).cards.find((card) => card.id === "acme-login")!
        .offers[0]?.prompts;
    expect(await prompts()).toEqual({ claude: "/mate-apply-change acme-login" });
    allow("opencode");
    expect(await prompts()).toBeUndefined();
    fs.mkdirSync(path.join(companion, ".agents/skills/mate-apply-change"), { recursive: true });
    expect(await prompts()).toEqual({
      opencode: "Use the mate-apply-change skill on change acme-login.",
    });
    handler.close();
  });

  test("a card offers no apply prompt for an incomplete plan", async () => {
    writeChange(companion, "acme-login");
    fs.rmSync(path.join(companion, "openspec/changes/acme-login/tasks.md"));
    const { cards } = await handlerFor().services.work(digest);
    expect(cards.find((card) => card.id === "acme-login")).toMatchObject({
      offers: [],
      diagnostics: ["acme-login lacks its tasks artifact"],
    });
  });

  test("an incomplete plan hides only the prompt of its own change", async () => {
    writeChange(companion, "acme-login");
    writeChange(companion, "acme-audit", { dependsOn: ["acme-login"] });
    fs.rmSync(path.join(companion, "openspec/changes/acme-audit/tasks.md"));
    const { cards } = await handlerFor().services.work(digest);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.offers.map((offer) => offer.subject)).toEqual(["acme-login"]);
    expect(cards[0]!.diagnostics).toEqual(["acme-audit lacks its tasks artifact"]);
    expect(
      await act(handlerFor(), {
        action: "start-manual",
        workset: cards[0]!.id,
        members: cards[0]!.memberNames,
      }),
    ).toEqual({
      ok: true,
      offers: cards[0]!.offers,
      problems: ["acme-audit lacks its tasks artifact"],
    });
  });

  test.each([
    ["inherits the default schema", null],
    ["uses another schema", "schema: spec-driven\n"],
  ])("a change that %s keeps its apply prompt", async (_, metadata) => {
    writeChange(companion, "acme-login");
    const file = "openspec/changes/acme-login/.openspec.yaml";
    if (metadata) write(companion, file, metadata);
    else fs.rmSync(path.join(companion, file));
    const card = (await handlerFor().services.work(digest)).cards[0]!;
    expect(card.offers).toHaveLength(1);
    expect(card.diagnostics).toEqual([]);
  });

  test("a change that skips its specs is ready to apply", async () => {
    writeChange(companion, "acme-login");
    write(
      companion,
      "openspec/changes/acme-login/.openspec.yaml",
      "schema: mate-full\nskip_specs: true\n",
    );
    fs.rmSync(path.join(companion, "openspec/changes/acme-login/specs"), { recursive: true });
    const { artifacts, ...change } = complete("acme-login");
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [
          {
            ...change,
            artifacts: artifacts.map((artifact) =>
              artifact.id === "specs" ? { ...artifact, status: "skipped" } : artifact,
            ),
          },
        ],
        shipped: [],
        skills: { claude: ["mate-apply-change"], opencode: [], agents: [] },
      }),
    });
    const card = (await work.work(companion)).cards[0]!;
    expect(card).toMatchObject({
      stage: "human-review",
      stageLabel: "Review proposal, design, tasks",
      diagnostics: [],
      offers: [{ action: "apply-change", subject: "acme-login" }],
    });
  });

  test("a file that is never shared does not hide the apply prompt", async () => {
    writeChange(companion, "acme-login");
    write(companion, "openspec/changes/acme-login/fixtures/credentials.json", "{}\n");
    const handler = handlerFor();
    const card = (await handler.services.work(digest)).cards[0]!;
    expect(card.offers).toHaveLength(1);
    expect(
      await act(handler, {
        action: "start-manual",
        workset: "acme-login",
        members: ["acme-login"],
      }),
    ).toEqual({ ok: true, offers: card.offers });
    expect(await act(handler, { action: "share-preview", workset: "acme-login" })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("looks like a secret"),
    });
  });

  test.skipIf(process.getuid?.() === 0)(
    "an unreadable specs folder is named on its card and keeps the others",
    async () => {
      writeChange(companion, "acme-login");
      writeChange(companion, "acme-audit");
      const specs = path.join(companion, "openspec/changes/acme-login/specs");
      fs.chmodSync(specs, 0);
      try {
        const work = createWorkServices({
          inputFor: async () => ({
            allowedAgents: ["claude"],
            changes: [complete("acme-login"), complete("acme-audit")],
            shipped: [],
            skills: { claude: ["mate-apply-change"], opencode: [], agents: [] },
          }),
        });
        const { cards } = await work.work(companion);
        const byId = Object.fromEntries(cards.map((card) => [card.id, card]));
        expect(byId["acme-login"]!.offers).toEqual([]);
        expect(byId["acme-login"]!.diagnostics).toContain(
          "openspec/changes/acme-login cannot be read",
        );
        expect(byId["acme-audit"]!.offers).toHaveLength(1);
      } finally {
        fs.chmodSync(specs, 0o755);
      }
    },
  );

  test("a change that was only started keeps its propose prompt without a scope", async () => {
    write(companion, "openspec/changes/acme-login/.openspec.yaml", "schema: mate-full\n");
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [
          {
            name: "acme-login",
            artifacts: [{ id: "proposal", status: "ready" }],
            completedTasks: 0,
          } as StudioChange,
        ],
        shipped: [],
        skills: { claude: ["mate-propose-change"], opencode: [], agents: [] },
      }),
    });
    const card = (await work.work(companion)).cards[0]!;
    expect(card).toMatchObject({
      stage: "propose",
      diagnostics: ["acme-login names no scoped repository"],
      offers: [{ action: "propose-workset", subject: "acme-login" }],
    });
    expect(card.actions["start-manual"]).toBe("acme-login names no scoped repository");
  });

  test("a specs folder linked inside its change counts as its specs", async () => {
    writeChange(companion, "acme-login");
    const change = path.join(companion, "openspec/changes/acme-login");
    fs.renameSync(path.join(change, "specs"), path.join(change, "drafts"));
    fs.symlinkSync("drafts", path.join(change, "specs"));
    const card = (await handlerFor().services.work(digest)).cards[0]!;
    expect(card.diagnostics).toEqual([]);
    expect(card.offers).toMatchObject([{ action: "apply-change", subject: "acme-login" }]);
  });

  test("unreadable changes keep an idea's prompts and are named on the other cards", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor({ unreadable: "openspec list failed" });
    await act(handler, { action: "capture", text: "Acme audit log." });
    const work = await handler.services.work(digest);
    const byId = Object.fromEntries(work.cards.map((card) => [card.id, card]));
    expect(work.promptProblem).toBeUndefined();
    expect(byId["acme-audit-log"]!.offers.map((offer) => offer.action)).toEqual([
      "explore-workset",
      "propose-workset",
    ]);
    expect(byId["acme-login"]).toMatchObject({
      offers: [],
      diagnostics: [expect.stringContaining("openspec list failed")],
    });
    expect(
      await act(handler, {
        action: "start-manual",
        workset: "acme-login",
        members: ["acme-login"],
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("openspec list failed") });
    handler.close();
  });

  const idea = (...changes: string[]) =>
    write(
      companion,
      ".mate/scratchpad/acme-a.yaml",
      `id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [${changes.join(", ")}]\ncreatedAt: 2026-12-21T00:00:00.000Z\n`,
    );

  test.each([undefined, "openspec list failed"])(
    "an idea whose change is gone keeps its propose prompt (changes unreadable: %p)",
    async (unreadable) => {
      idea("acme-login");
      const card = (await handlerFor({ unreadable }).services.work(digest)).cards[0]!;
      expect(card).toMatchObject({
        diagnostics: ["acme-login is neither active nor archived"],
        offers: [{ action: "propose-workset", subject: "acme-a" }],
      });
    },
  );

  test("an idea whose change is only on the inbox is told to take it, not to propose", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    const preview = await act(handler, { action: "share-preview", workset: "acme-login" });
    if (!preview.ok) throw new Error(preview.reason);
    expect(
      await act(handler, {
        action: "share",
        workset: "acme-login",
        hash: preview.preview!.hash,
        key: "acme-share-1",
      }),
    ).toEqual({ ok: true });
    fs.rmSync(path.join(companion, "openspec/changes/acme-login"), { recursive: true });
    idea("acme-login");
    const card = (await handler.services.work(digest)).cards.find((each) => each.id === "acme-a")!;
    expect(card.offers).toEqual([]);
    const take = "acme-login is on the inbox; take it with `mate artifact take acme-login`";
    expect(card.diagnostics).toEqual([take]);
    expect(card.actions).toMatchObject({ share: take, "start-manual": take });
    handler.close();
  });

  test("a change only on the inbox does not block its sibling here", async () => {
    git(teammate, "switch", "-q", "-c", "mate/inbox");
    writeChange(teammate, "acme-audit");
    commitAll(teammate, "propose acme-audit");
    git(teammate, "push", "-q", "origin", "mate/inbox");
    writeChange(companion, "acme-login");
    idea("acme-login", "acme-audit");
    const handler = handlerFor();
    await act(handler, { action: "refresh" });
    const card = (await handler.services.work(digest)).cards.find((each) => each.id === "acme-a")!;
    expect(card).toMatchObject({
      actions: { share: null, "start-manual": null },
      offers: [{ action: "apply-change", subject: "acme-login" }],
      diagnostics: ["acme-audit: on the inbox; take it with `mate artifact take acme-audit`"],
    });
    expect(await act(handler, { action: "share-preview", workset: "acme-a" })).toMatchObject({
      ok: true,
    });
    handler.close();
  });

  test("an idea with a published change and one that is gone still offers to propose", async () => {
    write(companion, "openspec/changes/archive/2026-12-21-acme-login/proposal.md", "# Acme\n");
    idea("acme-login", "acme-audit");
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [],
        shipped: [{ anchor: "2026-12-21-acme-login" } as StudioShippedChange],
        skills: { claude: ["mate-propose-change"], opencode: [], agents: [] },
      }),
    });
    expect((await work.work(companion)).cards[0]).toMatchObject({
      stage: "propose",
      done: false,
      members: [
        { name: "acme-login", delivered: true },
        { name: "acme-audit", delivered: false },
      ],
      offers: [{ action: "propose-workset", subject: "acme-a" }],
    });
  });

  test("unreadable published changes leave published work's stage unknown", async () => {
    write(companion, "openspec/changes/archive/2026-12-21-acme-login/proposal.md", "# Acme\n");
    idea("acme-login");
    writeChange(companion, "acme-audit");
    const handler = handlerFor({ shippedProblem: "git status failed" });
    const { cards } = await handler.services.work(digest);
    const byId = Object.fromEntries(cards.map((card) => [card.id, card]));
    expect(byId["acme-a"]).toMatchObject({
      needsYou: false,
      offers: [],
      diagnostics: [expect.stringMatching(/its stage is unknown.*git status failed/)],
    });
    expect(byId["acme-audit"]).toMatchObject({ diagnostics: [], offers: [{}] });
    handler.close();
  });

  test("a submitted folder that may be published has an unknown stage too", async () => {
    writeChange(companion, "acme-login");
    write(
      companion,
      "openspec/changes/acme-login/delivery.yaml",
      "version: 1\nchange: acme-login\nstate: submitted\ndeliveries: []\n",
    );
    const handler = handlerFor({ shippedProblem: "git status failed" });
    expect((await handler.services.work(digest)).cards[0]).toMatchObject({
      needsYou: false,
      diagnostics: [expect.stringContaining("its stage is unknown")],
    });
    handler.close();
  });

  test("a submitted change does not hide that its unread sibling's stage is unknown", async () => {
    writeChange(companion, "acme-login");
    writeChange(companion, "acme-logout");
    idea("acme-login", "acme-logout");
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [complete("acme-login")],
        shipped: [],
        changesProblem: "openspec list failed",
        skills: { claude: ["mate-apply-change"], opencode: [], agents: [] },
      }),
    });
    write(
      companion,
      "openspec/changes/acme-login/delivery.yaml",
      "version: 1\nchange: acme-login\nstate: submitted\ndeliveries: []\n",
    );
    const card = (await work.work(companion)).cards[0]!;
    expect(card.stage).toBe("merge-wait");
    expect(card.offers).toEqual([]);
    expect(card.diagnostics).toEqual([expect.stringContaining("its stage is unknown")]);
    expect(
      await work.act(companion, {
        action: "start-manual",
        workset: "acme-a",
        members: card.memberNames,
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("its stage is unknown") });
  });

  test("published work says its stage is unknown while the changes are unreadable", async () => {
    write(companion, "openspec/changes/archive/2026-12-21-acme-login/proposal.md", "# Acme\n");
    idea("acme-login");
    const cardWith = async (input: { shipped: StudioShippedChange[]; changesProblem?: string }) => {
      const work = createWorkServices({
        inputFor: async () => ({ allowedAgents: ["claude"], changes: [], ...input }),
      });
      return (await work.work(companion)).cards[0]!;
    };
    const shipped = [{ anchor: "2026-12-21-acme-login" } as StudioShippedChange];
    expect(await cardWith({ shipped })).toMatchObject({ done: true, diagnostics: [] });
    expect(await cardWith({ shipped: [], changesProblem: "openspec list failed" })).toMatchObject({
      offers: [],
      needsYou: false,
      diagnostics: [expect.stringContaining("its stage is unknown")],
    });
  });

  test("a companion without openspec gets no missing-skill problem", async () => {
    write(
      companion,
      ".mate/config/framework.yaml",
      "allowedAgents: [claude]\ncapabilities:\n  - name: rtk\n",
    );
    fs.rmSync(path.join(companion, ".claude/skills/mate-propose-change"), { recursive: true });
    const handler = handlerFor();
    await act(handler, { action: "capture", text: "Acme audit log." });
    const card = (await handler.services.work(digest)).cards[0]!;
    expect(card.offers.map((offer) => offer.action)).toEqual(["explore-workset"]);
    expect(card.diagnostics).toEqual([]);
    handler.close();
  });

  test("a card names the one skill its prompt lacks", async () => {
    writeChange(companion, "acme-login");
    fs.rmSync(path.join(companion, ".claude/skills/mate-apply-change"), { recursive: true });
    const handler = handlerFor();
    const work = await handler.services.work(digest);
    const problem = expect.stringMatching(/lack the mate-apply-change skill.*mate companion setup/);
    expect(work.promptProblem).toBeUndefined();
    expect(work.cards[0]).toMatchObject({ offers: [], diagnostics: [problem] });
    expect(
      await act(handler, {
        action: "start-manual",
        workset: "acme-login",
        members: ["acme-login"],
      }),
    ).toEqual({ ok: true, offers: [], problems: [problem] });
    handler.close();
  });

  test("a broken companion config is named with its remedy", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    expect((await handler.services.work(digest)).promptProblem).toBeUndefined();
    write(companion, ".mate/config/framework.yaml", "<<<<<<< HEAD\nallowedAgents: [pi]\n");
    expect((await handler.services.work(digest)).promptProblem).toContain("framework.yaml");
    handler.close();
  });

  describe("in a companion that allows neither Claude Code nor OpenCode", () => {
    const skills = {
      claude: [],
      opencode: [],
      agents: ["mate-apply-change", "mate-explore-change", "mate-propose-change"],
    };
    const workFor = (allowedAgents: string[]) =>
      createWorkServices({
        inputFor: async () => ({
          allowedAgents,
          changes: [complete("acme-login")],
          shipped: [],
          skills,
        }),
      });
    const start = (allowedAgents: string[]) =>
      workFor(allowedAgents).act(companion, {
        action: "start-manual",
        workset: "acme-login",
        members: ["acme-login"],
      });

    test("pi gets a prompt that names no runtime", async () => {
      writeChange(companion, "acme-login");
      const { cards } = await workFor(["pi"]).work(companion);
      const prompts = { shared: "Use the mate-apply-change skill on change acme-login." };
      expect(cards.find((each) => each.id === "acme-login")?.offers).toMatchObject([{ prompts }]);
      expect(await start(["pi"])).toMatchObject({ ok: true, offers: [{ prompts }] });
    });

    test("without any allowed runtime there is no prompt", async () => {
      writeChange(companion, "acme-login");
      expect(await start([])).toEqual({ ok: true, offers: [] });
    });

    test("an incomplete plan is refused without a prompt too", async () => {
      writeChange(companion, "acme-login");
      fs.rmSync(path.join(companion, "openspec/changes/acme-login/tasks.md"));
      expect(await start([])).toMatchObject({ ok: false, kind: "conflict" });
    });
  });
});

describe("guards", () => {
  test("unknown companions and Worksets are refused", async () => {
    const handler = handlerFor();
    await expect(
      handler.services.workAction("0".repeat(digest.length), { action: "refresh" }),
    ).rejects.toThrow("no registered companion");
    expect(
      await act(handler, { action: "start-manual", workset: "acme-nope", members: [] }),
    ).toMatchObject({ ok: false, kind: "prerequisite" });
    handler.close();
  });

  test("a stale claim and another owner's start are refused on the server", async () => {
    writeChange(teammate, "acme-login");
    commitAll(teammate, "propose");
    git(teammate, "push", "-q", "origin", "main");
    git(teammate, "push", "-q", "origin", "HEAD:refs/heads/mate/inbox");
    git(companion, "pull", "-q", "origin", "main");
    const handler = handlerFor();
    await act(handler, { action: "refresh" });
    expect(
      await act(handler, {
        action: "start-manual",
        workset: "acme-login",
        members: ["acme-login"],
      }),
    ).toMatchObject({ ok: false, reason: "claim it first" });
    const stale = await act(handler, {
      action: "claim",
      workset: "acme-login",
      members: ["acme-other"],
      key: "c1",
    });
    expect(stale).toMatchObject({ ok: false, kind: "stale" });

    const { updateClaim } = await import("../../../lib/workset/transactions");
    await updateClaim(teammate, {
      action: "claim",
      members: ["acme-login"],
      operator: { id: "mate@acme.test", label: "Acme Teammate" },
      transactionId: "tx-teammate",
    });
    await act(handler, { action: "refresh" });
    const bypass = await act(handler, {
      action: "start-manual",
      workset: "acme-login",
      members: ["acme-login"],
    });
    expect(bypass).toMatchObject({ ok: false, kind: "access", reason: "claimed by Acme Teammate" });
    handler.close();
  });

  test("work in progress here that another owner claimed offers no prompt", async () => {
    writeChange(teammate, "acme-login");
    commitAll(teammate, "propose");
    git(teammate, "push", "-q", "origin", "main");
    git(teammate, "push", "-q", "origin", "HEAD:refs/heads/mate/inbox");
    git(companion, "pull", "-q", "origin", "main");
    const working = path.join(team.root, `${path.basename(companion)}-web`);
    git(
      working,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@acme.test",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    );
    git(working, "checkout", "-q", "-b", "workset/acme-login");
    write(
      companion,
      "openspec/changes/acme-login/delivery.yaml",
      "version: 1\nchange: acme-login\ndeliveries:\n  - repository: acme/web\n    branch: workset/acme-login\n",
    );
    const { updateClaim } = await import("../../../lib/workset/transactions");
    await updateClaim(teammate, {
      action: "claim",
      members: ["acme-login"],
      operator: { id: "mate@acme.test", label: "Acme Teammate" },
      transactionId: "tx-teammate",
    });
    const handler = handlerFor();
    await act(handler, { action: "refresh" });
    const card = (await handler.services.work(digest)).cards.find((c) => c.id === "acme-login")!;
    expect(card).toMatchObject({
      bucket: "local",
      claim: { kind: "other" },
      progress: { kind: "here" },
      offers: [],
    });
    expect(card.actions["start-manual"]).toBe("claimed by Acme Teammate");
    handler.close();
  });

  async function leftoverCard(edit?: string) {
    const specBase = "a".repeat(40);
    const record = `version: 1\nchange: acme-login\nstate: submitted\ndeliveries: []\nspecBase: ${specBase}\n`;
    const archive = "openspec/changes/archive/2026-12-20-acme-login";
    writeChange(companion, "acme-login");
    fs.cpSync(path.join(companion, "openspec/changes/acme-login"), path.join(companion, archive), {
      recursive: true,
    });
    write(companion, `${archive}/delivery.yaml`, record);
    commitAll(companion, "publish acme-login");
    write(companion, "openspec/changes/acme-login/delivery.yaml", record);
    if (edit) write(companion, "openspec/changes/acme-login/proposal.md", edit);
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [complete("acme-login")],
        shipped: [
          {
            name: "acme-login",
            anchor: "2026-12-20-acme-login",
            archivedOn: "2026-12-20",
            specs: [],
            hasProposal: true,
          },
        ],
      }),
    });
    return (await work.work(companion)).cards.find((entry) => entry.id === "acme-login");
  }

  test("a submitted leftover with a published archive of the same spec base is delivered", async () => {
    const card = await leftoverCard();
    expect(card?.members[0]).toMatchObject({ name: "acme-login", delivered: true });
    expect(card?.members[0]?.problem).toBeUndefined();
    expect(card?.needsYou).toBe(false);
  });

  test("an edited leftover is delivered, names the edit and its remedy, and needs a person", async () => {
    const card = await leftoverCard("# Acme login, edited\n");
    expect(card?.members[0]).toMatchObject({
      delivered: true,
      problem:
        "openspec/changes/acme-login/ was edited after it was submitted; submit acme-login again or delete the folder",
    });
    expect(card?.needsYou).toBe(true);
  });

  test("a Workset whose changes are all published offers no prompt", async () => {
    write(companion, "openspec/changes/archive/2026-12-20-acme-login/proposal.md", "# Acme\n");
    write(
      companion,
      ".mate/scratchpad/acme-a.yaml",
      "id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [acme-login]\ncreatedAt: 2026-12-21T00:00:00.000Z\n",
    );
    const work = createWorkServices({
      inputFor: async () => ({
        allowedAgents: ["claude"],
        changes: [],
        shipped: [
          {
            name: "acme-login",
            anchor: "2026-12-20-acme-login",
            archivedOn: "2026-12-20",
            specs: [],
            hasProposal: true,
          },
        ],
        skills: {
          claude: ["mate-explore-change", "mate-propose-change"],
          opencode: [],
          agents: [],
        },
      }),
    });
    const card = (await work.work(companion)).cards.find((each) => each.id === "acme-a");
    expect(card).toMatchObject({ done: true, stage: "done", offers: [] });
  });

  test("share preview then a changed artifact makes the confirmation stale", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    const preview = await act(handler, { action: "share-preview", workset: "acme-login" });
    if (!preview.ok || !preview.preview) throw new Error(JSON.stringify(preview));
    write(companion, "openspec/changes/acme-login/tasks.md", "- [ ] 1.1 Changed\n");
    const shared = await act(handler, {
      action: "share",
      workset: "acme-login",
      hash: preview.preview.hash,
      key: "share-1",
    });
    expect(shared).toMatchObject({ ok: false, kind: "stale" });
    handler.close();
  });

  test("shared work is available in Remote work until claimed, then it is Local work", async () => {
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    const preview = await act(handler, { action: "share-preview", workset: "acme-login" });
    if (!preview.ok || !preview.preview) throw new Error(JSON.stringify(preview));
    expect(
      await act(handler, {
        action: "share",
        workset: "acme-login",
        hash: preview.preview.hash,
        key: "share-2",
      }),
    ).toEqual({ ok: true });
    const cardOf = async () =>
      (await handler.services.work(digest)).cards.find((entry) => entry.id === "acme-login");
    expect(await cardOf()).toMatchObject({ bucket: "remote", claim: { kind: "none" } });
    expect(
      await act(handler, {
        action: "claim",
        workset: "acme-login",
        members: ["acme-login"],
        key: "c2",
      }),
    ).toEqual({ ok: true });
    await act(handler, { action: "refresh" });
    expect(await cardOf()).toMatchObject({ bucket: "local", claim: { kind: "mine" } });
    handler.close();
  });

  test("claimed work this checkout lacks offers no prompt until it is taken", async () => {
    git(teammate, "switch", "-q", "-c", "mate/inbox");
    writeChange(teammate, "acme-login");
    commitAll(teammate, "propose acme-login");
    git(teammate, "push", "-q", "origin", "mate/inbox");
    const handler = handlerFor();
    expect(await act(handler, { action: "refresh" })).toEqual({ ok: true });
    expect(
      await act(handler, {
        action: "claim",
        workset: "acme-login",
        members: ["acme-login"],
        key: "c3",
      }),
    ).toMatchObject({ ok: true });
    const card = (await handler.services.work(digest)).cards.find(
      (entry) => entry.id === "acme-login",
    );
    expect(card).toMatchObject({ bucket: "local", sharing: { remoteOnly: true }, offers: [] });
    handler.close();
  });

  test("a claim from a checkout holding part of the inbox Workset covers the whole group", async () => {
    git(teammate, "switch", "-q", "-c", "mate/inbox");
    writeChange(teammate, "acme-login");
    writeChange(teammate, "acme-audit", { dependsOn: ["acme-login"] });
    commitAll(teammate, "propose");
    git(teammate, "push", "-q", "origin", "mate/inbox");
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    await act(handler, { action: "refresh" });
    const card = (await handler.services.work(digest)).cards.find(
      (entry) => entry.id === "acme-login",
    )!;
    expect(
      await act(handler, {
        action: "claim",
        workset: card.id,
        members: card.claimMemberNames,
        key: "c4",
      }),
    ).toEqual({ ok: true, needsTake: ["acme-audit"] });
    handler.close();
  });

  test("a group claimed in part is a conflict on the half this checkout holds", async () => {
    git(teammate, "switch", "-q", "-c", "mate/inbox");
    writeChange(teammate, "acme-login");
    writeChange(teammate, "acme-audit", { dependsOn: ["acme-login"] });
    write(
      teammate,
      "openspec/changes/acme-audit/owner.yaml",
      "owner:\n  id: mate@acme.test\n  label: Acme Teammate\n",
    );
    commitAll(teammate, "propose");
    git(teammate, "push", "-q", "origin", "mate/inbox");
    writeChange(companion, "acme-login");
    const handler = handlerFor();
    await act(handler, { action: "refresh" });
    const card = (await handler.services.work(digest)).cards.find(
      (entry) => entry.id === "acme-login",
    )!;
    expect(card.claim.kind).toBe("conflict");
    expect(card.actions.claim).not.toBeNull();
    handler.close();
  });

  test("server-function writes need Studio's token and origin before any service runs", async () => {
    let reached = 0;
    const app: StudioApp = {
      clientDir: team.root,
      fetch: async () => {
        reached += 1;
        return new Response("ok");
      },
    };
    const handler = handlerFor({ token: "acme-token", app });
    const call = (headers: Record<string, string>) =>
      handler(
        new Request("http://localhost/_serverFn/work", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: "{}",
        }),
      );
    expect((await call({ origin: "http://localhost" }))?.status).toBe(401);
    expect(
      (await call({ origin: "http://evil.test", cookie: "mate_studio_80=acme-token" }))?.status,
    ).toBe(403);
    expect(reached).toBe(0);
    handler.close();
  });
});
