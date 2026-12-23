import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { workflowProblemLines } from "../hooks/session-banner";
import { getWrapperBinPath } from "../lib/package-paths";
import { buildCompanionGuidance as buildWithoutWorkflow } from "../runtime/companion-guidance";
import { WORKFLOW_FILE } from "../runtime/workflow/workflow";
import { buildCompanionGuidance } from "./companion-guidance";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function companion(declaration?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mate-guidance-"));
  dirs.push(dir);
  if (declaration !== undefined) {
    fs.mkdirSync(path.join(dir, ".mate", "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, WORKFLOW_FILE), declaration);
  }
  return dir;
}

const NOTES = `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    archive: notes-history/{id}/
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

const context = (companionPath: string) => ({
  companionPath,
  repository: { id: "acme", path: "/tmp/acme" },
  capabilities: [{ name: "openspec" }],
});

const builtIn = (companionPath: string): string =>
  buildWithoutWorkflow(context(companionPath), { wrapperBinPath: getWrapperBinPath() });

describe("guidance per artifact type", () => {
  test("a declared type gets a reading rule built from its paths", () => {
    const dir = companion(NOTES);
    const guidance = buildCompanionGuidance(context(dir));

    expect(guidance).toContain('<rule id="artifact-acme-notes" severity="critical">');
    expect(guidance).toContain("notes/index.md is current");
    expect(guidance).toContain("A submitted folder under notes/ is not the truth");
    expect(guidance).toContain("read one only when the user names it");
    expect(guidance).toContain("notes-history/ is history.");
    expect(guidance).toContain('<rule id="openspec-publish" severity="critical">');
    expect(guidance.replace(/\n {4}<rule id="artifact-acme-notes".*<\/rule>/, "")).toBe(
      builtIn(dir),
    );
  });

  test("without a declaration the guidance is unchanged, byte for byte", () => {
    const dir = companion();
    expect(buildCompanionGuidance(context(dir))).toBe(builtIn(dir));
  });

  test("an invalid declaration keeps the built-in rule and the banner names its problems", () => {
    const dir = companion(`${NOTES}publishing: { mode: single }\n`);

    expect(buildCompanionGuidance(context(dir))).toBe(builtIn(dir));
    expect(workflowProblemLines(dir)).toEqual([
      "workflow: .mate/config/workflow.yaml is invalid; its stages do not run until it is fixed",
      "  publishing: unknown key `publishing`",
    ]);
  });

  const TAIL = `  - id: submit
    artifact: openspec
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

  test("one rule names the declared path in order, and only how to report a step", () => {
    const dir = companion(`version: 1
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }, { skill: acme-verify }]
  - id: review
    review: schema
  - id: security-review
    steps: [{ skill: acme-security-review }]
${TAIL}`);
    const guidance = buildCompanionGuidance(context(dir));

    expect(guidance.match(/<rule id="workflow-stages"/g)).toHaveLength(1);
    expect(guidance).toContain(
      "in order: apply (mate-apply-change, then acme-verify); review (reviewed by people); security-review (acme-security-review); submit (mate-submit-change); publish (mate-publish-artifact).",
    );
    expect(guidance).toContain('run mate workflow done "<skill>", adding the change name');
    expect(guidance).not.toContain("mate workflow steps");
    expect(guidance.match(/<rule id="workflow-stages".*<\/rule>/)?.[0]).not.toContain("folder");
    expect(guidance.replace(/\n {4}<rule id="workflow-stages".*<\/rule>/, "")).toBe(builtIn(dir));
  });

  test("stages that run only Mate stage skills add no rule", () => {
    const dir = companion(`version: 1
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }]
${TAIL}`);

    expect(buildCompanionGuidance(context(dir))).toBe(builtIn(dir));
  });

  test("artifact types on the shortest path add no stage rule", () => {
    expect(buildCompanionGuidance(context(companion(NOTES)))).not.toContain("workflow-stages");
  });

  test("an invalid declaration with stages adds no stage rule", () => {
    const dir = companion("version: 1\nstages:\n  - id: apply\n    steps: [{ skill: acme-a }]\n");
    expect(buildCompanionGuidance(context(dir))).toBe(builtIn(dir));
  });

  test("a valid or absent declaration adds nothing to the banner", () => {
    expect(workflowProblemLines(companion(NOTES))).toEqual([]);
    expect(workflowProblemLines(companion())).toEqual([]);
  });
});

describe("guidance with named paths", () => {
  const BUGFIX = `version: 1
label: Bugfix
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }, { skill: acme-regression-test }]
  - id: submit
    artifact: openspec
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

  function withBugfix(bugfix = BUGFIX): string {
    const dir = companion();
    const config = path.join(dir, ".mate", "config");
    fs.mkdirSync(path.join(config, "workflows"), { recursive: true });
    fs.writeFileSync(path.join(config, "framework.yaml"), "capabilities:\n  - name: openspec\n");
    fs.writeFileSync(path.join(config, "workflows", "bugfix.yaml"), bugfix);
    return dir;
  }

  test("lists the paths and how work without a change keeps its path", () => {
    const guidance = buildCompanionGuidance(context(withBugfix()));

    expect(guidance).toContain("several Delivery Paths: default, bugfix (Bugfix).");
    expect(guidance).toContain("Work without a change takes --workflow <name>");
  });

  test("lists no file with a mode key", () => {
    const dir = withBugfix();
    fs.writeFileSync(
      path.join(dir, ".mate", "config", "workflows", "case-review.yaml"),
      "version: 1\nid: case-review\nmode: workspace\nstages: []\n",
    );

    expect(buildCompanionGuidance(context(dir))).toContain(
      "several Delivery Paths: default, bugfix (Bugfix).",
    );
    expect(workflowProblemLines(dir)).toEqual([]);
  });

  test("the declared-chain rule names a custom step's stage and path", () => {
    const guidance = buildCompanionGuidance(context(withBugfix()));

    expect(guidance.match(/<rule id="workflow-stages"/g)).toHaveLength(1);
    expect(guidance).toContain(
      "On path bugfix, declared in .mate/config/workflows/bugfix.yaml: apply (mate-apply-change, then acme-regression-test);",
    );
  });

  test("the banner names a problem in a named file", () => {
    const dir = withBugfix(`${BUGFIX}publishing: { mode: single }\n`);

    expect(workflowProblemLines(dir)).toEqual([
      "workflow: .mate/config/workflows/bugfix.yaml is invalid; its stages do not run until it is fixed",
      "  workflows/bugfix.yaml: publishing: unknown key `publishing`",
    ]);
  });
});

describe("a companion without a workflow", () => {
  function withoutOpenSpec(): string {
    const dir = companion();
    fs.mkdirSync(path.join(dir, ".mate", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".mate", "config", "framework.yaml"),
      "capabilities:\n  - name: rtk\n",
    );
    return dir;
  }

  test("adds no workflow rule to the guidance", () => {
    const dir = withoutOpenSpec();
    const own = { companionPath: dir, repository: { id: "acme", path: "/tmp/acme" } };
    expect(buildCompanionGuidance(own)).toBe(
      buildWithoutWorkflow(own, { wrapperBinPath: getWrapperBinPath() }),
    );
  });

  test("adds nothing to the banner", () => {
    expect(workflowProblemLines(withoutOpenSpec())).toEqual([]);
  });
});
