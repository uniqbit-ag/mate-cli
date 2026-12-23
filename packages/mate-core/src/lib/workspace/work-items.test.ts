import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { checkWorkflowText, loadWorkflowCatalog } from "./catalog";
import {
  BUGFIX,
  companion,
  removeTempFolders,
  tempFolder,
  WITH_COMMAND,
  write,
} from "../../../test/workspace-companion";
import { readRecordedPath } from "../delivery/record";
import type { WorkflowEntry } from "./entry";
import { WORKSPACE_STARTERS } from "./starters";
import {
  createWorkItem,
  openWorkItems,
  type FindWorkItemOptions,
  type WorkspaceWorkItem,
} from "./work-items";

afterEach(removeTempFolders);

async function entryOf(dir: string, id: string): Promise<WorkflowEntry> {
  const { workflows } = await loadWorkflowCatalog(dir);
  return workflows.find((entry) => entry.id === id)!;
}

async function caseReview(): Promise<WorkflowEntry> {
  const verdict = await checkWorkflowText("case-review", WORKSPACE_STARTERS["case-review"]);
  if (!verdict.ok) throw new Error("the starter is invalid");
  return verdict.workflow;
}

async function found(
  dir: string,
  entry: WorkflowEntry,
  name: string,
  options?: FindWorkItemOptions,
): Promise<WorkspaceWorkItem> {
  const item = await openWorkItems(dir, entry).find(name, options);
  if ("problem" in item) throw new Error(item.problem);
  return item;
}

const exists = (file: string) =>
  fs.lstat(file).then(
    () => true,
    () => false,
  );

describe("work items of a workspace workflow", () => {
  test("a folder a released application wrote opens with its steps and takes another", async () => {
    const dir = await companion({}, { openspec: false });
    await write(dir, "cases/active/acme-claim/intake.md", "# Claim\n");
    await write(dir, "cases/active/acme-claim/.mate-workflow", "case-review\n");
    await write(
      dir,
      "cases/active/acme-claim/delivery.yaml",
      "version: 1\nchange: acme-claim\nstages:\n  intake:\n    - case-intake\ndeliveries: []\n",
    );
    const entry = await caseReview();
    expect(await openWorkItems(dir, entry).names()).toEqual(["acme-claim"]);

    const item = await found(dir, entry, "acme-claim");
    const before = await item.read();
    expect(before.steps).toEqual({ intake: ["case-intake"] });
    expect(before.files[0]).toEqual({
      id: "intake",
      path: "cases/active/acme-claim/intake.md",
    });

    await item.recordStep("analysis", "case-analysis");
    const steps = { intake: ["case-intake"], analysis: ["case-analysis"] };
    expect((await item.read()).steps).toEqual(steps);
    const record = await fs.readFile(
      path.join(dir, "cases/active/acme-claim/delivery.yaml"),
      "utf8",
    );
    expect(parse(record)).toMatchObject({ change: "acme-claim", stages: steps });
    expect((await fs.readdir(path.join(dir, "cases/active/acme-claim"))).toSorted()).toEqual([
      ".mate-workflow",
      "delivery.yaml",
      "intake.md",
    ]);
  });

  test("a missing item is a problem", async () => {
    const dir = await companion({}, { openspec: false });
    expect(await openWorkItems(dir, await caseReview()).find("acme-claim")).toMatchObject({
      absent: true,
    });
  });
});

describe("a step is recorded inside the companion only", () => {
  const ITEM = "cases/active/acme-claim";

  test.each([
    ["delivery.yaml", "version: 1\nchange: acme-claim\ndeliveries: []\n"],
    ["delivery-path.yaml", "{}\n"],
  ])("refuses a %s that is a link to the outside, also a dangling one", async (name, body) => {
    const outside = await tempFolder();
    const dir = await companion({}, { openspec: false });
    await write(dir, `${ITEM}/intake.md`, "# Claim\n");
    const item = await found(dir, await caseReview(), "acme-claim");
    const target = path.join(outside, name);
    await fs.symlink(target, path.join(dir, ITEM, name));
    const refused = `${ITEM}/${name}: Target path resolves outside the companion.`;
    await expect(item.recordStep("intake", "case-intake")).rejects.toThrow(refused);
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.writeFile(target, body);
    await expect(item.recordStep("intake", "case-intake")).rejects.toThrow(refused);
    expect(await fs.readFile(target, "utf8")).toBe(body);
  });

  test("refuses an item folder that is a link to the outside", async () => {
    const outside = await tempFolder();
    const dir = await companion({}, { openspec: false });
    await write(dir, `${ITEM}/intake.md`, "# Claim\n");
    const item = await found(dir, await caseReview(), "acme-claim");
    await fs.rm(path.join(dir, ITEM), { recursive: true });
    await fs.symlink(outside, path.join(dir, ITEM));
    await expect(item.recordStep("intake", "case-intake")).rejects.toThrow(
      `${ITEM}: Target path resolves outside the companion.`,
    );
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe("work items of a code workflow", () => {
  async function changes(files: Record<string, string> = {}) {
    const dir = await companion({ "workflows/bugfix.yaml": BUGFIX, ...files });
    await write(dir, "openspec/changes/acme-login/proposal.md", "# Login\n");
    await write(dir, "openspec/changes/acme-fix/proposal.md", "# Fix\n");
    await write(dir, "openspec/changes/acme-fix/delivery-path.yaml", "path: bugfix\n");
    return dir;
  }

  test("a change belongs to the path it records, else to the default path", async () => {
    const dir = await changes();
    const bugfix = openWorkItems(dir, await entryOf(dir, "bugfix"));
    const standard = openWorkItems(dir, await entryOf(dir, "openspec"));
    expect(await bugfix.names()).toEqual(["acme-fix"]);
    expect(await standard.names()).toEqual(["acme-login"]);
    expect(await standard.find("acme-fix")).toEqual({
      problem: expect.stringContaining("acme-fix follows bugfix"),
    });
    expect(await bugfix.find("acme-login")).toEqual({
      problem: expect.stringContaining("follows the default path"),
    });
  });

  test("the default path beside a path named openspec keeps its changes", async () => {
    const dir = await changes({ "workflows/openspec.yaml": BUGFIX });
    expect(await openWorkItems(dir, await entryOf(dir, "default")).names()).toEqual(["acme-login"]);
    expect(await openWorkItems(dir, await entryOf(dir, "openspec")).names()).toEqual([]);
  });

  test("a change asked for on a named path records it with its first step", async () => {
    const dir = await changes();
    const entry = await entryOf(dir, "bugfix");
    const item = await found(dir, entry, "acme-login", { adopt: true });
    expect(await openWorkItems(dir, entry).names()).toEqual(["acme-fix"]);
    await item.recordStep("apply", "mate-apply-change");
    expect(await openWorkItems(dir, entry).names()).toEqual(["acme-fix", "acme-login"]);
    expect((await (await found(dir, entry, "acme-login")).read()).steps).toEqual({
      apply: ["mate-apply-change"],
    });
  });

  test("a change with an unreadable record is listed once, and opening it says why", async () => {
    const dir = await changes();
    await write(dir, "openspec/changes/acme-fix/delivery-path.yaml", "path: [\n");
    const standard = openWorkItems(dir, await entryOf(dir, "openspec"));
    expect(await standard.names()).toEqual(["acme-fix", "acme-login"]);
    expect(await standard.find("acme-fix")).toHaveProperty("problem");
    expect(await openWorkItems(dir, await entryOf(dir, "bugfix")).names()).toEqual([]);
  });
});

describe("createWorkItem", () => {
  test("creates the folder with its first files", async () => {
    const dir = await companion({}, { openspec: false });
    const created = await createWorkItem(dir, await caseReview(), "acme-claim", {
      "intake.md": "# Claim\n",
      "notes/first.md": "Note\n",
    });
    expect(created).toEqual({
      name: "acme-claim",
      dir: path.join(dir, "cases/active/acme-claim"),
      relativeDir: "cases/active/acme-claim",
      files: ["cases/active/acme-claim/intake.md", "cases/active/acme-claim/notes/first.md"],
    });
    expect(await fs.readFile(path.join(created.dir, "intake.md"), "utf8")).toBe("# Claim\n");
    expect(await openWorkItems(dir, await caseReview()).names()).toEqual(["acme-claim"]);
  });

  test("creates an item of a code workflow with a declared type", async () => {
    const dir = await companion({ "workflow.yaml": WITH_COMMAND });
    const entry = await entryOf(dir, "default");
    await createWorkItem(dir, entry, "acme-note", { "brief.md": "x" });
    expect(await exists(path.join(dir, "notes/acme-note/brief.md"))).toBe(true);
    expect(await openWorkItems(dir, entry).names()).toEqual(["acme-note"]);
  });

  test("refuses an OpenSpec change", async () => {
    const dir = await companion();
    await expect(createWorkItem(dir, await entryOf(dir, "openspec"), "acme")).rejects.toThrow(
      "scaffolded by OpenSpec",
    );
  });

  test("refuses an existing item and keeps it", async () => {
    const dir = await companion({}, { openspec: false });
    const entry = await caseReview();
    await createWorkItem(dir, entry, "acme", { "intake.md": "first" });
    await expect(createWorkItem(dir, entry, "acme", { "intake.md": "second" })).rejects.toThrow(
      "Work item `acme` already exists at cases/active/acme.",
    );
    expect(await fs.readFile(path.join(dir, "cases/active/acme/intake.md"), "utf8")).toBe("first");
  });

  test.each(["", "Acme", "a--b", "-a", "a/b", "../a", "a\0", "a\n"])(
    "refuses the name %j",
    async (name) => {
      const dir = await companion({}, { openspec: false });
      await expect(createWorkItem(dir, await caseReview(), name)).rejects.toThrow(
        "Invalid work item name",
      );
      expect(await exists(path.join(dir, "cases"))).toBe(false);
    },
  );

  test.each([
    ["a parent segment", { "intake.md": "x", "../acme.md": "x" }],
    ["a NUL byte", { "intake.md": "x", "a\0.md": "x" }],
    ["an empty name", { "intake.md": "x", "": "x" }],
    ["a file that another one needs as a folder", { a: "x", "a/b.md": "x" }],
    ["two spellings of one file", { "a/b.md": "x", "a\\b.md": "x" }],
  ])("refuses %s before it writes anything", async (_, files) => {
    const dir = await companion({}, { openspec: false });
    await expect(createWorkItem(dir, await caseReview(), "acme", files)).rejects.toThrow(
      "Invalid initial file path",
    );
    expect(await exists(path.join(dir, "cases"))).toBe(false);
  });

  test("an item of a named path records the path", async () => {
    const dir = await companion({
      "workflow.yaml": WITH_COMMAND,
      "workflows/bugfix.yaml": BUGFIX.replace("artifact: openspec", "artifact: acme-notes"),
    });
    const entry = await entryOf(dir, "bugfix");
    const created = await createWorkItem(dir, entry, "acme-note", { "brief.md": "x" });
    expect(created.files.toSorted()).toEqual([
      "notes/acme-note/brief.md",
      "notes/acme-note/delivery-path.yaml",
    ]);
    expect(await readRecordedPath(created.dir)).toBe("bugfix");
    expect(await openWorkItems(dir, entry).names()).toEqual(["acme-note"]);
    expect((await found(dir, entry, "acme-note")).name).toBe("acme-note");
    expect(await openWorkItems(dir, await entryOf(dir, "default")).names()).toEqual([]);

    const taken = { "delivery-path.yaml": "path: other\n" };
    await expect(createWorkItem(dir, entry, "acme-taken", taken)).rejects.toThrow(
      "Invalid initial file path",
    );
    const tooLong = { [`${"a".repeat(300)}.md`]: "x" };
    await expect(createWorkItem(dir, entry, "acme-long", tooLong)).rejects.toThrow();
    expect(await fs.readdir(path.join(dir, "notes"))).toEqual(["acme-note"]);
  });

  test("an item of the default path or a workspace workflow records none", async () => {
    const dir = await companion({ "workflow.yaml": WITH_COMMAND });
    for (const entry of [await entryOf(dir, "default"), await caseReview()]) {
      const created = await createWorkItem(dir, entry, "acme-note", { "brief.md": "x" });
      expect(await fs.readdir(created.dir)).toEqual(["brief.md"]);
    }
  });

  test.each([".git", "cases/.git"])("refuses an item folder in %s", async (folder) => {
    const dir = await companion({}, { openspec: false });
    const text = `version: 1
mode: workspace
artifact: acme-notes
artifacts:
  acme-notes: { change: "${folder}/{name}/" }
stages:
  - id: draft
    steps: [{ skill: acme-draft }]
`;
    const verdict = await checkWorkflowText("memo", text);
    if (!verdict.ok) throw new Error(JSON.stringify(verdict.problems));
    await expect(createWorkItem(dir, verdict.workflow, "acme")).rejects.toThrow("`.git/`");
    expect(await fs.readdir(dir)).toEqual([".mate"]);
  });

  test.each([".git", ".mate"])("refuses a parent folder that is a link to %s", async (folder) => {
    const dir = await companion({}, { openspec: false });
    await fs.mkdir(path.join(dir, folder), { recursive: true });
    await fs.symlink(folder, path.join(dir, "cases"));
    await expect(createWorkItem(dir, await caseReview(), "acme")).rejects.toThrow(`\`${folder}/\``);
    expect(await exists(path.join(dir, folder, "active"))).toBe(false);
  });

  test("refuses an initial file in .git before it writes anything", async () => {
    const dir = await companion({}, { openspec: false });
    const files = { "intake.md": "x", ".git/config": "x" };
    await expect(createWorkItem(dir, await caseReview(), "acme", files)).rejects.toThrow("`.git/`");
    expect(await exists(path.join(dir, "cases"))).toBe(false);
  });

  test("leaves no item behind when a file cannot be written", async () => {
    const dir = await companion({}, { openspec: false });
    const files = { "intake.md": "x", [`${"a".repeat(300)}.md`]: "x" };
    await expect(createWorkItem(dir, await caseReview(), "acme", files)).rejects.toThrow();
    expect(await fs.readdir(path.join(dir, "cases/active"))).toEqual([]);
  });

  test.each(["cases", "cases/active", "cases/active/acme"])(
    "refuses a link at %s that leads outside",
    async (linked) => {
      const outside = await tempFolder();
      const dir = await companion({}, { openspec: false });
      const link = path.join(dir, linked);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(outside, link);
      await expect(
        createWorkItem(dir, await caseReview(), "acme", { "intake.md": "x" }),
      ).rejects.toThrow("resolves outside the companion");
      expect(await fs.readdir(outside)).toEqual([]);
    },
  );
});
