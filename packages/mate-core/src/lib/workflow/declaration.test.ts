import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  BUILTIN_WORKFLOW_FILE,
  builtinWorkflow,
  loadWorkflow,
  loadWorkflows,
  ARTIFACT_PATHS_VERSION,
  STAGE_TEXTS_VERSION,
  WORKFLOW_BRANCH_VERSION,
  nextStage,
  parseWorkflow,
  readWorkflow,
  readWorkflows,
  WORKFLOW_FILE,
  type Workflow,
  type WorkflowProblem,
} from "./declaration";
import type { Milestone, StageTexts, WorkflowSkillStage } from "../../runtime/workflow/workflow";

const SUBMIT =
  "  - id: submit\n    artifact: openspec\n    steps: [{ skill: mate-submit-change }]\n";
const PUBLISH = "  - id: publish\n    steps: [{ skill: mate-publish-artifact }]\n";
const TAIL = SUBMIT + PUBLISH;

const NOTES = `artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    archive: notes-history/{id}/
    reviews: { brief: brief.md, plan: plan.md }
    submit:
      check: { run: "acme-notes lint {change}" }
    publish:
      apply: { run: "acme-notes merge {change}" }
      validate: { run: "acme-notes verify {files}" }
`;

function workflowOf(source: string): Workflow {
  const verdict = parseWorkflow(source);
  if (!verdict.ok) throw new Error(JSON.stringify(verdict.problems));
  if (!verdict.workflow) throw new Error("expected a workflow");
  return verdict.workflow;
}

function problemsOf(source: string): WorkflowProblem[] {
  const verdict = parseWorkflow(source);
  if (verdict.ok) throw new Error("expected the declaration to be invalid");
  return verdict.problems;
}

function problemAt(source: string, at: string): string {
  const problems = problemsOf(source);
  const found = problems.find((problem) => problem.path === at);
  if (!found) throw new Error(`no problem at ${at}: ${JSON.stringify(problems)}`);
  return found.message;
}

const stagesOf = (body: string): string => `version: 1\nstages:\n${body}`;

const typeOf = (body: string): string =>
  `version: 1\nartifacts:\n  acme-notes:\n${body}stages:\n${TAIL}`;

const APPLY = '    publish:\n      apply: { run: "acme-notes merge {change}" }\n';

describe("the default workflow", () => {
  test("the shipped declaration parses to the built-in path, stage for stage", async () => {
    const parsed = parseWorkflow(await fs.readFile(BUILTIN_WORKFLOW_FILE, "utf8"), "acme.yaml", {
      source: "default",
    });
    expect(parsed.ok).toBe(true);
    const skill = (
      id: string,
      label: string,
      own: string,
      optional: boolean,
      milestone?: Milestone,
      followers: string[] = [],
      texts: StageTexts = {},
    ): WorkflowSkillStage => ({
      id,
      label,
      ...texts,
      kind: "skill",
      optional,
      source: "default",
      steps: [{ skill: own, own: true }, ...followers.map((each) => ({ skill: each }))],
      entry: own,
      ...(milestone ? { milestone } : {}),
    });
    expect(builtinWorkflow()).toEqual({
      file: null,
      submitArtifact: "openspec",
      artifacts: [],
      warnings: [],
      stages: [
        skill("clarify-intent", "Clarify intent", "mate-clarify-intent", true, undefined, [], {
          description: "Settles open questions before planning starts.",
          when: "The goal or the scope of the request is unclear.",
        }),
        skill("explore", "Explore change", "mate-explore-change", false, "exists", [], {
          description: "Investigates the code and possible approaches.",
        }),
        skill("propose", "Propose change", "mate-propose-change", false, "planned", [], {
          description: "Writes the plan as an OpenSpec change.",
        }),
        {
          id: "review",
          label: "Human review",
          description: "A person checks the scope, the specs and the tasks.",
          kind: "review",
          optional: false,
          source: "default",
          review: "schema",
        },
        skill("apply", "Apply change", "mate-apply-change", false, "implemented", [], {
          description: "Implements the tasks.",
        }),
        skill("inspect-outcome", "Inspect outcome", "mate-show-me", true, undefined, [], {
          description: "Shows the result so a person can look at it.",
          when: "The change is visible to users.",
        }),
        skill("refine-code", "Refine code", "mate-simplify-code", true, undefined, [], {
          description: "Simplifies the new code.",
          when: "The diff is large or repeats code.",
        }),
        skill(
          "submit",
          "Submit change",
          "mate-submit-change",
          false,
          "submitted",
          ["mate-write-pr"],
          {
            description:
              "Hands in the finished change for publication and writes the pull request.",
          },
        ),
        skill(
          "publish",
          "Publish companion artifacts",
          "mate-publish-artifact",
          false,
          "published",
          [],
          { description: "Archives the merged change and updates the specs in the companion." },
        ),
      ],
    });
  });

  test("each call gets its own copy", () => {
    const first = builtinWorkflow();
    first.stages.pop();
    expect(builtinWorkflow().stages).toHaveLength(9);
  });

  test("is today's path, each skill stage running its Mate stage skill alone", () => {
    const { stages, file, submitArtifact } = builtinWorkflow();
    expect(file).toBeNull();
    expect(submitArtifact).toBe("openspec");
    expect(stages.map((stage) => [stage.id, stage.optional])).toEqual([
      ["clarify-intent", true],
      ["explore", false],
      ["propose", false],
      ["review", false],
      ["apply", false],
      ["inspect-outcome", true],
      ["refine-code", true],
      ["submit", false],
      ["publish", false],
    ]);
    expect(stages.find((stage) => stage.id === "review")).toMatchObject({
      review: "schema",
    });
    expect(stages.find((stage) => stage.id === "apply")).toMatchObject({
      steps: [{ skill: "mate-apply-change", own: true }],
      entry: "mate-apply-change",
      source: "default",
    });
  });

  test("a skill stage carries its Milestone; the others and reviews carry none", () => {
    expect(
      builtinWorkflow().stages.map((stage) => [
        stage.id,
        stage.kind === "skill" ? stage.milestone : undefined,
      ]),
    ).toEqual([
      ["clarify-intent", undefined],
      ["explore", "exists"],
      ["propose", "planned"],
      ["review", undefined],
      ["apply", "implemented"],
      ["inspect-outcome", undefined],
      ["refine-code", undefined],
      ["submit", "submitted"],
      ["publish", "published"],
    ]);
  });

  test("a file with only artifact types keeps the built-in stages", () => {
    const workflow = workflowOf(`version: 1\n${NOTES}`);
    expect(workflow.stages).toEqual(builtinWorkflow().stages);
    expect(workflow.stages.every((stage) => stage.source === "default")).toBe(true);
    expect(workflow).toMatchObject({
      file: WORKFLOW_FILE,
      submitArtifact: "openspec",
      artifacts: [{ name: "acme-notes" }],
    });
  });

  test("without the openspec capability, a file with only artifact types declares its stages", () => {
    const verdict = parseWorkflow(`version: 1\n${NOTES}`, WORKFLOW_FILE, { openspec: false });
    expect(verdict).toEqual({
      ok: false,
      file: WORKFLOW_FILE,
      problems: [{ path: "stages", message: "a custom workflow declares its `stages`" }],
      branch: null,
    });
  });
});

describe("declared stages", () => {
  test("a stage keeps its texts; a stage without them has no such key", () => {
    const { stages } = workflowOf(
      stagesOf(`  - id: plan-review
    description: Is the plan small enough?
    review: [plan]
  - id: security-audit
    description: Looks for vulnerabilities.
    optional: true
    when: The change touches logins.
    outputs: Findings, or "none".
    steps: [{ skill: acme-security-audit }]
${TAIL}`),
    );
    expect(stages[0]).toMatchObject({ description: "Is the plan small enough?" });
    expect(stages[1]).toMatchObject({
      description: "Looks for vulnerabilities.",
      when: "The change touches logins.",
      outputs: 'Findings, or "none".',
    });
    for (const key of ["description", "when", "outputs"]) expect(stages[2]).not.toHaveProperty(key);
  });

  test.each([
    ["when: Always.\n    steps: [{ skill: acme-check }]", "when", "`when` needs `optional: true`"],
    ["outputs: A verdict.\n    review: [plan]", "outputs", "`outputs` needs `steps`"],
    [
      'description: ""\n    steps: [{ skill: acme-check }]',
      "description",
      "`description` must be text",
    ],
  ])("a stage with `%s` is refused", (body, key, message) => {
    const verdict = parseWorkflow(stagesOf(`  - id: acme-check\n    ${body}\n${TAIL}`));
    expect(verdict).toMatchObject({ ok: false, problems: [{ path: `stages[0].${key}`, message }] });
  });

  test.each([
    [
      "optional: yes\n    when: Always.\n    steps: [{ skill: acme-check }]",
      { path: "stages[0].optional", message: "`optional` is `true` or `false`" },
    ],
    ["outputs: A verdict.", { path: "stages[0]", message: "a stage needs `steps` or `review`" }],
  ])("a stage with `%s` reports one problem", (body, problem) => {
    const verdict = parseWorkflow(stagesOf(`  - id: acme-check\n    ${body}\n${TAIL}`));
    expect(verdict).toEqual({
      ok: false,
      file: WORKFLOW_FILE,
      problems: [problem],
      branch: null,
    });
  });

  test("a path of custom stages only", () => {
    const workflow = workflowOf(
      stagesOf(`  - id: discover
    steps: [{ skill: acme-interview }]
  - id: draft
    steps: [{ skill: acme-draft-plan }, { skill: acme-plan-check }]
  - id: plan-review
    review: [brief, plan]
  - id: build
    optional: true
    steps: [{ skill: acme-tdd-build }]
${TAIL}`),
    );
    expect(workflow.stages.map((stage) => stage.id)).toEqual([
      "discover",
      "draft",
      "plan-review",
      "build",
      "submit",
      "publish",
    ]);
    expect(workflow.stages[0]).toMatchObject({
      label: "Discover",
      entry: "acme-interview",
    });
    expect(workflow.stages[1]).toMatchObject({ entry: "acme-draft-plan" });
    expect(workflow.stages[3]).toMatchObject({ optional: true });
  });

  test("a chain around the Mate stage skill starts with its first step", () => {
    const workflow = workflowOf(
      stagesOf(`  - id: apply
    steps: [{ skill: acme-prepare }, { skill: mate-apply-change }, { skill: acme-verify }]
${TAIL}`),
    );
    expect(workflow.stages[0]).toMatchObject({
      label: "Apply change",
      entry: "acme-prepare",
      steps: [
        { skill: "acme-prepare" },
        { skill: "mate-apply-change", own: true },
        { skill: "acme-verify" },
      ],
    });
  });

  test("a declared stage keeps its built-in id's Milestone; a custom stage has none", () => {
    const workflow = workflowOf(
      stagesOf(`  - id: apply
    label: Build
    steps: [{ skill: acme-build }]
  - id: security-review
    steps: [{ skill: acme-scan }]
${TAIL}`),
    );
    expect(workflow.stages[0]).toMatchObject({
      label: "Build",
      milestone: "implemented",
    });
    expect(workflow.stages[1]).not.toHaveProperty("milestone");
    expect(workflow.stages[2]).toMatchObject({ milestone: "submitted" });
  });

  test("a replaced Mate stage skill starts its stage", () => {
    const workflow = workflowOf(
      stagesOf(`  - id: apply\n    steps: [{ skill: acme-apply }]\n${TAIL}`),
    );
    expect(workflow.stages[0]).toMatchObject({
      entry: "acme-apply",
      steps: [{ skill: "acme-apply" }],
    });
  });

  test("steps may run before and after submit's Mate skill", () => {
    const workflow = workflowOf(
      stagesOf(`  - id: submit
    artifact: openspec
    steps: [{ skill: acme-pr-check }, { skill: mate-submit-change }]
${PUBLISH}`),
    );
    expect(workflow.stages[0]).toMatchObject({ entry: "acme-pr-check" });
  });

  test("next names the following required stage and the optional ones skipped", () => {
    const workflow = builtinWorkflow();
    expect(nextStage(workflow, "explore")).toEqual({
      id: "propose",
      kind: "skill",
      entry: "mate-propose-change",
      optional: [],
    });
    expect(nextStage(workflow, "propose")).toMatchObject({
      id: "review",
      kind: "review",
    });
    expect(nextStage(workflow, "apply")).toEqual({
      id: "submit",
      kind: "skill",
      entry: "mate-submit-change",
      optional: [
        { id: "inspect-outcome", entry: "mate-show-me" },
        { id: "refine-code", entry: "mate-simplify-code" },
      ],
    });
    expect(nextStage(workflow, "publish")).toBeNull();
  });
});

describe("stage validation", () => {
  test("a duplicate id names the second stage", () => {
    const source = stagesOf(
      `  - id: apply\n    steps: [{ skill: acme-a }]\n  - id: apply\n    steps: [{ skill: acme-b }]\n${TAIL}`,
    );
    expect(problemAt(source, "stages[1].id")).toContain("duplicate");
  });

  test("an invalid id, label and optional are named", () => {
    const source = stagesOf(
      `  - id: Apply_Now\n    label: ""\n    optional: maybe\n    steps: [{ skill: acme-a }]\n${TAIL}`,
    );
    const paths = problemsOf(source).map((problem) => problem.path);
    expect(paths).toEqual(["stages[0].id", "stages[0].label", "stages[0].optional"]);
  });

  test("a stage needs exactly one of steps and review", () => {
    expect(problemAt(stagesOf(`  - id: plan\n${TAIL}`), "stages[0]")).toContain("needs");
    const both = stagesOf(
      `  - id: plan\n    steps: [{ skill: acme-a }]\n    review: schema\n${TAIL}`,
    );
    expect(problemAt(both, "stages[0]")).toContain("not both");
  });

  test("empty steps are refused", () => {
    expect(
      problemAt(stagesOf(`  - id: plan\n    steps: []\n${TAIL}`), "stages[0].steps"),
    ).toContain("at least one");
  });

  test("a bare skill name is not a step", () => {
    const source = stagesOf(`  - id: plan\n    steps: [acme-plan]\n${TAIL}`);
    expect(problemAt(source, "stages[0].steps[0]")).toContain("a step is a mapping");
  });

  test("a step with another key is refused", () => {
    const source = stagesOf(`  - id: plan\n    steps: [{ builtin: acme-plan }]\n${TAIL}`);
    expect(problemAt(source, "stages[0].steps[0]")).toContain("names a `skill`");
  });

  test("an invalid skill name is refused", () => {
    const source = stagesOf(`  - id: plan\n    steps: [{ skill: Acme_Plan }]\n${TAIL}`);
    expect(problemAt(source, "stages[0].steps[0].skill")).toContain("lower-case");
  });

  test("mate-archive-change is never a step", () => {
    const source = stagesOf(`  - id: plan\n    steps: [{ skill: mate-archive-change }]\n${TAIL}`);
    expect(problemAt(source, "stages[0].steps[0].skill")).toContain("never a step");
  });

  test("a skill is one step of the Delivery Path", () => {
    const source = stagesOf(
      `  - id: plan\n    steps: [{ skill: acme-check }]\n  - id: build\n    steps: [{ skill: acme-check }, { skill: acme-build }]\n${TAIL}`,
    );
    expect(problemsOf(source).map((problem) => problem.path)).toEqual(["stages[1].steps[0].skill"]);
    expect(problemAt(source, "stages[1].steps[0].skill")).toContain(
      "`acme-check` is already a step of `plan`",
    );
  });

  test("a skill following in another stage is refused too", () => {
    const source = stagesOf(
      `  - id: plan\n    steps: [{ skill: acme-check }]\n  - id: build\n    steps: [{ skill: acme-build }, { skill: acme-check }]\n${TAIL}`,
    );
    expect(problemAt(source, "stages[1].steps[1].skill")).toContain("already a step of `plan`");
  });

  test("a Mate stage skill in another stage names its own", () => {
    const source = stagesOf(`  - id: plan\n    steps: [{ skill: mate-propose-change }]\n${TAIL}`);
    expect(problemAt(source, "stages[0].steps[0].skill")).toContain("belongs to `propose`");
  });

  test("a Mate stage skill twice in its stage is refused", () => {
    const source = stagesOf(
      `  - id: apply\n    steps: [{ skill: mate-apply-change }, { skill: mate-apply-change }]\n${TAIL}`,
    );
    expect(problemAt(source, "stages[0].steps[1].skill")).toContain("twice");
  });

  test("any skill twice in one stage is refused at the second", () => {
    const source = stagesOf(
      `  - id: build\n    steps: [{ skill: acme-check }, { skill: acme-build }, { skill: acme-check }]\n${TAIL}`,
    );
    expect(problemsOf(source).map((problem) => problem.path)).toEqual(["stages[0].steps[2].skill"]);
    expect(problemAt(source, "stages[0].steps[2].skill")).toContain("twice");
  });

  test("publish without its Mate skill says what the chain needs", () => {
    const source = stagesOf(`${SUBMIT}  - id: publish\n    steps: [{ skill: acme-publish }]\n`);
    expect(problemAt(source, "stages[1].steps")).toContain("{ skill: mate-publish-artifact }");
  });

  test("a stage after publish is refused", () => {
    const source = stagesOf(`${TAIL}  - id: announce\n    steps: [{ skill: acme-announce }]\n`);
    expect(problemAt(source, "stages[2]")).toContain("`submit` and `publish` end the path");
  });

  test("an optional stage between submit and publish is refused", () => {
    const source = stagesOf(
      `${SUBMIT}  - id: notify-team\n    optional: true\n    steps: [{ skill: acme-notify }]\n${PUBLISH}`,
    );
    expect(problemAt(source, "stages")).toContain("`submit` and `publish` end the path");
  });

  const submitWith = (steps: string): string =>
    stagesOf(`  - id: submit\n    artifact: openspec\n    steps: [${steps}]\n${PUBLISH}`);

  test("the pull request skill is a step of submit after mate-submit-change", () => {
    const source = submitWith("{ skill: mate-submit-change }, { skill: mate-write-pr }");
    expect(workflowOf(source).stages[0]).toMatchObject({
      steps: [{ skill: "mate-submit-change", own: true }, { skill: "mate-write-pr" }],
    });
  });

  test("the pull request skill before mate-submit-change is refused", () => {
    const source = submitWith("{ skill: mate-write-pr }, { skill: mate-submit-change }");
    expect(problemAt(source, "stages[0].steps[0].skill")).toContain(
      "`mate-write-pr` stands after `mate-submit-change`",
    );
  });

  test("the pull request skill in another stage names submit", () => {
    const source = stagesOf(
      `  - id: apply\n    steps: [{ skill: mate-apply-change }, { skill: mate-write-pr }]\n${TAIL}`,
    );
    expect(problemAt(source, "stages[0].steps[1].skill")).toContain("belongs to `submit`");
  });

  test("the pull request skill twice in submit is refused at the second", () => {
    const source = submitWith(
      "{ skill: mate-submit-change }, { skill: mate-write-pr }, { skill: mate-write-pr }",
    );
    expect(problemAt(source, "stages[0].steps[2].skill")).toContain("twice");
  });

  test("a path without submit and publish is refused", () => {
    const source = stagesOf(`  - id: apply\n    steps: [{ skill: mate-apply-change }]\n`);
    expect(problemAt(source, "stages")).toContain("end the path");
  });

  test("submit and publish are never optional", () => {
    const source = stagesOf(
      `  - id: submit\n    artifact: openspec\n    optional: true\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`,
    );
    expect(problemAt(source, "stages[0].optional")).toContain("never optional");
  });

  test.each([
    ["", ["stages[0].when"]],
    ["    optional: true\n", ["stages[0].when", "stages[0].optional"]],
  ])("submit and publish take no `when`", (optional, paths) => {
    const when = `    when: Always.\n${optional}`;
    for (const [id, source] of [
      ["submit", stagesOf(`${SUBMIT}${when}${PUBLISH}`)],
      ["publish", stagesOf(`${SUBMIT}${PUBLISH}${when}`)],
    ] as const) {
      const verdict = parseWorkflow(source);
      if (verdict.ok) throw new Error("expected problems");
      const at = id === "submit" ? "stages[0]" : "stages[1]";
      expect(verdict.problems.map(({ path }) => path)).toEqual(
        paths.map((path) => path.replace("stages[0]", at)),
      );
      expect(verdict.problems[0]!.message).toBe(`\`${id}\` always runs and takes no \`when\``);
    }
  });

  test("a review is schema or a list of artifact ids", () => {
    const source = stagesOf(`  - id: review\n    review: everything\n${TAIL}`);
    expect(problemAt(source, "stages[0].review")).toContain("`schema` or a list");
  });

  test("an artifact is reviewed in one review stage", () => {
    const source = stagesOf(
      `  - id: first\n    review: [specs]\n  - id: second\n    review: schema\n${TAIL}`,
    );
    expect(problemAt(source, "stages[1].review")).toContain("one review stage");
  });

  test("unknown keys fail at every level", () => {
    const paths = problemsOf(
      `version: 1\nextra: 1\nstages:\n  - id: plan\n    prompt: hi\n    steps: [{ skill: acme-a }]\n${TAIL}`,
    ).map((problem) => problem.path);
    expect(paths).toEqual(["extra", "stages[0].prompt"]);
  });

  test("a publishing key is refused like any unknown key", () => {
    const source = "version: 1\npublishing: { mode: single }\n";
    expect(problemAt(source, "publishing")).toContain("unknown key `publishing`");
  });
});

describe("strict reading", () => {
  test("invalid YAML is a problem of the file", () => {
    expect(problemsOf("version: 1\nstages: [")[0]).toMatchObject({ path: "" });
  });

  test("duplicate keys are refused", () => {
    expect(problemsOf("version: 1\nversion: 1\n")[0]!.message).toContain("unique");
  });

  test("anchors and aliases are refused with their key path", () => {
    const source = stagesOf(
      `  - id: plan\n    steps: &chain [{ skill: acme-a }]\n  - id: build\n    steps: *chain\n${TAIL}`,
    );
    expect(problemsOf(source)).toEqual([
      { path: "stages[0].steps", message: "anchors are not allowed" },
      { path: "stages[1].steps", message: "aliases are not allowed" },
    ]);
  });

  test("a missing version is refused", () => {
    expect(problemAt("stages: []\n", "version")).toContain("required");
  });

  test("a newer format asks for a newer Mate", () => {
    expect(problemsOf("version: 2\nanything: goes\n")).toEqual([
      { path: "version", message: "version 2 needs a newer mate to read it" },
    ]);
  });

  test("a file that is no mapping is refused", () => {
    expect(problemsOf("- a\n- b\n")[0]!.message).toContain("mapping");
  });
});

describe("artifact types", () => {
  test("a custom type with every key", () => {
    const [type] = workflowOf(`version: 1\n${NOTES}stages:\n${TAIL}`).artifacts;
    expect(type).toEqual({
      name: "acme-notes",
      change: "notes/{name}/",
      published: ["notes/index.md"],
      archive: "notes-history/{id}/",
      reviews: [
        { id: "brief", file: "brief.md" },
        { id: "plan", file: "plan.md" },
      ],
      hooks: {
        check: { run: "acme-notes lint {change}" },
        apply: { run: "acme-notes merge {change}" },
        validate: { run: "acme-notes verify {files}" },
      },
    });
  });

  test("the built-in type is never declared", () => {
    const source = `version: 1\nartifacts:\n  openspec:\n    change: specs/{name}/\n`;
    expect(problemAt(source, "artifacts.openspec")).toContain("built in");
  });

  test("change needs {name} and archive {id} as the last segment", () => {
    const source = typeOf(
      `    change: notes/\n    archive: history/{name}/\n    published: [a.md]\n${APPLY}`,
    );
    const paths = problemsOf(source).map((problem) => problem.path);
    expect(paths).toEqual(["artifacts.acme-notes.change", "artifacts.acme-notes.archive"]);
  });

  test("records under the Mate folder are refused", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    archive: .mate/notes/{id}/\n    published: [a.md]\n${APPLY}`,
    );
    expect(problemAt(source, "artifacts.acme-notes.archive")).toBe("`.mate/` is mate's");
  });

  test("an archive inside published names both keys", () => {
    const source = typeOf(
      `    change: drafts/{name}/\n    archive: notes/archive/{id}/\n    published: [notes/**]\n${APPLY}`,
    );
    expect(problemsOf(source)).toEqual([
      {
        path: "artifacts.acme-notes.published[0]",
        message: "overlaps `artifacts.acme-notes.archive`",
      },
    ]);
  });

  test("a type may not reach into the built-in type's paths", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [openspec/specs/acme/spec.md]\n${APPLY}`,
    );
    expect(problemAt(source, "artifacts.acme-notes.published[0]")).toContain("built-in type");
  });

  test("two types may not share a path", () => {
    const source = `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
${APPLY}  acme-memos:
    change: notes/{name}/
    published: [memos.md]
${APPLY}`;
    expect(problemAt(source, "artifacts.acme-memos.change")).toBe(
      "overlaps `artifacts.acme-notes.change`",
    );
  });

  test("a published path leaving the companion is refused", () => {
    const source = typeOf(`    change: notes/{name}/\n    published: [../notes.md]\n${APPLY}`);
    expect(problemAt(source, "artifacts.acme-notes.published[0]")).toContain(
      "inside the companion",
    );
  });

  test("a review path leaving the change folder is refused", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    reviews: { plan: ../plan.md }\n${APPLY}`,
    );
    expect(problemAt(source, "artifacts.acme-notes.reviews.plan")).toContain("inside");
  });

  test("publish.apply is required", () => {
    const source = typeOf(`    change: notes/{name}/\n    published: [a.md]\n    publish: {}\n`);
    expect(problemAt(source, "artifacts.acme-notes.publish.apply")).toContain("required");
  });

  test("a skill is no hook", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { skill: acme-merge }\n`,
    );
    expect(problemAt(source, "artifacts.acme-notes.publish.apply")).toBe(
      "a hook is `builtin` or `run`",
    );
  });

  test("an unknown built-in hook is refused", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { builtin: acme }\n`,
    );
    expect(problemAt(source, "artifacts.acme-notes.publish.apply.builtin")).toContain(
      "no built-in",
    );
  });

  test("{archive} needs a declared archive", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { run: "mv {change} {archive}" }\n`,
    );
    expect(problemAt(source, "artifacts.acme-notes.publish.apply.run")).toContain("`archive`");
  });

  test("a quoted placeholder is refused", () => {
    for (const run of [
      `acme-notes merge \\"{change}\\"`,
      "acme-notes merge '{change}/x'",
      // Inside a double-quoted word the substituted reference would stand unquoted.
      `cat "notes/{name}/tasks.md"`,
      // `{files}` would never reach the nested shell.
      "sh -c 'acme-notes lint {files}'",
    ]) {
      const source = typeOf(
        `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { run: ${JSON.stringify(run)} }\n`,
      );
      expect(problemAt(source, "artifacts.acme-notes.publish.apply.run")).toContain("quotes");
    }
  });

  test("an unquoted placeholder is allowed, files passed on to a nested shell too", () => {
    for (const run of [
      "acme-notes merge {change}/x",
      `sh -c 'acme-notes lint "$@"' sh {files}`,
      `echo "done" {name}`,
    ]) {
      const source = typeOf(
        `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { run: ${JSON.stringify(run)} }\n`,
      );
      expect(workflowOf(source).artifacts).toBeDefined();
    }
  });

  test("a run command hiding text from the terminal is refused", () => {
    for (const hidden of ["\\r", "\\e[2K", "\\x9b", "\\u202e", "\\u200b"]) {
      const source = typeOf(
        `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { run: "curl acme #${hidden} acme-notes merge" }\n`,
      );
      expect(problemAt(source, "artifacts.acme-notes.publish.apply.run")).toContain("control");
    }
  });

  test("a multi-line run command with tabs is allowed", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    publish:\n      apply: { run: "acme-notes merge {change}\\n\\tacme-notes lint" }\n`,
    );
    expect(workflowOf(source).artifacts).toBeDefined();
  });

  test("unknown keys of a type and its hook groups are refused", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    published: [a.md]\n    derived: [b.md]\n    submit: { lint: 1 }\n${APPLY}`,
    );
    expect(problemsOf(source).map((problem) => problem.path)).toEqual([
      "artifacts.acme-notes.derived",
      "artifacts.acme-notes.submit.lint",
    ]);
  });
});

describe("a type that touches no Working Repository", () => {
  const ARCHIVE_ONLY = "    publish:\n      apply: { builtin: archive-only }\n";

  test("a research type archives its folder without a published file or a trusted command", () => {
    const source = `version: 1\nartifacts:\n  research:\n    change: research/{name}/\n    archive: notes/research/{id}/\n    delivery: none\n${ARCHIVE_ONLY}stages:\n${TAIL}`;
    expect(workflowOf(source).artifacts).toEqual([
      {
        name: "research",
        change: "research/{name}/",
        published: [],
        archive: "notes/research/{id}/",
        reviews: [],
        hooks: { apply: { builtin: "archive-only" } },
        delivery: "none",
      },
    ]);
  });

  test("a delivery other than none is refused", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    archive: notes-history/{id}/\n    delivery: branch\n${ARCHIVE_ONLY}`,
    );
    expect(problemAt(source, "artifacts.acme-notes.delivery")).toBe(
      "`delivery` is `none` or absent",
    );
  });

  test("an archive-only type may leave published empty", () => {
    const source = typeOf(
      `    change: notes/{name}/\n    archive: notes-history/{id}/\n    published: []\n${ARCHIVE_ONLY}`,
    );
    expect(workflowOf(source).artifacts[0]?.published).toEqual([]);
  });

  test("archive-only without archive is refused", () => {
    const source = typeOf(`    change: notes/{name}/\n${ARCHIVE_ONLY}`);
    expect(problemsOf(source)).toEqual([
      {
        path: "artifacts.acme-notes.archive",
        message: "`archive-only` needs `archive`: publication keeps the change folder there",
      },
    ]);
  });

  test("a run: type still lists a published glob", () => {
    const source = typeOf(`    change: notes/{name}/\n    archive: notes-history/{id}/\n${APPLY}`);
    expect(problemAt(source, "artifacts.acme-notes.published")).toBe(
      "`published` lists at least one path glob",
    );
  });
});

describe("submit names its artifact type", () => {
  const submitWith = (artifact: string): string =>
    `version: 1\n${NOTES}stages:\n  - id: submit\n    artifact: ${artifact}\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`;

  test("a declared type", () => {
    expect(workflowOf(submitWith("acme-notes")).submitArtifact).toBe("acme-notes");
  });

  test("an unknown type is refused", () => {
    expect(problemAt(submitWith("acme-missing"), "stages[0].artifact")).toContain("unknown");
  });

  test("the built-in type", () => {
    const workflow = workflowOf(submitWith("openspec"));
    expect(workflow.submitArtifact).toBe("openspec");
    expect(workflow.artifacts.map((type) => type.name)).toEqual(["acme-notes"]);
  });

  test("a submit without a type is refused: no fallback to the built-in type", () => {
    const source = stagesOf(
      "  - id: submit\n    steps: [{ skill: mate-submit-change }]\n" + PUBLISH,
    );
    expect(problemAt(source, "stages[0].artifact")).toContain("names the artifact type");
  });

  test("no other stage sets artifact", () => {
    const source = `version: 1\n${NOTES}stages:\n  - id: draft\n    artifact: acme-notes\n    steps: [{ skill: acme-draft }]\n${TAIL}`;
    expect(problemAt(source, "stages[0].artifact")).toContain("only `submit`");
  });
});

describe("loadWorkflow", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  async function companion(declaration?: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-workflow-"));
    dirs.push(dir);
    if (declaration !== undefined) {
      await fs.mkdir(path.join(dir, ".mate", "config"), { recursive: true });
      await fs.writeFile(path.join(dir, WORKFLOW_FILE), declaration);
    }
    return dir;
  }

  test("no file is the default", async () => {
    expect(await loadWorkflow(await companion())).toEqual({
      ok: true,
      workflow: builtinWorkflow(),
    });
  });

  test("an invalid file is never the default", async () => {
    const verdict = await loadWorkflow(await companion("version: 1\nstages: nope\n"));
    expect(verdict).toMatchObject({ ok: false, file: WORKFLOW_FILE });
  });

  test("a declared skill missing from the companion is a warning only", async () => {
    const dir = await companion(
      stagesOf(
        `  - id: apply\n    steps: [{ skill: acme-apply }, { skill: acme-verify }]\n${TAIL}`,
      ),
    );
    await fs.mkdir(path.join(dir, ".agents", "skills", "acme-verify"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(dir, ".agents", "skills", "acme-verify", "SKILL.md"),
      "# verify\n",
    );
    const verdict = await loadWorkflow(dir);
    if (!verdict.ok || !verdict.workflow) throw new Error("expected a valid declaration");
    expect(verdict.workflow.warnings.map((warning) => warning.split(" ")[0])).toEqual([
      "acme-apply",
    ]);
  });

  test("a companion's own skill without any Mate line gives no warning", async () => {
    const dir = await companion(
      stagesOf(
        `  - id: security-review\n    steps: [{ skill: acme-security-review }]\n  - id: apply\n    steps: [{ skill: mate-apply-change }, { skill: acme-verify }]\n${TAIL}`,
      ),
    );
    for (const name of ["acme-verify", "acme-security-review"]) {
      await fs.mkdir(path.join(dir, ".claude", "skills", name), {
        recursive: true,
      });
      await fs.writeFile(path.join(dir, ".claude", "skills", name, "SKILL.md"), `# ${name}\n`);
    }

    const verdict = await loadWorkflow(dir);
    if (!verdict.ok || !verdict.workflow) throw new Error("expected a valid declaration");
    expect(verdict.workflow.warnings).toEqual([]);
  });

  async function withCapabilities(dir: string, names: string[], engines = ""): Promise<string> {
    await fs.mkdir(path.join(dir, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(dir, ".mate", "config", "framework.yaml"),
      `${engines}capabilities:\n${names.map((name) => `  - name: ${name}\n`).join("")}`,
    );
    return dir;
  }

  test("no file with the openspec capability is the built-in workflow", async () => {
    const dir = await withCapabilities(await companion(), ["openspec"]);
    expect(await loadWorkflow(dir)).toEqual({
      ok: true,
      workflow: builtinWorkflow(),
    });
    expect(readWorkflow(dir)).toEqual({
      ok: true,
      workflow: builtinWorkflow(),
    });
  });

  test("the shipped declaration copied into a companion is a valid declaration of the same path", async () => {
    const dir = await withCapabilities(
      await companion(await fs.readFile(BUILTIN_WORKFLOW_FILE, "utf8")),
      ["openspec"],
      `engines:\n  mate: ">=${STAGE_TEXTS_VERSION}"\n`,
    );
    const verdict = await loadWorkflow(dir);
    if (!verdict.ok || !verdict.workflow) throw new Error("expected a valid declaration");
    expect(verdict.workflow.file).toBe(WORKFLOW_FILE);
    expect(verdict.workflow.stages.map((stage) => [stage.id, stage.source])).toEqual(
      builtinWorkflow().stages.map((stage) => [stage.id, "declared"]),
    );
  });

  test("no file without the openspec capability is no workflow", async () => {
    const dir = await withCapabilities(await companion(), ["rtk"]);
    expect(await loadWorkflow(dir)).toEqual({ ok: true, workflow: null });
    expect(readWorkflow(dir)).toEqual({ ok: true, workflow: null });
  });

  test("a declaration is validated without the openspec capability", async () => {
    const dir = await withCapabilities(await companion(stagesOf(TAIL)), ["rtk"]);
    expect(await loadWorkflow(dir)).toMatchObject({
      ok: false,
      problems: [{ path: "stages[0].artifact" }],
    });
  });
});

describe("OpenSpec parts need the openspec capability", () => {
  const without = (source: string) => parseWorkflow(source, WORKFLOW_FILE, { openspec: false });

  test("the built-in type is refused", () => {
    const verdict = without(stagesOf(TAIL));
    expect(verdict).toMatchObject({
      ok: false,
      problems: [
        {
          path: "stages[0].artifact",
          message: "the `openspec` type needs the openspec capability",
        },
      ],
    });
  });

  test("an OpenSpec skill is refused", () => {
    const verdict = without(
      `version: 1\n${NOTES}stages:\n  - id: propose\n    steps: [{ skill: mate-propose-change }]\n  - id: submit\n    artifact: acme-notes\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`,
    );
    expect(verdict).toMatchObject({
      ok: false,
      problems: [
        {
          path: "stages[0].steps[0].skill",
          message: "`mate-propose-change` needs the openspec capability",
        },
      ],
    });
  });

  test("a path of general skills passes", () => {
    const verdict = without(
      `version: 1\n${NOTES}stages:\n  - id: clarify-intent\n    steps: [{ skill: mate-clarify-intent }]\n  - id: draft\n    steps: [{ skill: acme-draft }]\n  - id: submit\n    artifact: acme-notes\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`,
    );
    expect(verdict.ok).toBe(true);
  });
});

describe("branch naming", () => {
  const withBranch = (branch: string): string =>
    `version: 1\nbranch:\n${branch}stages:\n  - id: build\n    steps: [{ skill: acme-build }]\n${TAIL}`;

  test("a template with kinds is kept, default first", () => {
    const workflow = workflowOf(
      withBranch('  template: "{kind}/{ticket}-{workset}"\n  kinds: [feature, bugfix]\n'),
    );
    expect(workflow.branch).toEqual({
      template: "{kind}/{ticket}-{workset}",
      kinds: ["feature", "bugfix"],
    });
  });

  test("a template without {kind} needs no kinds", () => {
    const workflow = workflowOf(withBranch("  template: feature/{ticket}-{workset}\n"));
    expect(workflow.branch).toEqual({
      template: "feature/{ticket}-{workset}",
      kinds: [],
    });
  });

  test("a ticket format needs no template", () => {
    expect(workflowOf(withBranch("  ticket: jira\n")).branch).toEqual({
      kinds: [],
      ticket: "jira",
    });
  });

  test("a workflow without branch sets none", () => {
    expect(workflowOf(stagesOf(TAIL)).branch).toBeUndefined();
    expect(builtinWorkflow().branch).toBeUndefined();
  });

  test.each([
    ["  kinds: [feature]\n", "branch.kinds", "needs {kind}"],
    ["  ticket: linear\n", "branch.ticket", "`none` or `jira`"],
    ['  template: "{kind}/{workset}"\n', "branch.kinds", "needs a kinds list"],
    ['  template: "{kind}/{workset}"\n  kinds: [Feature]\n', "branch.kinds", "lower-case"],
    ["  template: feature/{workset}\n  kinds: [feature]\n", "branch.kinds", "needs {kind}"],
    ['  template: "{kind}-{workset}"\n  kinds: [feature]\n', "branch.template", "{kind} must sit"],
    ["  template: feature/{user}-{workset}\n", "branch.template", "unknown placeholder"],
    ["  template: feature/{workset}\n  prefix: x\n", "branch.prefix", "unknown key"],
  ])("%p is refused at %s", (branch, at, message) => {
    expect(problemAt(withBranch(branch), at)).toContain(message);
  });

  test("an invalid declaration keeps a valid branch section", () => {
    const broken = (branch: string): string =>
      `version: 1\n${branch}stages:\n  - id: build\n    steps: [{ skill: acme-build }]\n`;
    const kept = parseWorkflow(broken("branch:\n  template: feature/{workset}\n  ticket: jira\n"));
    expect(kept).toMatchObject({
      ok: false,
      branch: { template: "feature/{workset}", kinds: [], ticket: "jira" },
    });
    expect(parseWorkflow(broken(""))).toMatchObject({
      ok: false,
      branch: null,
    });
    const unreadable = parseWorkflow(broken("branch: feature\n"));
    expect(unreadable.ok).toBe(false);
    expect("branch" in unreadable).toBe(false);
  });

  test("an invalid branch key drops only itself", () => {
    const verdict = parseWorkflow(
      withBranch('  template: "{kind}/{ticket}-{workset}"\n  kinds: [feature]\n  ticket: Jira\n'),
    );
    expect(verdict).toMatchObject({
      ok: false,
      branch: { template: "{kind}/{ticket}-{workset}", kinds: ["feature"] },
    });
    expect(verdict.ok === false && verdict.branch?.ticket).toBeUndefined();
  });

  test("branch must be a mapping", () => {
    expect(problemAt(`version: 1\nbranch: feature\nstages:\n${TAIL}`, "branch")).toContain(
      "mapping",
    );
  });
});

describe("named Delivery Paths", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  const BUGFIX = `version: 1\nlabel: Bugfix\nstages:\n  - id: propose\n    steps: [{ skill: mate-propose-change }]\n  - id: apply\n    steps: [{ skill: mate-apply-change }]\n${TAIL}`;

  async function companion(
    files: Record<string, string>,
    framework = "capabilities:\n  - name: openspec\n",
  ): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-paths-"));
    dirs.push(dir);
    await fs.mkdir(path.join(dir, ".mate", "config", "workflows"), { recursive: true });
    await fs.writeFile(path.join(dir, ".mate", "config", "framework.yaml"), framework);
    for (const [file, text] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, ".mate", "config", file), text);
    }
    return dir;
  }

  async function problemsIn(dir: string): Promise<WorkflowProblem[]> {
    const verdict = await loadWorkflows(dir);
    if (verdict.ok) throw new Error("expected the declarations to be invalid");
    return verdict.problems;
  }

  test("a bugfix path beside the built-in default", async () => {
    const verdict = await loadWorkflows(await companion({ "workflows/bugfix.yaml": BUGFIX }));
    if (!verdict.ok || !verdict.paths) throw new Error(JSON.stringify(verdict));
    expect(verdict.paths.default).toEqual(builtinWorkflow());
    const bugfix = verdict.paths.named.get("bugfix")!;
    expect(bugfix.stages.map((stage) => stage.id)).toEqual([
      "propose",
      "apply",
      "submit",
      "publish",
    ]);
    expect(bugfix).toMatchObject({ file: ".mate/config/workflows/bugfix.yaml", label: "Bugfix" });
  });

  test("a path named default is refused", async () => {
    const dir = await companion({ "workflows/default.yaml": BUGFIX });
    expect(await problemsIn(dir)).toEqual([
      {
        path: "workflows/default.yaml",
        message: "`default` names the path of `.mate/config/workflow.yaml`",
      },
    ]);
  });

  test("a named path declaring artifact types is refused", async () => {
    const dir = await companion({ "workflows/bugfix.yaml": `${BUGFIX}${NOTES}` });
    expect(await problemsIn(dir)).toEqual([
      {
        path: "workflows/bugfix.yaml: artifacts",
        message: "artifact types are declared in `.mate/config/workflow.yaml`",
      },
    ]);
  });

  test("submit names a type declared in the default file", async () => {
    const dir = await companion({
      "workflow.yaml": `version: 1\n${NOTES}stages:\n${TAIL}`,
      "workflows/notes.yaml": `version: 1\nstages:\n  - id: submit\n    artifact: acme-notes\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`,
    });
    const verdict = await loadWorkflows(dir);
    if (!verdict.ok || !verdict.paths) throw new Error(JSON.stringify(verdict));
    expect(verdict.paths.named.get("notes")).toMatchObject({
      submitArtifact: "acme-notes",
      artifacts: [{ name: "acme-notes" }],
    });
  });

  test("a named path submits a type declared in a file without stages", async () => {
    const dir = await companion(
      {
        "workflow.yaml": `version: 1\n${NOTES}`,
        "workflows/notes.yaml": `version: 1\nstages:\n  - id: submit\n    artifact: acme-notes\n    steps: [{ skill: mate-submit-change }]\n${PUBLISH}`,
      },
      `engines:\n  mate: ">=${ARTIFACT_PATHS_VERSION}"\ncapabilities:\n  - name: openspec\n`,
    );
    const verdict = await loadWorkflows(dir);
    if (!verdict.ok || !verdict.paths) throw new Error(JSON.stringify(verdict));
    expect(verdict.paths.default.stages).toEqual(builtinWorkflow().stages);
    expect(verdict.paths.named.get("notes")).toMatchObject({ submitArtifact: "acme-notes" });
  });

  test("delivery: none, archive-only or a file without stages needs the artifact paths floor", async () => {
    const research = `artifacts:\n  research:\n    change: research/{name}/\n    archive: notes/research/{id}/\n`;
    const declarations = [
      `version: 1\n${NOTES}`,
      `version: 1\n${research}    published: [research-index.md]\n    delivery: none\n${APPLY}stages:\n${TAIL}`,
      `version: 1\n${research}    publish:\n      apply: { builtin: archive-only }\nstages:\n${TAIL}`,
    ];
    for (const declaration of declarations) {
      const below = await companion({ "workflow.yaml": declaration });
      expect(await problemsIn(below)).toEqual([
        {
          path: "framework.yaml: engines.mate",
          message: `set \`engines.mate: ">=${ARTIFACT_PATHS_VERSION}"\`, needed by \`workflow.yaml\` (\`delivery: none\`, \`builtin: archive-only\` or a workflow without \`stages\`); an older mate reads these workflows as invalid`,
        },
      ]);
      const raised = await companion(
        { "workflow.yaml": declaration },
        `engines:\n  mate: ">=${ARTIFACT_PATHS_VERSION}"\n`,
      );
      expect((await loadWorkflows(raised)).ok).toBe(true);
    }
    const plain = await companion({ "workflow.yaml": `version: 1\n${NOTES}stages:\n${TAIL}` });
    expect((await loadWorkflows(plain)).ok).toBe(true);
  });

  test("stage texts need their floor, named once with every file that uses them", async () => {
    const described = (body: string) =>
      body.replace(
        "stages:\n",
        "stages:\n  - id: acme-check\n    description: Checks.\n    steps: [{ skill: acme-check }]\n",
      );
    const plain = `version: 1\nstages:\n${TAIL}`;
    const problem = (files: string) => ({
      path: "framework.yaml: engines.mate",
      message: `set \`engines.mate: ">=${STAGE_TEXTS_VERSION}"\`, needed by ${files} (\`description\`, \`when\` or \`outputs\` on a stage); an older mate reads these workflows as invalid`,
    });
    const declarations: Array<[string, Record<string, string>]> = [
      [".mate/config/workflow.yaml", { "workflow.yaml": described(plain) }],
      [".mate/config/workflows/bugfix.yaml", { "workflows/bugfix.yaml": described(BUGFIX) }],
      [
        ".mate/config/workflow.yaml",
        { "workflow.yaml": described(plain), "workflows/bugfix.yaml": described(BUGFIX) },
      ],
    ];
    for (const [file, files] of declarations) {
      const below = await companion(files, "capabilities:\n  - name: openspec\n");
      const names = Object.keys(files)
        .map((name) => `\`${name}\``)
        .join(", ");
      expect(await loadWorkflows(below)).toEqual({
        ok: false,
        file,
        problems: [problem(names)],
        branch: null,
      });
      const raised = await companion(
        files,
        `engines:\n  mate: ">=${STAGE_TEXTS_VERSION}"\ncapabilities:\n  - name: openspec\n`,
      );
      expect((await loadWorkflows(raised)).ok).toBe(true);
    }
  });

  test("a companion that needs both floors is told only the higher one", async () => {
    const files = {
      "workflow.yaml": `version: 1\n${NOTES}`,
      "workflows/bugfix.yaml": BUGFIX.replace(
        "stages:\n",
        "stages:\n  - id: acme-check\n    description: Checks.\n    steps: [{ skill: acme-check }]\n",
      ),
    };
    const openspec = "capabilities:\n  - name: openspec\n";
    const problems = await problemsIn(await companion(files, openspec));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain(`engines.mate: ">=${STAGE_TEXTS_VERSION}"`);
    expect(problems[0]!.message).toContain("`workflow.yaml` (`delivery: none`");
    expect(problems[0]!.message).toContain("`workflows/bugfix.yaml` (`description`");

    const partly = await companion(
      files,
      `engines:\n  mate: ">=${ARTIFACT_PATHS_VERSION}"\n${openspec}`,
    );
    const [problem] = await problemsIn(partly);
    expect(problem!.message).toContain("needed by `workflows/bugfix.yaml`");
    expect(problem!.message).not.toContain("delivery: none");
  });

  test("a branch section and stage texts share one floor problem", async () => {
    const problems = await problemsIn(
      await companion({
        "workflow.yaml": `version: 1\nbranch:\n  template: feature/{workset}\nstages:\n  - id: acme-check\n    description: Checks.\n    steps: [{ skill: acme-check }]\n${TAIL}`,
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toContain("(`description`");
    expect(problems[0]!.message).toContain("(a `branch` section)");
  });

  test("a missing floor comes before the problems of named files", async () => {
    const dir = await companion(
      {
        "workflow.yaml": `version: 1\n${NOTES}`,
        "workflows/bugfix.yaml": `${BUGFIX}acme: true\n`,
      },
      "capabilities:\n  - name: openspec\n",
    );
    const verdict = await loadWorkflows(dir);
    if (verdict.ok) throw new Error("expected problems");
    expect(verdict.file).toBe(WORKFLOW_FILE);
    expect(verdict.problems.map(({ path }) => path)).toEqual([
      "framework.yaml: engines.mate",
      "workflows/bugfix.yaml: acme",
    ]);
  });

  describe("files with a top-level mode key", () => {
    const FOREIGN =
      "version: 1\nid: case-review\nlabel: Case review\nitemLabel: Case\nmode: workspace\nartifact: { folder: cases }\nstages: []\n";

    test("are left out beside a named path, whatever the value but delivery", async () => {
      const dir = await companion({
        "workflows/case-review.yaml": FOREIGN,
        "workflows/bugfix.yaml": BUGFIX,
        "workflows/acme-alias.yaml": "key: &key mode\n*key : workspace\n",
        "workflows/acme-aliases.yaml": `mode: &mode workspace\nlist:\n${"  - *mode\n".repeat(150)}`,
        "workflows/Acme Later.yaml": "mode:\n",
      });
      const leftOut = [
        ".mate/config/workflows/Acme Later.yaml",
        ".mate/config/workflows/acme-alias.yaml",
        ".mate/config/workflows/acme-aliases.yaml",
        ".mate/config/workflows/case-review.yaml",
      ];
      for (const verdict of [await loadWorkflows(dir), readWorkflows(dir)]) {
        if (!verdict.ok || !verdict.paths) throw new Error(JSON.stringify(verdict));
        expect([...verdict.paths.named.keys()]).toEqual(["bugfix"]);
        expect(verdict.leftOut).toEqual(leftOut);
        expect(verdict.leftOutProblems).toEqual([]);
      }
    });

    test("may be named default", async () => {
      const dir = await companion({ "workflows/default.yaml": FOREIGN });
      expect(await loadWorkflows(dir)).toMatchObject({
        ok: true,
        leftOut: [".mate/config/workflows/default.yaml"],
      });
    });

    test("raise no engines.mate floor", async () => {
      const described = BUGFIX.replace("- id: apply\n", "- id: apply\n    description: Code it.\n");
      expect(
        (await loadWorkflows(await companion({ "workflows/bugfix.yaml": described }))).ok,
      ).toBe(false);
      const dir = await companion({ "workflows/bugfix.yaml": `${described}mode: delivery\n` });
      expect((await loadWorkflows(dir)).ok).toBe(true);
    });

    test("need no default path", async () => {
      const dir = await companion(
        { "workflows/case-review.yaml": FOREIGN },
        "capabilities:\n  - name: rtk\n",
      );
      expect(await loadWorkflows(dir)).toMatchObject({ ok: true, paths: null });
    });

    test.each([
      ["broken syntax", `${FOREIGN}steps: [\n`],
      ["mode twice", `${FOREIGN}mode: delivery\n`],
      ["an undefined alias", `${FOREIGN}steps: *missing\n`],
    ])("stay an error when damaged: %s", async (_name, text) => {
      const dir = await companion({ "workflows/case-review.yaml": text });
      expect(await loadWorkflows(dir)).toMatchObject({
        ok: false,
        file: ".mate/config/workflows/case-review.yaml",
      });
    });

    test("are told by that key at the top level alone", async () => {
      const dir = await companion({
        "workflows/bugfix.yaml": `${BUGFIX}itemLabel: { mode: workspace }\n`,
      });
      expect((await problemsIn(dir)).map((problem) => problem.path)).toEqual([
        "workflows/bugfix.yaml: itemLabel",
      ]);
    });
  });

  describe("mode: delivery files", () => {
    const FILE = "workflows/code-delivery.yaml";
    const OPENSPEC = "capabilities:\n  - name: openspec\n";
    const STAGES = `stages:\n  - id: apply\n    steps: [{ skill: mate-apply-change }]\n${TAIL}`;
    const DELIVERY = `version: 1\nid: code-delivery\nitemLabel: Change\nmode: delivery\n${STAGES}`;
    const DESCRIBED = DELIVERY.replace("- id: apply\n", "- id: apply\n    description: Code it.\n");

    async function readable(files: Record<string, string>, framework?: string) {
      const dir = await companion(files, framework);
      const verdict = await loadWorkflows(dir);
      if (!verdict.ok) throw new Error(JSON.stringify(verdict));
      expect(readWorkflows(dir)).toMatchObject({
        ok: true,
        leftOut: verdict.leftOut,
        leftOutProblems: verdict.leftOutProblems,
      });
      return { ...verdict, names: [...(verdict.paths?.named.keys() ?? [])] };
    }

    test("are named paths, with their itemLabel", async () => {
      const verdict = await readable({ [FILE]: DELIVERY, "workflows/bugfix.yaml": BUGFIX });
      expect(verdict.names).toEqual(["bugfix", "code-delivery"]);
      expect(verdict).toMatchObject({ leftOut: [], leftOutProblems: [] });
      const workflow = verdict.paths!.named.get("code-delivery")!;
      expect(workflow.stages.map((stage) => stage.id)).toEqual(["apply", "submit", "publish"]);
      expect(workflow).toMatchObject({
        file: `.mate/config/${FILE}`,
        submitArtifact: "openspec",
        itemLabel: "Change",
      });
    });

    test("need neither id nor itemLabel", async () => {
      const { names } = await readable({ [FILE]: `version: 1\nmode: delivery\n${STAGES}` });
      expect(names).toEqual(["code-delivery"]);
    });

    test("may submit a type declared in the default file", async () => {
      const verdict = await readable({
        "workflow.yaml": `version: 1\n${NOTES}stages:\n${TAIL}`,
        [FILE]: DELIVERY.replace("artifact: openspec", "artifact: acme-notes"),
      });
      expect(verdict.paths!.named.get("code-delivery")).toMatchObject({
        submitArtifact: "acme-notes",
      });
    });

    test.each([
      ["own artifact types", `${DELIVERY}${NOTES}`, [": artifacts"]],
      ["another id", DELIVERY.replace("id: code-delivery", "id: acme-delivery"), [": id"]],
      ["an id that is not text", DELIVERY.replace("id: code-delivery", "id:"), [": id"]],
      ["an itemLabel that is not text", DELIVERY.replace("Change", "3"), [": itemLabel"]],
      ["an unknown key", `${DELIVERY}acme: true\n`, [": acme"]],
      ["a newer version", DELIVERY.replace("version: 1", "version: 2"), [": version"]],
      ["an anchor", DELIVERY.replace("mode: ", "mode: &mode "), [": mode"]],
      [
        "several broken rules",
        `${DELIVERY.replace("Change", "3")}branch: {}\n`,
        [": branch", ": itemLabel"],
      ],
    ])("are left out with their problems: %s", async (_name, text, paths) => {
      const verdict = await readable({ [FILE]: text, "workflows/bugfix.yaml": BUGFIX });
      expect(verdict.names).toEqual(["bugfix"]);
      expect(verdict.leftOut).toEqual([`.mate/config/${FILE}`]);
      expect(verdict.leftOutProblems.map((problem) => problem.path)).toEqual(
        paths.map((at) => `${FILE}${at}`),
      );
    });

    test.each([
      ["default", "`default` names the path of `.mate/config/workflow.yaml`"],
      ["Bad_Name", "a path name uses lower-case letters, digits and hyphens"],
    ])("are left out under the refused name %s", async (name, message) => {
      const file = `workflows/${name}.yaml`;
      const verdict = await readable({
        [file]: DELIVERY.replace("code-delivery", name),
        "workflows/case-review.yaml": "mode: workspace\n",
      });
      expect(verdict.names).toEqual([]);
      expect(verdict.leftOut).toEqual(
        [`.mate/config/${file}`, ".mate/config/workflows/case-review.yaml"].toSorted(),
      );
      expect(verdict.leftOutProblems).toEqual([{ path: file, message }]);
    });

    test("are checked for their engines.mate floor alone", async () => {
      const below = await readable({
        [FILE]: DESCRIBED,
        "workflows/acme-delivery.yaml": DELIVERY.replace("code-delivery", "acme-delivery"),
      });
      expect(below.names).toEqual(["acme-delivery"]);
      expect(below.leftOut).toEqual([`.mate/config/${FILE}`]);
      expect(below.leftOutProblems).toEqual([
        {
          path: `${FILE}: framework.yaml: engines.mate`,
          message: expect.stringContaining(`engines.mate: ">=${STAGE_TEXTS_VERSION}"`),
        },
      ]);

      const raised = await readable(
        { [FILE]: DESCRIBED },
        `engines:\n  mate: ">=${STAGE_TEXTS_VERSION}"\n${OPENSPEC}`,
      );
      expect(raised.names).toEqual(["code-delivery"]);
    });

    test("are not named in the floor problem of mate's own files", async () => {
      const problems = await problemsIn(
        await companion({
          [FILE]: DESCRIBED,
          "workflows/bugfix.yaml": BUGFIX.replace(
            "- id: apply\n",
            "- id: apply\n    when: Now.\n    optional: true\n",
          ),
        }),
      );
      expect(problems.map((problem) => problem.path)).toEqual(["framework.yaml: engines.mate"]);
      expect(problems[0]!.message).toContain("workflows/bugfix.yaml");
      expect(problems[0]!.message).not.toContain(FILE);
    });

    test("are left out in a companion without a default path", async () => {
      const verdict = await readable({ [FILE]: DELIVERY }, "capabilities:\n  - name: rtk\n");
      expect(verdict.paths).toBeNull();
      expect(verdict.leftOut).toEqual([`.mate/config/${FILE}`]);
      expect(verdict.leftOutProblems).toContainEqual({
        path: FILE,
        message: "named paths need `.mate/config/workflow.yaml` or the openspec capability",
      });
    });

    test.each([
      ["toString", "{ toString: x }"],
      ["valueOf and toString", "{ valueOf: x, toString: y }"],
      ["__proto__", "{ __proto__: { toString: x } }"],
      ["a number", "3"],
      ["a list", "[{ toString: x }]"],
    ])("are left out for an artifact that is not text: %s", async (_name, artifact) => {
      const verdict = await readable({
        [FILE]: DELIVERY.replace("artifact: openspec", `artifact: ${artifact}`),
        "workflows/bugfix.yaml": BUGFIX,
      });
      expect(verdict.names).toEqual(["bugfix"]);
      expect(verdict.leftOut).toEqual([`.mate/config/${FILE}`]);
      expect(verdict.leftOutProblems).toEqual([
        { path: `${FILE}: stages[1].artifact`, message: "`artifact` must be text" },
      ]);
    });

    test("never break the verdict with a value of an unexpected type", async () => {
      const odd = "{ toString: x, valueOf: y, __proto__: { a: b }, length: z }";
      const lines = [...DELIVERY.matchAll(/^.*$/gm)].map(([line]) => line).filter(Boolean);
      const texts = lines
        .filter((line) => line !== "mode: delivery" && /: \S/.test(line))
        .map((line) => DELIVERY.replace(line, line.replace(/: \S.*$/, `: ${odd}`)));
      texts.push(
        ...["label", "description", "branch", "artifacts", "__proto__", "toString"].map(
          (key) => `${DELIVERY}${key}: ${odd}\n`,
        ),
        ...["label", "description", "when", "outputs", "optional", "review", "__proto__"].map(
          (key) => DELIVERY.replace("- id: apply\n", `- id: apply\n    ${key}: ${odd}\n`),
        ),
        DELIVERY.replace(STAGES, `stages: ${odd}\n`),
        DELIVERY.replace("{ skill: mate-apply-change }", `{ skill: ${odd} }`),
        DELIVERY.replace("{ skill: mate-apply-change }", odd),
        `${DELIVERY}? ${odd}\n: acme\n`,
        `${DELIVERY}acme: ${"[".repeat(5000)}${"]".repeat(5000)}\n`,
      );
      for (const text of texts) {
        const verdict = await readable({ [FILE]: text, "workflows/bugfix.yaml": BUGFIX });
        expect(verdict.names).toEqual(["bugfix"]);
        expect(verdict.leftOut).toEqual([`.mate/config/${FILE}`]);
        expect(verdict.leftOutProblems.length).toBeGreaterThan(0);
      }
    });

    test("are left out when converting them throws", async () => {
      const verdict = await readable({
        [FILE]: `${DELIVERY}!!merge <<: 3\n`,
        "workflows/bugfix.yaml": BUGFIX,
      });
      expect(verdict.names).toEqual(["bugfix"]);
      expect(verdict.leftOut).toEqual([`.mate/config/${FILE}`]);
      expect(verdict.leftOutProblems).toEqual([
        { path: FILE, message: expect.stringContaining("mate cannot read this file: ") },
      ]);
    });

    test("without the mode, a file whose conversion throws is named by the verdict", async () => {
      const dir = await companion({ "workflows/bugfix.yaml": `${BUGFIX}!!merge <<: 3\n` });
      for (const verdict of [await loadWorkflows(dir), readWorkflows(dir)]) {
        expect(verdict).toMatchObject({
          ok: false,
          file: ".mate/config/workflows/bugfix.yaml",
          problems: [{ path: "workflows/bugfix.yaml" }],
        });
      }
    });

    test("do not make up for an invalid default file", async () => {
      const dir = await companion({
        "workflow.yaml": "version: 1\nstages: []\n",
        [FILE]: DELIVERY,
      });
      expect(await loadWorkflows(dir)).toMatchObject({ ok: false, file: WORKFLOW_FILE });
    });

    test("their keys stay unknown without the mode, and in the default file", async () => {
      const keys = "id: bugfix\nitemLabel: Defect\n";
      const named = await companion({ "workflows/bugfix.yaml": `${BUGFIX}${keys}` });
      expect((await problemsIn(named)).map((problem) => problem.path)).toEqual([
        "workflows/bugfix.yaml: id",
        "workflows/bugfix.yaml: itemLabel",
      ]);
      const main = await companion({ "workflow.yaml": `${DELIVERY}` });
      expect((await problemsIn(main)).map((problem) => problem.path)).toEqual([
        "id",
        "itemLabel",
        "mode",
      ]);
    });
  });

  test("named paths need a default path", async () => {
    const dir = await companion(
      { "workflows/bugfix.yaml": BUGFIX },
      "capabilities:\n  - name: rtk\n",
    );
    expect(await problemsIn(dir)).toContainEqual({
      path: "workflows/bugfix.yaml",
      message: "named paths need `.mate/config/workflow.yaml` or the openspec capability",
    });
  });

  test("an invalid named path makes the default path's readers refuse too", async () => {
    const after = "  - id: acme-cleanup\n    steps: [{ skill: acme-cleanup }]\n";
    const dir = await companion({ "workflows/bugfix.yaml": `${BUGFIX}${after}` });
    const verdict = await loadWorkflow(dir);
    expect(verdict).toMatchObject({ ok: false, file: ".mate/config/workflows/bugfix.yaml" });
    expect(readWorkflow(dir).ok).toBe(false);
    expect((await problemsIn(dir)).map((problem) => problem.path)).toEqual([
      "workflows/bugfix.yaml: stages[4]",
    ]);
  });

  test("a file that is not YAML names its file", async () => {
    const dir = await companion({ "workflows/bugfix.yaml": "stages: [\n" });
    const verdict = readWorkflows(dir);
    expect(verdict).toMatchObject({ ok: false, file: ".mate/config/workflows/bugfix.yaml" });
  });

  test("the default path's readers see only the default path", async () => {
    const dir = await companion({ "workflows/bugfix.yaml": BUGFIX });
    expect(await loadWorkflow(dir)).toEqual({ ok: true, workflow: builtinWorkflow() });
  });

  test.each([
    ["no floor", "capabilities:\n  - name: openspec\n"],
    ["a 1.0.0 floor", 'engines:\n  mate: ">=1.0.0"\ncapabilities:\n  - name: openspec\n'],
  ])("a named path loads with %s", async (_name, framework) => {
    const verdict = await loadWorkflows(
      await companion({ "workflows/bugfix.yaml": BUGFIX }, framework),
    );
    if (!verdict.ok || !verdict.paths) throw new Error(JSON.stringify(verdict));
    expect(verdict.paths.default).toEqual(builtinWorkflow());
    expect([...verdict.paths.named.keys()]).toEqual(["bugfix"]);
  });

  test("a branch section needs its engines floor and stays out of named paths", async () => {
    const branch = "branch:\n  template: feature/{workset}\n";
    const declaration = `version: 1\n${branch}stages:\n${TAIL}`;
    const below = await companion({ "workflow.yaml": declaration });
    expect(await problemsIn(below)).toEqual([
      {
        path: "framework.yaml: engines.mate",
        message: `set \`engines.mate: ">=${WORKFLOW_BRANCH_VERSION}"\`, needed by \`workflow.yaml\` (a \`branch\` section); an older mate reads these workflows as invalid`,
      },
    ]);
    expect(readWorkflow(below)).toMatchObject({ branch: { template: "feature/{workset}" } });

    const floor = `engines:\n  mate: ">=${WORKFLOW_BRANCH_VERSION}"\ncapabilities:\n  - name: openspec\n`;
    const named = await companion(
      { "workflow.yaml": declaration, "workflows/bugfix.yaml": `${BUGFIX}${branch}` },
      floor,
    );
    expect((await problemsIn(named)).map((problem) => problem.path)).toEqual([
      "workflows/bugfix.yaml: branch",
    ]);
    expect(readWorkflow(named)).toMatchObject({ branch: { template: "feature/{workset}" } });
  });

  test("a file with only a branch section keeps the built-in stages with openspec", async () => {
    const files = { "workflow.yaml": "version: 1\nbranch:\n  protected: [release/*]\n" };
    const floor = `engines:\n  mate: ">=${WORKFLOW_BRANCH_VERSION}"\ncapabilities:\n`;
    const verdict = await loadWorkflow(await companion(files, `${floor}  - name: openspec\n`));
    if (!verdict.ok || !verdict.workflow) throw new Error(JSON.stringify(verdict));
    expect(verdict.workflow.stages).toEqual(builtinWorkflow().stages);
    expect(verdict.workflow.branch).toEqual({ kinds: [], protected: ["release/*"] });

    const without = await companion(files, `${floor}  - name: rtk\n`);
    expect((await problemsIn(without)).map((problem) => problem.path)).toContain("stages");

    const below = await problemsIn(await companion(files));
    expect(below.map((problem) => problem.message)).toEqual([
      expect.stringContaining(`>=${WORKFLOW_BRANCH_VERSION}`),
    ]);
  });

  test.each(["release/*", "[3]", '[""]'])("branch.protected refuses %s", async (value) => {
    const dir = await companion(
      { "workflow.yaml": `version: 1\nbranch:\n  protected: ${value}\n` },
      `engines:\n  mate: ">=${WORKFLOW_BRANCH_VERSION}"\ncapabilities:\n  - name: openspec\n`,
    );
    expect((await problemsIn(dir)).map((problem) => problem.path)).toEqual(["branch.protected"]);
  });

  test("a companion without named paths has none", async () => {
    const plain = await companion({}, "capabilities:\n  - name: openspec\n");
    expect(await loadWorkflows(plain)).toEqual({
      ok: true,
      paths: { default: builtinWorkflow(), named: new Map() },
      leftOut: [],
      leftOutProblems: [],
    });
  });
});
