import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { builtinWorkflowText, loadWorkflows, STAGE_TEXTS_VERSION } from "../workflow/declaration";
import { checkWorkflowText, loadWorkflowCatalog } from "./catalog";
import {
  BUGFIX,
  COMMAND,
  companion,
  MEMO,
  removeTempFolders,
  tempFolder,
  WITH_COMMAND,
  write,
} from "../../../test/workspace-companion";
import { WORKSPACE_STARTERS, type WorkspaceStarterId } from "./starters";

afterEach(removeTempFolders);

const CASE = WORKSPACE_STARTERS["case-review"];
const DELIVERY = BUGFIX.replace("label:", "mode: delivery\nlabel:");
const file = (name: string) => `.mate/config/workflows/${name}`;

async function listed(dir: string) {
  const { workflows, invalid } = await loadWorkflowCatalog(dir);
  return {
    workflows: workflows.map(({ id, mode }) => `${id} ${mode}`),
    invalid: invalid.map((entry) => ({
      file: entry.file.replace(".mate/config/", ""),
      at: entry.problems.map((problem) => problem.path),
    })),
  };
}

async function checked(id: string, text: string, companionPath?: string) {
  const verdict = await checkWorkflowText(id, text, { companionPath });
  if (!verdict.ok) throw new Error(JSON.stringify(verdict.problems));
  return verdict.workflow;
}

async function problemsAt(id: string, text: string, companionPath?: string): Promise<string[]> {
  const verdict = await checkWorkflowText(id, text, { companionPath });
  return verdict.ok ? [] : verdict.problems.map((problem) => problem.path);
}

describe("the catalog", () => {
  test("lists both kinds of one companion", async () => {
    const dir = await companion({
      "workflows/case-review.yaml": CASE,
      "workflows/bugfix.yaml": BUGFIX,
    });
    expect(await listed(dir)).toEqual({
      workflows: ["openspec delivery", "bugfix delivery", "case-review workspace"],
      invalid: [],
    });
  });

  test("holds the workspace workflow alone without a code workflow", async () => {
    const dir = await companion({ "workflows/case-review.yaml": CASE }, { openspec: false });
    expect(await listed(dir)).toEqual({ workflows: ["case-review workspace"], invalid: [] });
  });

  test("is empty for a companion without a workflow", async () => {
    expect(await loadWorkflowCatalog(await companion({}, { openspec: false }))).toEqual({
      workflows: [],
      invalid: [],
    });
  });

  test("an entry holds what a host shows", async () => {
    const dir = await companion(
      {
        "workflows/case-review.yml":
          "version: 1\nmode: workspace\nartifact: case-dossier\nstages:\n  - id: intake\n    steps: [{ skill: case-intake }]\n",
      },
      { openspec: false },
    );
    expect((await loadWorkflowCatalog(dir)).workflows).toEqual([
      {
        id: "case-review",
        label: "Case review",
        itemLabel: "Case",
        mode: "workspace",
        artifact: "case-dossier",
        file: file("case-review.yml"),
        stages: [
          {
            id: "intake",
            label: "Intake",
            kind: "skill",
            optional: false,
            source: "declared",
            steps: [{ skill: "case-intake" }],
            entry: "case-intake",
          },
        ],
        reviews: [
          { id: "intake", file: "intake.md" },
          { id: "analysis", file: "analysis.md" },
          { id: "decision", file: "decision.md" },
        ],
        itemFolder: "cases/active",
        warnings: [expect.stringContaining("case-intake is not in the companion's skills")],
      },
    ]);
  });

  test("a skill the companion has gives no warning", async () => {
    const dir = await companion({ "workflows/memo.yaml": MEMO }, { openspec: false });
    await write(dir, ".agents/skills/acme-draft/SKILL.md", "# Draft\n");
    expect((await loadWorkflowCatalog(dir)).workflows[0]!.warnings).toEqual([]);
  });

  test("the built-in path is labelled and has no layout", async () => {
    const [entry] = (await loadWorkflowCatalog(await companion())).workflows;
    expect(entry).toMatchObject({
      id: "openspec",
      label: "OpenSpec Delivery",
      itemLabel: "Change",
      artifact: "openspec",
      file: null,
      reviews: [],
      itemFolder: "openspec/changes",
    });
    expect(entry).not.toHaveProperty("layout");
  });
});

describe("ids", () => {
  test("a path named openspec leaves the built-in path the id default", async () => {
    const dir = await companion({ "workflows/openspec.yaml": DELIVERY });
    const { workflows, invalid } = await loadWorkflowCatalog(dir);
    expect(invalid).toEqual([]);
    expect(workflows.map(({ id, file: from, stages }) => [id, from, stages.length])).toEqual([
      ["default", null, 9],
      ["openspec", file("openspec.yaml"), 3],
    ]);
  });

  test("workflow.yaml is the path default", async () => {
    const dir = await companion({ "workflow.yaml": WITH_COMMAND, "workflows/default.yaml": MEMO });
    expect(await listed(dir)).toEqual({
      workflows: ["default delivery"],
      invalid: [{ file: "workflows/default.yaml", at: ["id"] }],
    });
  });

  test("the built-in path keeps openspec against a workspace workflow", async () => {
    const dir = await companion({ "workflows/openspec.yaml": MEMO });
    expect(await listed(dir)).toEqual({
      workflows: ["openspec delivery"],
      invalid: [{ file: "workflows/openspec.yaml", at: ["id"] }],
    });
    expect(await problemsAt("openspec", MEMO, dir)).toEqual(["id"]);
  });

  test("a broken file of mate's own keeps its id and the default path's", async () => {
    const dir = await companion({
      "workflow.yaml": "version: 1\n",
      "workflows/default.yaml": MEMO,
      "workflows/bugfix.yaml": "version: 1\n",
      "workflows/bugfix.yml": MEMO,
      "workflows/memo.yaml": MEMO,
    });
    expect(await listed(dir)).toEqual({
      workflows: ["memo workspace"],
      invalid: [
        { file: "workflow.yaml", at: ["stages"] },
        { file: "workflows/bugfix.yaml", at: ["stages"] },
        { file: "workflows/bugfix.yml", at: ["id"] },
        { file: "workflows/default.yaml", at: ["id"] },
      ],
    });
  });

  test(".yaml keeps the id of two workspace files, usable or not", async () => {
    const dir = await companion({
      "workflows/memo.yaml": MEMO,
      "workflows/memo.yml": MEMO,
      "workflows/note.yaml": "version: 1\nmode: workspace\n",
      "workflows/note.yml": MEMO,
    });
    const { workflows, invalid } = await listed(dir);
    expect(workflows).toEqual(["openspec delivery", "memo workspace"]);
    expect(invalid).toEqual([
      { file: "workflows/memo.yml", at: ["id"] },
      { file: "workflows/note.yaml", at: ["stages"] },
      { file: "workflows/note.yml", at: ["id"] },
    ]);
  });

  test("workspace workflows are sorted by id", async () => {
    const dir = await companion(
      { "workflows/case-review.yaml": MEMO, "workflows/case.yaml": MEMO, "workflows/a.yml": MEMO },
      { openspec: false },
    );
    expect((await listed(dir)).workflows).toEqual([
      "a workspace",
      "case workspace",
      "case-review workspace",
    ]);
  });

  test("a file name that is no id is refused", async () => {
    const dir = await companion({ "workflows/BadName.yaml": MEMO }, { openspec: false });
    expect(await listed(dir)).toEqual({
      workflows: [],
      invalid: [{ file: "workflows/BadName.yaml", at: ["id"] }],
    });
  });
});

describe("code workflows follow mate's rules", () => {
  const described = BUGFIX.replace("  - id: apply\n", "  - id: apply\n    description: Fixes.\n");

  test("a newer key is read once engines.mate allows it", async () => {
    const files = { "workflows/bugfix.yaml": described };
    const raised = await companion(files, { engines: `>=${STAGE_TEXTS_VERSION}` });
    expect(await listed(raised)).toEqual({
      workflows: ["openspec delivery", "bugfix delivery"],
      invalid: [],
    });
    expect(await listed(await companion(files))).toEqual({
      workflows: [],
      invalid: [{ file: "workflows/bugfix.yaml", at: ["framework.yaml: engines.mate"] }],
    });
  });

  test("one broken path file hides the code workflows and no workspace workflow", async () => {
    const dir = await companion({
      "workflows/bugfix.yaml": "version: 1\nlabel: Bugfix\n",
      "workflows/hotfix.yaml": BUGFIX,
      "workflows/case-review.yaml": CASE,
    });
    expect(await listed(dir)).toEqual({
      workflows: ["case-review workspace"],
      invalid: [{ file: "workflows/bugfix.yaml", at: ["stages"] }],
    });
  });

  test("an unusable mode: delivery file hides nothing", async () => {
    const dir = await companion({
      "workflows/bugfix.yaml": "version: 1\nmode: delivery\n",
      "workflows/hotfix.yaml": BUGFIX,
    });
    expect(await listed(dir)).toEqual({
      workflows: ["openspec delivery", "hotfix delivery"],
      invalid: [{ file: "workflows/bugfix.yaml", at: ["stages"] }],
    });
  });

  test("an unusable mode: delivery file is listed beside a broken file of mate's own", async () => {
    const dir = await companion({
      "workflow.yaml": "version: 1\n",
      "workflows/bugfix.yaml": "version: 1\nmode: delivery\n",
    });
    expect(await listed(dir)).toEqual({
      workflows: [],
      invalid: [
        { file: "workflow.yaml", at: ["stages"] },
        { file: "workflows/bugfix.yaml", at: ["stages"] },
      ],
    });
  });

  test("every named path is listed when the companion lacks a default path", async () => {
    const plain = BUGFIX.replaceAll("openspec", "acme-notes").replace("mate-apply", "acme-apply");
    const dir = await companion(
      { "workflows/bugfix.yaml": plain, "workflows/hotfix.yaml": plain },
      { openspec: false },
    );
    const { invalid } = await loadWorkflowCatalog(dir);
    expect(invalid.map((entry) => entry.file)).toEqual([file("bugfix.yaml"), file("hotfix.yaml")]);
    for (const { problems } of invalid) {
      expect(problems.at(-1)!.message).toContain("named paths need");
    }
  });
});

describe("invalid files", () => {
  test("a broken workspace workflow hides no other", async () => {
    const dir = await companion(
      {
        "workflows/case-review.yaml": "version: 1\nmode: workspace\n",
        "workflows/decision-record.yaml": WORKSPACE_STARTERS["decision-record"],
      },
      { openspec: false },
    );
    expect(await listed(dir)).toEqual({
      workflows: ["decision-record workspace"],
      invalid: [{ file: "workflows/case-review.yaml", at: ["stages"] }],
    });
  });

  test("an unknown mode and a .yml file mate does not read", async () => {
    const dir = await companion({
      "workflows/a.yaml": "version: 1\nmode: acme\n",
      "workflows/b.yml": "version: 1\nmode: acme\n",
      "workflows/c.yml": DELIVERY,
      "workflows/d.yml": BUGFIX,
      "workflows/e.yml": "version: [1\n",
      "workflows/notes.txt": "no workflow",
    });
    const { workflows, invalid } = await loadWorkflowCatalog(dir);
    expect(workflows.map(({ id }) => id)).toEqual(["openspec"]);
    const unread = expect.stringContaining("ends in `.yaml`");
    expect(invalid.map(({ file: at, problems }) => [at, problems[0]])).toEqual([
      [file("a.yaml"), { path: "mode", message: "`mode` is `workspace` or `delivery`" }],
      [file("b.yml"), { path: "mode", message: "`mode` is `workspace` or `delivery`" }],
      [file("c.yml"), { path: "", message: unread }],
      [file("d.yml"), { path: "", message: unread }],
      [file("e.yml"), { path: "", message: expect.stringContaining("at line") }],
    ]);
  });

  test("a linked file is listed and its target not read", async () => {
    const dir = await companion({}, { openspec: false });
    await write(dir, "elsewhere.yaml", CASE);
    await fs.mkdir(path.join(dir, ".mate/config/workflows"));
    await fs.symlink(path.join(dir, "elsewhere.yaml"), path.join(dir, file("case-review.yaml")));
    expect(await listed(dir)).toEqual({
      workflows: [],
      invalid: [{ file: "workflows/case-review.yaml", at: [""] }],
    });
  });

  test("a linked folder is listed; its code workflows follow mate's verdict", async () => {
    const outside = await tempFolder();
    await write(outside, "case-review.yaml", CASE);
    await write(outside, "bugfix.yaml", BUGFIX);
    const dir = await companion();
    await fs.symlink(outside, path.join(dir, ".mate/config/workflows"));
    expect(await listed(dir)).toEqual({
      workflows: ["openspec delivery", "bugfix delivery"],
      invalid: [{ file: "workflows", at: [""] }],
    });
    expect((await loadWorkflowCatalog(dir)).invalid[0]!.problems[0]!.message).toContain(
      "no workspace workflow is read through it",
    );
    expect(await problemsAt("case-review", CASE, dir)).toEqual([""]);
  });

  test("a file or folder that cannot be read hides no other file", async () => {
    const dir = await companion({
      "workflows/bugfix.yaml": "version: 1\nmode: delivery\n",
      "workflows/memo.yaml": MEMO,
    });
    await fs.mkdir(path.join(dir, ".mate/config/workflow.yaml"));
    expect(await listed(dir)).toEqual({
      workflows: ["memo workspace"],
      invalid: [
        { file: "workflow.yaml", at: [""] },
        { file: "workflows/bugfix.yaml", at: ["stages"] },
      ],
    });

    const noFolder = await companion({ workflows: "no folder" });
    expect(await listed(noFolder)).toEqual({
      workflows: [],
      invalid: [{ file: "workflows", at: [""] }],
    });
  });

  test("a byte that is not UTF-8 is read as a replacement character", async () => {
    const dir = await companion({
      "workflows/latin.yaml": Buffer.from(`${MEMO}label: Pr\u00fcfung\n`, "latin1"),
      "workflows/wide.yml": Buffer.from(MEMO, "utf16le"),
      "workflows/bom.yaml": `\ufeff${MEMO}`,
    });
    const { workflows, invalid } = await loadWorkflowCatalog(dir);
    expect(workflows.map(({ id }) => id)).toEqual(["openspec", "bom", "latin"]);
    expect(workflows.at(-1)!.label).toBe("Pr\ufffdfung");
    expect(invalid.map((entry) => entry.file)).toEqual([file("wide.yml")]);
  });
});

describe("a text that makes the parser throw", () => {
  const THROWS = "!!merge <<: 3\n";

  test("is the invalid entry of its own file alone", async () => {
    const dir = await companion({
      "workflows/a.yaml": `${MEMO}${THROWS}`,
      "workflows/b.yml": `${MEMO}${THROWS}`,
      "workflows/c.yml": `${BUGFIX}${THROWS}`,
      "workflows/d.yaml": `${DELIVERY}${THROWS}`,
      "workflows/memo.yaml": MEMO,
    });
    const { workflows, invalid } = await loadWorkflowCatalog(dir);
    expect(workflows.map(({ id }) => id)).toEqual(["openspec", "memo"]);
    expect(invalid.map((entry) => entry.file)).toEqual(
      ["a.yaml", "b.yml", "c.yml", "d.yaml"].map(file),
    );
    for (const { problems } of invalid) {
      expect(problems[0]!.message).toBe("mate cannot read this file");
    }
    expect(await problemsAt("memo", `${MEMO}${THROWS}`, dir)).toEqual([""]);
    expect(await problemsAt("bugfix", `${BUGFIX}${THROWS}`, dir)).toEqual([""]);
  });

  test("in workflow.yaml hides no workspace workflow", async () => {
    const dir = await companion({
      "workflow.yaml": `${WITH_COMMAND}${THROWS}`,
      "workflows/memo.yaml": MEMO,
    });
    await expect(loadWorkflows(dir)).rejects.toThrow();
    expect(await listed(dir)).toEqual({
      workflows: ["memo workspace"],
      invalid: [{ file: "workflow.yaml", at: [""] }],
    });
    expect(await problemsAt("bugfix", BUGFIX, dir)).toEqual([]);
  });

  const ODD = "{ toString: x, valueOf: y, __proto__: { a: b }, length: z }";

  test.each([
    ...["id", "label", "description", "itemLabel", "artifact", "artifacts", "__proto__"].map(
      (key) => [key, `${MEMO}${key}: ${ODD}\n`],
    ),
    ["version", MEMO.replace("version: 1", `version: ${ODD}`)],
    ["mode", MEMO.replace("mode: workspace", `mode: ${ODD}`)],
    ["stages", `version: 1\nmode: workspace\nstages: ${ODD}\n`],
    ["a stage", `version: 1\nmode: workspace\nstages: [${ODD}]\n`],
    ["a stage id", MEMO.replace("id: draft", `id: ${ODD}`)],
    ...["label", "optional", "review"].map((key) => [
      `a stage ${key}`,
      `${MEMO}    ${key}: ${ODD}\n`,
    ]),
    ["a skill", MEMO.replace("acme-draft", ODD)],
    ["a type", `${MEMO}artifacts: { acme-notes: ${ODD} }\n`],
    ...["published", "archive", "reviews", "submit", "publish"].map((key) => [
      `a type's ${key}`,
      `${MEMO}artifacts: { acme-notes: { change: "notes/{name}/", ${key}: ${ODD} } }\n`,
    ]),
    [
      "a hook",
      `${MEMO}artifacts: { t: { change: "notes/{name}/", publish: { apply: ${ODD} } } }\n`,
    ],
  ] as Array<[string, string]>)("an odd value is a problem of its file: %s", async (_, text) => {
    const dir = await companion({ "workflows/a.yaml": text, "workflows/memo.yaml": MEMO });
    expect(await listed(dir)).toMatchObject({
      workflows: ["openspec delivery", "memo workspace"],
      invalid: [{ file: "workflows/a.yaml" }],
    });
  });
});

describe("the workspace format", () => {
  test.each(Object.keys(WORKSPACE_STARTERS) as WorkspaceStarterId[])(
    "the starter %s is usable",
    async (id) => {
      expect(await checked(id, WORKSPACE_STARTERS[id])).toMatchObject({ id, mode: "workspace" });
    },
  );

  test("the built-in types keep their folders and files", async () => {
    const built = await Promise.all(
      Object.entries(WORKSPACE_STARTERS).map(([id, text]) => checked(id, text)),
    );
    expect(
      built.map(({ artifact, itemLabel, itemFolder, reviews }) => [
        artifact,
        itemLabel,
        itemFolder,
        reviews.map((review) => review.file),
      ]),
    ).toEqual([
      ["case-dossier", "Case", "cases/active", ["intake.md", "analysis.md", "decision.md"]],
      ["decision-record", "Decision", "decisions/drafts", ["context.md", "decision.md"]],
      ["document", "Document", "drafts", ["draft.md"]],
    ]);
    expect(built.some((entry) => "layout" in entry)).toBe(false);
  });

  test("the type is document when none is named", async () => {
    expect(await checked("memo", MEMO)).toMatchObject({
      artifact: "document",
      itemLabel: "Document",
    });
  });

  test("a declared type needs no publish and shows its layout", async () => {
    const text = `version: 1
id: weekly-report
label: "  Weekly report "
mode: workspace
artifact: review-documents
artifacts:
  review-documents:
    change: reports/{name}/
    archive: report-history/{id}/
    published: [docs/**]
    reviews: { brief: brief.md, review-1: review-1.md }
stages:
  - id: write
    steps: [{ skill: acme-write }]
  - id: check
    review: [review-1]
`;
    expect(await checked("weekly-report", text)).toMatchObject({
      label: "Weekly report",
      itemLabel: "Item",
      itemFolder: "reports",
      reviews: [
        { id: "brief", file: "brief.md" },
        { id: "review-1", file: "review-1.md" },
      ],
      layout: {
        change: "reports/{name}/",
        archive: "report-history/{id}/",
        published: ["docs/**"],
        hasHooks: false,
      },
    });
    const bare = text.replace(/ {4}(?:archive|published):.*\n/g, "");
    expect((await checked("weekly-report", bare)).layout).toEqual({
      change: "reports/{name}/",
      published: [],
      hasHooks: false,
    });
  });

  test("a skill that only follows another Mate skill stays a step of any stage", async () => {
    expect(await problemsAt("memo", MEMO.replace("acme-draft", "mate-write-pr"))).toEqual([]);
    expect(await problemsAt("memo", MEMO.replace("acme-draft", "mate-submit-change"))).toEqual([
      "stages[0].steps[0].skill",
    ]);
  });

  const type = (body: string) =>
    `${MEMO}artifact: acme-notes\nartifacts:\n  acme-notes:\n    change: notes/{name}/\n    archive: notes-history/{id}/\n${body}`;

  test.each([
    ["an id that is not the file name", `${MEMO}id: other\n`, "id"],
    ["a stage named submit", MEMO.replace("draft\n", "submit\n"), "stages[0].id"],
    ["no stage", "version: 1\nmode: workspace\nstages: []\n", "stages"],
    ["a stage description", `${MEMO}    description: Drafts.\n`, "stages[0].description"],
    ["a stage when", `${MEMO}    optional: true\n    when: Rarely.\n`, "stages[0].when"],
    ["a stage outputs", `${MEMO}    outputs: A draft.\n`, "stages[0].outputs"],
    ["a branch section", `${MEMO}branch: { template: "acme/{name}" }\n`, "branch"],
    ["an unknown type", `${MEMO}artifact: acme-notes\n`, "artifact"],
    ["the openspec type", `${MEMO}artifact: openspec\n`, "artifact"],
    [
      "a declared built-in type",
      `${MEMO}artifacts:\n  document: { change: "notes/{name}/" }\n`,
      "artifacts.document",
    ],
    ["a type's delivery", type("    delivery: none\n"), "artifacts.acme-notes.delivery"],
    [
      "a command that publishes",
      type(`    publish: { apply: { run: "${COMMAND}" } }\n`),
      "artifacts.acme-notes.publish.apply.run",
    ],
    [
      "a command that checks",
      type(`    submit: { check: { run: "${COMMAND}" } }\n`),
      "artifacts.acme-notes.submit.check.run",
    ],
    [
      "a built-in hook",
      type("    publish: { apply: { builtin: archive-only } }\n"),
      "artifacts.acme-notes.publish.apply.builtin",
    ],
    [
      "a type in mate's folder",
      `${MEMO}artifacts:\n  acme-notes: { change: ".mate/{name}/" }\n`,
      "artifacts.acme-notes.change",
    ],
  ])("%s is refused", async (_, text, at) => {
    expect(await problemsAt("memo", text)).toContain(at);
  });

  test("a declared type with a problem is no unknown type", async () => {
    expect(await problemsAt("memo", type("    delivery: none\n"))).toEqual([
      "artifacts.acme-notes.delivery",
    ]);
  });

  test("a hook that mate ships is refused as a hook", async () => {
    const text = type("    publish: { apply: { builtin: archive-only } }\n");
    const verdict = await checkWorkflowText("memo", text);
    expect(verdict).toEqual({
      ok: false,
      problems: [
        {
          path: "artifacts.acme-notes.publish.apply.builtin",
          message: "a `mode: workspace` file holds no hook",
        },
      ],
    });
  });
});

describe("no hook leaves the export", () => {
  const RUN = `run: "${COMMAND}"`;
  const withHook = (hook: string) => WITH_COMMAND.replace(`apply: { ${RUN} }`, hook);
  const SECRET = "acme-tool --token=s3cret {change}";

  test("a code workflow with a command is listed without it", async () => {
    const dir = await companion({ "workflow.yaml": WITH_COMMAND });
    const catalog = await loadWorkflowCatalog(dir);
    expect(catalog.workflows[0]).toMatchObject({
      id: "default",
      artifact: "acme-notes",
      itemFolder: "notes",
      layout: { change: "notes/{name}/", hasHooks: true },
    });
    expect(JSON.stringify(catalog)).not.toContain("acme-tool");
    expect(structuredClone(catalog)).toEqual(catalog);
  });

  test.each([
    ["a YAML error on its line", WITH_COMMAND.replace(`"${COMMAND}"`, `"${COMMAND}" "x`)],
    ["a repeated key", WITH_COMMAND.replace("apply: {", `apply: { run: "${COMMAND}", `)],
    ["an unknown built-in", WITH_COMMAND.replace(`run: "${COMMAND}"`, "builtin: acme-tool")],
    ["a quoted placeholder", WITH_COMMAND.replace("{change}", "'{change}'")],
    ["a command as a key", WITH_COMMAND.replace(`run: "${COMMAND}"`, `run: { x: "${COMMAND}" }`)],
    ["a block scalar on its own line", withHook(`apply:\n        run: | ${SECRET}`)],
    ["a block scalar without a space", withHook(`apply:\n        run: |${SECRET}`)],
    ["a body as a key of `publish`", withHook(`apply:\n        run: |\n      ${SECRET}: 1`)],
    ["a body as an artifact type", withHook(`apply:\n        run: |\n  ${SECRET}: 1`)],
    ["a key without a value", withHook("acme-tool --token=s3cret")],
    ["an alias below a key", withHook("apply: { run: { acme-tool --token=s3cret: *x } }")],
    ["an anchor below a key", withHook("apply: { acme-tool --token=s3cret: &x 1 }")],
    ["an invalid escape", withHook('apply: { run: "\\Uacme-tool" }')],
  ])("a problem does not quote it: %s", async (_, text) => {
    const workspace = text.replace("version: 1", "version: 1\nmode: workspace");
    const dir = await companion({
      "workflow.yaml": text,
      "workflows/bugfix.yaml": text,
      "workflows/memo.yml": workspace,
    });
    for (const own of [text, workspace]) {
      const verdict = await checkWorkflowText("memo", own, { companionPath: dir });
      expect(verdict.ok).toBe(false);
      expect(JSON.stringify(verdict)).not.toMatch(/acme-t|s3cret/);
    }
    const { invalid } = await loadWorkflowCatalog(dir);
    expect(invalid.map((entry) => entry.file)).toEqual([
      ".mate/config/workflow.yaml",
      file("bugfix.yaml"),
      file("memo.yml"),
    ]);
    expect(JSON.stringify(invalid)).not.toMatch(/acme-t|s3cret/);
  });
});

describe("the check of a text", () => {
  test("a code workflow in mate's own format", async () => {
    const dir = await companion();
    expect(await checked("bugfix", BUGFIX, dir)).toMatchObject({
      id: "bugfix",
      label: "Bugfix",
      mode: "delivery",
      file: file("bugfix.yaml"),
    });
    expect(await fs.readdir(path.join(dir, ".mate/config"))).toEqual(["framework.yaml"]);
  });

  test("the built-in path's text is a usable code workflow", async () => {
    const dir = await companion({}, { engines: `>=${STAGE_TEXTS_VERSION}` });
    const [builtin] = (await loadWorkflowCatalog(dir)).workflows;
    const copy = await checked("openspec", builtinWorkflowText(), dir);
    expect(copy.stages.map(({ id }) => id)).toEqual(builtin!.stages.map(({ id }) => id));
  });

  test("a code workflow may name a type of workflow.yaml", async () => {
    const text = BUGFIX.replace("artifact: openspec", "artifact: acme-notes");
    const dir = await companion({ "workflow.yaml": WITH_COMMAND });
    expect(await checked("bugfix", text, dir)).toMatchObject({ itemFolder: "notes" });
    expect(await problemsAt("bugfix", text, await companion())).toEqual(["stages[1].artifact"]);
  });

  test("a code workflow needs the engines.mate its keys need", async () => {
    const text = BUGFIX.replace("  - id: apply\n", "  - id: apply\n    description: Fixes.\n");
    expect(await problemsAt("bugfix", text, await companion())).toEqual([
      "framework.yaml: engines.mate",
    ]);
  });

  test("a code workflow without a companion has no openspec capability and no type", async () => {
    expect(await problemsAt("bugfix", BUGFIX)).toEqual([
      "stages[0].steps[0].skill",
      "stages[1].artifact",
      "",
    ]);
  });

  test("a text stands in for the file with its id", async () => {
    const dir = await companion({ "workflows/openspec.yaml": DELIVERY });
    expect(await problemsAt("openspec", MEMO, dir)).toEqual(["id"]);
    expect(await problemsAt("default", MEMO, dir)).toEqual(["id"]);
    const other = await companion({ "workflows/bugfix.yaml": BUGFIX });
    expect(await problemsAt("bugfix", MEMO, other)).toEqual([]);
  });

  test("an id that is no file name is refused", async () => {
    expect(await problemsAt("../memo", MEMO)).toEqual(["id"]);
    expect(await problemsAt("memo", "version: 1\nmode: acme\n")).toEqual(["mode"]);
  });
});
