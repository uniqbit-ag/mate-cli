import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { builtinWorkflow, parseWorkflow, type Workflow } from "./declaration";
import { NAMED_PATHS_VERSION } from "../../runtime/workflow/workflow";
import {
  findChangeInLinkedCompanions,
  onePath,
  openWork,
  pathChanges,
  type WorkItem,
} from "./work";

let companion: string;

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "acme-work-"));
});

afterEach(async () => {
  await fs.rm(companion, { recursive: true, force: true });
});

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(companion, file)), { recursive: true });
  await fs.writeFile(path.join(companion, file), content);
}

const NOTES: Workflow = (() => {
  const verdict = parseWorkflow(`version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    reviews: { brief: brief.md, plan: plan.md }
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: draft
    steps: [{ skill: acme-draft }]
  - id: plan-review
    review: schema
  - id: build
    steps: [{ skill: acme-build }]
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`);
  if (!verdict.ok) throw new Error(JSON.stringify(verdict.problems));
  return verdict.workflow!;
})();

async function found(workflow: Workflow, name: string): Promise<WorkItem> {
  const item = await openWork(companion, onePath(workflow)).find(name);
  if ("problem" in item) throw new Error(item.problem);
  return item;
}

describe("work input", () => {
  test("reads a built-in-type change's record, tasks, present artifacts and unmerged branches", async () => {
    const dir = "openspec/changes/acme-queue";
    await write(`${dir}/tasks.md`, "- [x] 1.1 Acme\n- [ ] 1.2 Acme\n- [ ] 1.3 Acme\n");
    await write(`${dir}/proposal.md`, "# Acme\n");
    await write(
      `${dir}/delivery.yaml`,
      [
        "version: 1",
        "change: acme-queue",
        "deliveries:",
        "  - repository: acme/shop",
        "    branch: workset/acme-queue",
        "stages:",
        "  propose: [mate-propose-change]",
        "",
      ].join("\n"),
    );

    const input = await (await found(builtinWorkflow(), "acme-queue")).input();

    expect(input).toEqual({
      progress: {
        steps: { propose: ["mate-propose-change"] },
        plan: { valid: true, totalTasks: 3, completedTasks: 1 },
      },
      subject: {
        name: "acme-queue",
        artifacts: [
          { id: "proposal", path: `${dir}/proposal.md` },
          { id: "tasks", path: `${dir}/tasks.md` },
        ],
        unmerged: ["workset/acme-queue"],
        pullRequest: true,
      },
    });
  });

  test("takes the plan's validity from the caller", async () => {
    await write("openspec/changes/acme-queue/tasks.md", "- [x] 1.1 Acme\n");

    const input = await (await found(builtinWorkflow(), "acme-queue")).input({ valid: false });

    expect(input.progress.plan?.valid).toBe(false);
  });

  test("a declared type's change has no plan and lists every declared review", async () => {
    await write("notes/acme-glossary/brief.md", "# Acme\n");

    const input = await (await found(NOTES, "acme-glossary")).input();

    expect(input).toEqual({
      progress: { steps: {} },
      subject: {
        name: "acme-glossary",
        artifacts: [
          { id: "brief", path: "notes/acme-glossary/brief.md" },
          { id: "plan", path: "notes/acme-glossary/plan.md" },
        ],
        unmerged: [],
        pullRequest: false,
      },
    });
  });

  test.each([
    ["a direct delivery", "    direct: true"],
    ["a merged branch", "    merge: { state: merged, source: git }"],
    ["a branch deleted on the remote", "    branchDeleted: true"],
  ])("%s awaits no pull request", async (_, line) => {
    await write(
      "openspec/changes/acme-fix/delivery.yaml",
      `version: 1\nchange: acme-fix\ndeliveries:\n  - repository: acme/shop\n    branch: main\n${line}\n`,
    );

    const { subject } = await (await found(builtinWorkflow(), "acme-fix")).input();

    expect(subject.pullRequest).toBe(false);
  });

  test("a branch deleted on the remote is no merge to wait for", async () => {
    await write(
      "openspec/changes/acme-fix/delivery.yaml",
      "version: 1\nchange: acme-fix\ndeliveries:\n  - repository: acme/shop\n    branch: workset/acme-fix\n    branchDeleted: true\n",
    );

    const { subject } = await (await found(builtinWorkflow(), "acme-fix")).input();

    expect(subject.unmerged).toEqual([]);
  });
});

describe("finding work", () => {
  test("a declared type's work is its change folders, recorded in place", async () => {
    await write("notes/acme-glossary/brief.md", "# Acme\n");
    await write("openspec/changes/acme-fix/tasks.md", "- [ ] 1.1 Acme\n");
    const work = openWork(companion, onePath(NOTES));

    expect(await work.names()).toEqual(["acme-glossary"]);
    await (await found(NOTES, "acme-glossary")).recordStep("draft", "acme-draft");

    const record = await fs.readFile(
      path.join(companion, "notes/acme-glossary/delivery.yaml"),
      "utf8",
    );
    expect(record).toContain("draft:");
    expect(record).toContain("acme-draft");
  });

  test("missing work names the expected path and the work that exists", async () => {
    await write("notes/acme-glossary/brief.md", "# Acme\n");

    expect(await openWork(companion, onePath(NOTES)).find("acme-glosary")).toEqual({
      problem:
        "acme-glosary has no change folder at notes/acme-glosary/; the changes are acme-glossary.",
      absent: true,
    });
    expect(await openWork(companion, onePath(builtinWorkflow())).find("acme-fix")).toEqual({
      problem: "acme-fix has no change folder at openspec/changes/acme-fix/; there are no changes.",
      absent: true,
    });
  });

  test("an archived change is no work", async () => {
    await write("openspec/changes/archive/2026-01-02-acme-fix/tasks.md", "- [x] 1.1 Acme\n");

    expect(await openWork(companion, onePath(builtinWorkflow())).find("acme-fix")).toHaveProperty(
      "problem",
    );
  });
});

describe("work on several paths", () => {
  const paths = () => ({
    default: builtinWorkflow(),
    named: new Map([["notes", { ...NOTES, file: ".mate/config/workflows/notes.yaml" }]]),
  });

  test("each change is found on its own path, across the types the paths submit", async () => {
    await write("openspec/changes/acme-fix/tasks.md", "- [ ] 1.1 Acme\n");
    await write("notes/acme-research/brief.md", "# Acme\n");
    await write(
      "notes/acme-research/delivery.yaml",
      "version: 1\nworkflow: notes\ndeliveries: []\n",
    );
    const work = openWork(companion, paths());

    expect(await work.names()).toEqual(["acme-fix", "acme-research"]);
    expect(await work.find("acme-fix")).toMatchObject({ path: "default" });
    expect(await work.find("acme-research")).toMatchObject({ path: "notes" });
  });

  test("a change whose path submits another type is reported, never placed", async () => {
    await write("notes/acme-research/brief.md", "# Acme\n");

    expect(await openWork(companion, paths()).find("acme-research")).toEqual({
      problem:
        "acme-research is a change of type acme-notes, but its path default submits openspec; the paths are default, notes.",
    });
  });

  test("a recorded path the companion does not declare is reported", async () => {
    await write(
      "openspec/changes/acme-fix/delivery.yaml",
      "version: 1\nworkflow: hotfix\ndeliveries: []\n",
    );

    expect(await openWork(companion, paths()).find("acme-fix")).toEqual({
      problem:
        "acme-fix follows hotfix, which the companion does not declare; the paths are default, notes.",
    });
  });
});

describe("findChangeInLinkedCompanions", () => {
  const inUse = () => path.join(companion, "acme-companion");
  const other = () => path.join(companion, "acme-feature-companion");
  const broken = () => path.join(companion, "acme-broken-companion");

  test("names the other companion that holds the change, skipping an unreadable one", async () => {
    await write("acme-feature-companion/openspec/changes/acme-change/tasks.md", "- [ ] 1.1 Acme\n");
    await write("acme-broken-companion/.mate/config/workflow.yaml", "stages: [");
    await write("acme-broken-companion/openspec/changes/acme-change/tasks.md", "- [ ] 1.1 Acme\n");

    expect(
      await findChangeInLinkedCompanions([inUse(), broken(), other()], "acme-change", inUse()),
    ).toEqual([other()]);
  });

  test("skips a companion without a workflow", async () => {
    await write("acme-feature-companion/.mate/config/framework.yaml", "capabilities: []\n");
    await write("acme-feature-companion/openspec/changes/acme-change/tasks.md", "- [ ] 1.1 Acme\n");

    expect(await findChangeInLinkedCompanions([inUse(), other()], "acme-change", inUse())).toEqual(
      [],
    );
  });

  test("names none when no other companion holds it active", async () => {
    await write("acme-companion/openspec/changes/acme-change/tasks.md", "- [ ] 1.1 Acme\n");
    await write(
      "acme-feature-companion/openspec/changes/archive/2026-01-02-acme-change/tasks.md",
      "- [x] 1.1 Acme\n",
    );

    expect(await findChangeInLinkedCompanions([inUse(), other()], "acme-change", inUse())).toEqual(
      [],
    );
  });
});

test("a path's changes are the active work of its submit type", async () => {
  const end = "  - id: publish\n    steps: [{ skill: mate-publish-artifact }]\n";
  const submit = (type: string) =>
    `  - id: submit\n    artifact: ${type}\n    steps: [{ skill: mate-submit-change }]\n${end}`;
  await write(
    ".mate/config/framework.yaml",
    `engines:\n  mate: ">=${NAMED_PATHS_VERSION}"\ncapabilities:\n  - name: openspec\n`,
  );
  await write(
    ".mate/config/workflow.yaml",
    `version: 1\nartifacts:\n  acme-notes:\n    change: notes/{name}/\n    published: [notes/index.md]\n    publish:\n      apply: { run: acme-notes merge }\nstages:\n${submit("openspec")}`,
  );
  await write(".mate/config/workflows/notes.yaml", `version: 1\nstages:\n${submit("acme-notes")}`);
  await write("openspec/changes/acme-fix/tasks.md", "- [ ] 1.1 Acme\n");
  await write("notes/acme-research/brief.md", "# Acme\n");

  expect(await pathChanges(companion)).toEqual(["acme-fix"]);
  expect(await pathChanges(companion, "notes")).toEqual(["acme-research"]);
});
