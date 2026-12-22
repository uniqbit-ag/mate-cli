import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { activeMembers, readWorkInventory } from "./inventory";
import { git, initRepo } from "../../../test/git-checkouts";
import { updateSubmittedFolders } from "../../runtime/companion-git-state";
import { folderDigest } from "../../runtime/submitted-arrivals";
import type { WorksetRecord } from "./record";
import { changeStage } from "./stage";
import {
  type ActiveChangeState,
  collectChangeFacts,
  declaredChanges,
  readWorksetStages,
  type WorksetStageSources,
} from "./stages";

const workset = (
  id: string,
  changes: string[],
  stage: WorksetRecord["stage"] = "ready",
): WorksetRecord => ({
  id,
  title: id,
  intent: "",
  repositories: ["acme/web"],
  changes,
  stage,
  createdAt: "",
  extra: {},
});

const planned: ActiveChangeState = {
  name: "acme-planned",
  artifacts: [
    { id: "specs", status: "done" },
    { id: "tasks", status: "done" },
  ],
};

function sources(overrides: Partial<WorksetStageSources> = {}): WorksetStageSources {
  return {
    activeChanges: async () => [
      planned,
      { ...planned, name: "acme-applying", completedTasks: 2 },
      { name: "acme-drafting", artifacts: [{ id: "specs", status: "ready" }] },
    ],
    publishedAnchors: async () => ["2026-10-01-acme-shipped"],
    archiveAnchors: async () => ["2026-10-01-acme-shipped", "2026-10-02-acme-merged"],
    archiveMergeSettled: async (_companion, anchor) => anchor !== "2026-10-03-acme-unmerged",
    activeDelivery: async () => ({ submitted: false, status: "waiting" }),
    submittedChanges: async () => [],
    ...overrides,
  };
}

async function stagesOf(records: WorksetRecord[], overrides: Partial<WorksetStageSources> = {}) {
  const { worksets } = await readWorksetStages(
    "/companions/acme",
    sources({ readWorksets: async () => ({ worksets: records, problems: [] }), ...overrides }),
  );
  return worksets.map(({ record, derived }) => [record.id, derived.stage, derived.problems]);
}

describe("reading Workset stages", () => {
  test("a companion without Worksets calls no source", async () => {
    let calls = 0;
    const counted = async () => {
      calls++;
      return [];
    };
    const read = await readWorksetStages("/companions/acme", {
      readWorksets: async () => ({
        worksets: [],
        problems: [{ path: ".mate/scratchpad/x.yaml", reason: "bad" }],
      }),
      activeChanges: counted,
      publishedAnchors: counted,
      archiveAnchors: counted,
      archiveMergeSettled: async () => {
        calls++;
        return true;
      },
    });
    expect(read).toEqual({
      worksets: [],
      problems: [{ path: ".mate/scratchpad/x.yaml", reason: "bad" }],
    });
    expect(calls).toBe(0);
  });

  test("active changes give propose, the Human Reviews or apply", async () => {
    expect(
      await stagesOf([
        workset("acme-a", ["acme-drafting"]),
        workset("acme-b", ["acme-planned"]),
        workset("acme-c", ["acme-applying"]),
      ]),
    ).toEqual([
      ["acme-a", "propose", []],
      ["acme-b", "human-review", []],
      ["acme-c", "apply", []],
    ]);
  });

  test("archives give waiting for merge, publish or Done", async () => {
    expect(
      await stagesOf(
        [
          workset("acme-a", ["acme-unmerged"]),
          workset("acme-b", ["acme-merged"]),
          workset("acme-c", ["acme-shipped"]),
        ],
        {
          archiveAnchors: async () => [
            "2026-10-01-acme-shipped",
            "2026-10-02-acme-merged",
            "2026-10-03-acme-unmerged",
          ],
        },
      ),
    ).toEqual([
      ["acme-a", "merge-wait", []],
      ["acme-b", "publish", []],
      ["acme-c", "done", []],
    ]);
  });

  describe("a submitted change, still active", () => {
    const submitted = (
      local: "waiting" | "merged",
      pending: Partial<WorksetStageSources> = {},
    ): Partial<WorksetStageSources> => ({
      activeDelivery: async (_companion, change) => ({
        submitted: change === "acme-applying",
        status: local,
      }),
      ...pending,
    });
    const linked = [workset("acme-a", ["acme-applying"])];

    test("waits for merge, then for publication", async () => {
      expect(await stagesOf(linked, submitted("waiting"))).toEqual([["acme-a", "merge-wait", []]]);
      expect(await stagesOf(linked, submitted("merged"))).toEqual([["acme-a", "publish", []]]);
    });

    test("a merge recorded on the pending branch only is publish", async () => {
      const pending = submitted("waiting", {
        submittedChanges: async () => [{ name: "acme-applying", delivery: { status: "merged" } }],
      });
      expect(await stagesOf(linked, pending)).toEqual([["acme-a", "publish", []]]);
    });

    test("an unreadable pending branch falls back to the local record", async () => {
      const unreadable = {
        submittedChanges: async () => {
          throw new Error("no pending branch");
        },
      };
      expect(await stagesOf(linked, submitted("merged", unreadable))).toEqual([
        ["acme-a", "publish", []],
      ]);
      expect(await stagesOf(linked, submitted("waiting", unreadable))).toEqual([
        ["acme-a", "merge-wait", []],
      ]);
    });

    test("the pending branch is not read while nothing is submitted", async () => {
      let reads = 0;
      await stagesOf(linked, {
        submittedChanges: async () => {
          reads++;
          return [];
        },
      });
      expect(reads).toBe(0);
    });
  });

  test("a Workset sits at its least advanced change", async () => {
    expect(await stagesOf([workset("acme-a", ["acme-shipped", "acme-planned"])])).toEqual([
      ["acme-a", "human-review", []],
    ]);
  });

  test("missing and doubly claimed changes become problems", async () => {
    expect(
      await stagesOf([
        workset("acme-a", ["acme-gone"]),
        workset("acme-b", ["acme-planned"]),
        workset("acme-c", ["acme-planned"]),
      ]),
    ).toEqual([
      ["acme-a", "propose", ["acme-gone is neither active nor archived"]],
      ["acme-b", "propose", ["acme-planned is also listed by acme-c"]],
      ["acme-c", "propose", ["acme-planned is also listed by acme-b"]],
    ]);
  });

  test("a Workset with no change keeps its record's stage", async () => {
    expect(await stagesOf([workset("acme-a", [], "explore")])).toEqual([["acme-a", "explore", []]]);
  });
});

describe("submitted changes", () => {
  let companion: string;

  beforeEach(async () => {
    companion = await fs.mkdtemp(path.join(os.tmpdir(), "acme-stages-"));
  });

  afterEach(() => fs.rm(companion, { recursive: true, force: true }));

  test("a change its record marks submitted waits for its merge", async () => {
    const dir = path.join(companion, "openspec", "changes", "acme-applying");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "delivery.yaml"),
      "version: 1\nchange: acme-applying\nstate: submitted\ndeliveries: []\n",
    );
    const facts = await collectChangeFacts(
      companion,
      [{ name: "acme-applying", kind: "active" }],
      [{ ...planned, name: "acme-applying", completedTasks: 2 }],
      new Set(),
    );
    expect(changeStage(facts.get("acme-applying")!)).toBe("merge-wait");
  });

  test("a change only the pending branch holds waits for its merge", async () => {
    const facts = await collectChangeFacts(
      companion,
      [{ name: "acme-teammate", kind: "active" }],
      [],
      new Set(),
      { submitted: new Set(["acme-teammate"]) },
    );
    expect(changeStage(facts.get("acme-teammate")!)).toBe("merge-wait");
  });
});

describe("Worksets linking a declared artifact type's work", () => {
  let companion: string;
  const RESEARCH_TYPE =
    "version: 1\nartifacts:\n  research:\n    change: research/{name}/\n    archive: notes/research/{id}/\n    delivery: none\n    reviews: { brief: brief.md, answer: answer.md }\n    publish:\n      apply: { builtin: archive-only }\n";
  const RESEARCH_PATH =
    "version: 1\nstages:\n  - id: research\n    steps: [{ skill: acme-research }]\n  - id: review\n    review: [brief]\n  - id: answer\n    steps: [{ skill: acme-answer }]\n  - id: submit\n    artifact: research\n    steps: [{ skill: mate-submit-change }]\n  - id: publish\n    steps: [{ skill: mate-publish-artifact }]\n";

  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(companion, file)), { recursive: true });
    await fs.writeFile(path.join(companion, file), text);
  };

  beforeEach(async () => {
    companion = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acme-declared-")));
    await write(".mate/config/framework.yaml", 'engines:\n  mate: ">=1.0.2-canary.11"\n');
    await write(".mate/config/workflow.yaml", RESEARCH_TYPE);
    await write(".mate/config/workflows/research.yaml", RESEARCH_PATH);
    await write("research/acme-question/brief.md", "# Brief\n");
    await write("research/acme-question/delivery-path.yaml", "path: research\n");
  });

  afterEach(() => fs.rm(companion, { recursive: true, force: true }));

  const record = (steps: string, state = "", deliveries = "deliveries: []\n") =>
    fs.writeFile(
      path.join(companion, "research", "acme-question", "delivery.yaml"),
      `version: 1\nchange: acme-question\n${state}stages:\n${steps}${deliveries}`,
    );

  const archive = async () => {
    await fs.mkdir(path.join(companion, "notes", "research"), { recursive: true });
    await fs.rename(
      path.join(companion, "research", "acme-question"),
      path.join(companion, "notes", "research", "2026-12-21-acme-question"),
    );
  };

  async function derivedOf(
    overrides: Partial<WorksetStageSources> = {},
    changes = ["acme-question"],
  ) {
    const { worksets } = await readWorksetStages(companion, {
      readWorksets: async () => ({ worksets: [workset("acme-a", changes)], problems: [] }),
      activeChanges: async () => [],
      publishedAnchors: async () => [],
      archiveAnchors: async () => [],
      submittedChanges: async () => [],
      archiveCommitted: async () => true,
      ...overrides,
    });
    return worksets[0]!.derived;
  }

  test("work at its review waits for a person, named by what is reviewed", async () => {
    await record("  research:\n    - acme-research\n");
    expect(await derivedOf()).toEqual({
      stage: "human-review",
      label: "Review brief",
      turn: "human",
      problems: [],
    });
  });

  test("work past its review is being built; work before it is being proposed", async () => {
    await record("  research:\n    - acme-research\n  answer:\n    - acme-answer\n");
    expect((await derivedOf()).stage).toBe("apply");
    await fs.rm(path.join(companion, "research", "acme-question", "delivery.yaml"));
    expect((await derivedOf()).stage).toBe("propose");
  });

  test("on a path without a review, work past its first stage is being built", async () => {
    await write(
      ".mate/config/workflows/research.yaml",
      RESEARCH_PATH.replace("  - id: review\n    review: [brief]\n", ""),
    );
    await record("  research:\n    - acme-research\n");
    expect((await derivedOf()).stage).toBe("apply");
    await fs.rm(path.join(companion, "research", "acme-question", "delivery.yaml"));
    expect((await derivedOf()).stage).toBe("propose");
  });

  test("on a path reviewed only after its work, work past its first stage is being built", async () => {
    await write(
      ".mate/config/workflows/research.yaml",
      RESEARCH_PATH.replace("  - id: review\n    review: [brief]\n", "").replace(
        "  - id: submit\n",
        "  - id: review\n    review: [brief]\n  - id: submit\n",
      ),
    );
    await record("  research:\n    - acme-research\n");
    expect(await derivedOf()).toMatchObject({ stage: "apply", label: "Answer" });
    await fs.rm(path.join(companion, "research", "acme-question", "delivery.yaml"));
    expect((await derivedOf()).stage).toBe("propose");
  });

  test("on a path whose work stages are all optional, work past its first stage is being built", async () => {
    await write(
      ".mate/config/workflows/research.yaml",
      RESEARCH_PATH.replace("  - id: review\n    review: [brief]\n", "")
        .replace("  - id: research\n", "  - id: research\n    optional: true\n")
        .replace("  - id: answer\n", "  - id: answer\n    optional: true\n"),
    );
    await record("  research:\n    - acme-research\n");
    expect((await derivedOf()).stage).toBe("apply");
  });

  test("submitted work without delivery is ready to publish; its committed record is done", async () => {
    await record("  research:\n    - acme-research\n", "state: submitted\n");
    expect((await derivedOf()).stage).toBe("publish");
    await archive();
    expect(await derivedOf()).toMatchObject({ stage: "done", problems: [] });
  });

  test("an archived record not yet committed is not published", async () => {
    await record("  research:\n    - acme-research\n", "state: submitted\n");
    await archive();
    expect(
      await derivedOf({
        archiveCommitted: async (_, folder) => folder !== "notes/research/2026-12-21-acme-question",
      }),
    ).toMatchObject({ stage: "publish", turn: "agent" });
  });

  test("submitted work with a delivery waits for the merge its pending branch records", async () => {
    await write(".mate/config/workflow.yaml", RESEARCH_TYPE.replace("    delivery: none\n", ""));
    await record(
      "  research:\n    - acme-research\n",
      "state: submitted\n",
      "deliveries:\n  - repository: acme/web\n    branch: acme-branch\n",
    );
    expect((await derivedOf()).stage).toBe("merge-wait");
    const asked: Array<string | undefined> = [];
    expect(
      (
        await derivedOf({
          submittedChanges: async (_, type) => {
            asked.push(type?.name);
            return [{ name: "acme-question", delivery: { status: "merged" } }];
          },
        })
      ).stage,
    ).toBe("publish");
    expect(asked).toEqual(["research"]);
  });

  test("dropped work counts for nothing and is named", async () => {
    await record("  research:\n    - acme-research\n", "state: dropped\n");
    expect(await derivedOf()).toMatchObject({
      stage: "propose",
      problems: ["acme-question is dropped"],
    });
  });

  test("work on an undeclared path is named by its path problem", async () => {
    await write("research/acme-question/delivery-path.yaml", "path: gone\n");
    const { problems } = await derivedOf();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("acme-question follows gone");
  });

  test("an unreadable Delivery Record is named, not placed at the first stage", async () => {
    await write("research/acme-question/delivery.yaml", "version: [\n");
    const { problems } = await derivedOf();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("acme-question: ");
  });

  test("an archived record links by its record id", async () => {
    await record("  research:\n    - acme-research\n", "state: submitted\n");
    await archive();
    const declared = await declaredChanges(companion, ["acme-question"], {
      archiveCommitted: async () => true,
    });
    expect(declared.get("acme-question")?.linked).toEqual({
      name: "acme-question",
      kind: "archived",
      anchor: "2026-12-21-acme-question",
    });
  });

  test("an archived record is published once Git holds it committed", async () => {
    await record("  research:\n    - acme-research\n", "state: submitted\n");
    await archive();
    git(companion, "init", "-q");
    const real = { archiveCommitted: undefined };
    expect((await derivedOf(real)).stage).toBe("publish");
    git(companion, "add", "-A");
    git(companion, "commit", "-qm", "acme");
    expect((await derivedOf(real)).stage).toBe("done");
  });

  test("an archived record with uncommitted edits is not published in a nested companion", async () => {
    await record("  research:\n    - acme-research\n", "state: submitted\n");
    await archive();
    const outer = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acme-outer-")));
    const nested = path.join(outer, "sub", "companion");
    await fs.mkdir(path.dirname(nested), { recursive: true });
    await fs.rename(companion, nested);
    companion = nested;
    try {
      git(outer, "init", "-q");
      git(outer, "add", "-A");
      git(outer, "commit", "-qm", "acme");
      const real = { archiveCommitted: undefined };
      expect((await derivedOf(real)).stage).toBe("done");
      await fs.writeFile(
        path.join(nested, "notes", "research", "2026-12-21-acme-question", "brief.md"),
        "# Edited\n",
      );
      expect((await derivedOf(real)).stage).toBe("publish");
    } finally {
      await fs.rm(outer, { recursive: true, force: true });
    }
  });

  test("the Work inventory resolves declared members with their facts", async () => {
    await write(
      ".mate/scratchpad/acme-a.yaml",
      "id: acme-a\ntitle: acme-a\nintent: ''\nstage: ready\nrepositories: [acme/web]\nchanges: [acme-question]\ncreatedAt: 2026-12-21T00:00:00.000Z\n",
    );
    await record("  research:\n    - acme-research\n");
    const inventory = await readWorkInventory(companion);
    const entry = inventory.worksets.find((each) => each.id === "acme-a");
    expect(entry?.members).toEqual([
      { name: "acme-question", kind: "active", artifactType: "research" },
    ]);
    expect(activeMembers(entry!)).toEqual([]);
    expect(entry?.diagnostics).toEqual([]);
    expect(inventory.declared.get("acme-question")?.facts?.pathStage).toBe("human-review");
  });

  test("published work of a type without an archive is done by its trailer", async () => {
    await write(
      ".mate/config/workflow.yaml",
      RESEARCH_TYPE.replace(
        "    archive: notes/research/{id}/\n",
        "    published: [notes/index.md]\n",
      ).replace("{ builtin: archive-only }", '{ run: "acme-merge {change}" }'),
    );
    await fs.rm(path.join(companion, "research", "acme-question"), { recursive: true });
    git(companion, "init", "-q");
    git(companion, "add", "-A");
    git(companion, "commit", "-qm", "acme");
    expect((await derivedOf()).problems).toEqual(["acme-question is neither active nor archived"]);
    git(
      companion,
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "publish\n\nMate-Artifact: research/2026-12-21-acme-question",
    );
    expect(await derivedOf()).toMatchObject({ stage: "done", problems: [] });
  });

  test("a name no type holds stays missing", async () => {
    expect((await derivedOf({}, ["acme-gone"])).problems).toEqual([
      "acme-gone is neither active nor archived",
    ]);
  });
});

describe("a submitted folder left over after its publication", () => {
  const SPEC_BASE = "a".repeat(40);
  const NEWER_SPEC_BASE = "b".repeat(40);
  const ANCHOR = "2026-12-20-acme-login";
  let root: string;
  let companion: string;

  const record = (specBase?: string): string =>
    `version: 1\nchange: acme-login\nstate: submitted\ndeliveries: []\n${specBase ? `specBase: ${specBase}\n` : ""}`;

  async function writeFolder(relative: string, specBase?: string): Promise<void> {
    const dir = path.join(companion, ...relative.split("/"));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "proposal.md"), "# Acme login\n");
    await fs.writeFile(path.join(dir, "delivery.yaml"), record(specBase));
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-leftover-"));
    companion = initRepo(path.join(root, "acme-companion"));
    await writeFolder(`openspec/changes/archive/${ANCHOR}`, SPEC_BASE);
    git(companion, "add", "-A");
    git(companion, "commit", "-q", "-m", "publish acme-login");
  });

  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  async function stageOf(
    published: string[] = [ANCHOR],
    submittedChanges: WorksetStageSources["submittedChanges"] = async () => [],
  ) {
    const { worksets } = await readWorksetStages(companion, {
      readWorksets: async () => ({ worksets: [workset("acme-a", ["acme-login"])], problems: [] }),
      activeChanges: async () => [{ ...planned, name: "acme-login", completedTasks: 2 }],
      publishedAnchors: async () => published,
      submittedChanges,
    });
    return [worksets[0]!.derived.stage, worksets[0]!.derived.problems];
  }

  test("an unchanged leftover with a published archive of the same spec base is Done", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    expect(await stageOf()).toEqual(["done", []]);
  });

  test("an edited leftover is Done and a problem naming its folder", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    await fs.writeFile(
      path.join(companion, "openspec", "changes", "acme-login", "proposal.md"),
      "# Acme login, edited\n",
    );
    expect(await stageOf()).toEqual([
      "done",
      [
        "openspec/changes/acme-login/ was edited after it was submitted; submit acme-login again or delete the folder",
      ],
    ]);
  });

  test("a leftover whose claim alone differs from its archive is not edited", async () => {
    await fs.writeFile(
      path.join(companion, "openspec", "changes", "archive", ANCHOR, "owner.yaml"),
      "operator: acme-a\n",
    );
    git(companion, "add", "-A");
    git(companion, "commit", "-q", "-m", "claim");
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    await fs.writeFile(
      path.join(companion, "openspec", "changes", "acme-login", "owner.yaml"),
      "operator: acme-b\n",
    );
    expect(await stageOf()).toEqual(["done", []]);
  });

  test("an edited leftover submitted again waits for its merge", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    const dir = path.join(companion, "openspec", "changes", "acme-login");
    await fs.writeFile(path.join(dir, "proposal.md"), "# Acme login, edited\n");
    updateSubmittedFolders(companion, {
      "openspec/changes/acme-login": {
        digest: await folderDigest(dir),
        content: await folderDigest(dir, ["proposal.md"]),
        submittedAt: "2026-12-21T10:00:00.000Z",
      },
    });
    expect(await stageOf()).toEqual(["merge-wait", []]);
  });

  test("an edited leftover an earlier Mate submitted again waits for its merge", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    const dir = path.join(companion, "openspec", "changes", "acme-login");
    await fs.writeFile(path.join(dir, "proposal.md"), "# Acme login, edited\n");
    updateSubmittedFolders(companion, {
      "openspec/changes/acme-login": {
        digest: await folderDigest(dir),
        submittedAt: "2026-12-21T10:00:00.000Z",
      },
    });
    expect(await stageOf()).toEqual(["merge-wait", []]);
  });

  test("a leftover edited after it was submitted again waits while the pending branch holds it", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    const dir = path.join(companion, "openspec", "changes", "acme-login");
    await fs.writeFile(path.join(dir, "proposal.md"), "# Acme login, edited twice\n");
    expect(
      await stageOf([ANCHOR], async () => [
        { name: "acme-login", delivery: { status: "waiting" } },
      ]),
    ).toEqual(["merge-wait", []]);
  });

  test("a leftover whose line endings alone differ from its archive is not edited", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    await fs.writeFile(
      path.join(companion, "openspec", "changes", "acme-login", "proposal.md"),
      "# Acme login\r\n",
    );
    expect(await stageOf()).toEqual(["done", []]);
  });

  test("a leftover removed while its stage is read is not reported as edited", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    const [, problems] = await stageOf([ANCHOR], async () => {
      await fs.rm(path.join(companion, "openspec", "changes", "acme-login"), { recursive: true });
      return [];
    });
    expect(problems).toEqual([]);
  });

  test("a reused name submitted again with a newer spec base waits for its merge", async () => {
    await writeFolder("openspec/changes/acme-login", NEWER_SPEC_BASE);
    expect(await stageOf()).toEqual(["merge-wait", []]);
  });

  test("an archive that is not published leaves the active folder's stage", async () => {
    await writeFolder("openspec/changes/acme-login", SPEC_BASE);
    expect(await stageOf([])).toEqual(["merge-wait", []]);
  });

  test("a leftover without a spec base keeps the active folder's stage", async () => {
    await writeFolder("openspec/changes/acme-login");
    expect(await stageOf()).toEqual(["merge-wait", []]);
  });
});
