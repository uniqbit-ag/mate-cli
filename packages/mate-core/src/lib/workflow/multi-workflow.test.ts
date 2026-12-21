import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { git, initRepo } from "../../../test/git-checkouts";
import { loadSubmitWorkflow, workflowArtifactType } from "../delivery/staging/registry";
import { submittedLayouts } from "../orchestrator/companion-git-sync";
import {
  builtinWorkflow,
  builtinWorkspaceWorkflowTemplate,
  loadWorkflow,
  loadWorkflows,
  parseWorkflow,
  readWorkflow,
  readWorkflows,
  type Workflow,
  workflowArtifactName,
  workflowId,
  workflowItemLabel,
  workflowLabel,
  workflowMode,
} from "./declaration";
import { createWorkItem, openWork } from "./work";

const createdDirs: string[] = [];

async function makeCompanion(options: { openspec?: boolean } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-multi-wf-"));
  createdDirs.push(dir);
  const configDir = path.join(dir, ".mate", "config");
  await fs.mkdir(configDir, { recursive: true });
  const capabilities = options.openspec === false ? "[]" : "\n  - name: openspec";
  await fs.writeFile(
    path.join(configDir, "framework.yaml"),
    `allowedAgents:\n  - claude\ncapabilities: ${capabilities}\n`,
    "utf8",
  );
  return dir;
}

afterEach(async () => {
  await Promise.all(
    createdDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("workspace mode workflows", () => {
  test("parses a workspace workflow without submit or publish and without openspec", () => {
    const yaml = `
version: 1
id: nda-review
label: NDA & Contract Review
description: Legal review flow
itemLabel: Case
mode: workspace
artifact: case-dossier
stages:
  - id: intake
    label: Risk Scan
    steps:
      - skill: nda-risk-review
  - id: partner-review
    label: Partner Sign-off
    review:
      - intake
      - analysis
  - id: finalize
    label: Finalize Memo
    steps:
      - skill: nda-memo
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/nda-review.yaml", {
      openspec: false,
      allowShellHooks: false,
      defaultId: "nda-review",
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok || !verdict.workflow) return;
    expect(workflowMode(verdict.workflow)).toBe("workspace");
    expect(workflowId(verdict.workflow)).toBe("nda-review");
    expect(workflowLabel(verdict.workflow)).toBe("NDA & Contract Review");
    expect(workflowItemLabel(verdict.workflow)).toBe("Case");
    expect(workflowArtifactName(verdict.workflow)).toBe("case-dossier");
    expect(verdict.workflow.stages.map((stage) => stage.id)).toEqual([
      "intake",
      "partner-review",
      "finalize",
    ]);
  });

  test("defaults workspace artifact to document when omitted", () => {
    const yaml = `
version: 1
mode: workspace
stages:
  - id: draft
    steps: [{ skill: write-memo }]
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/memo.yaml", {
      openspec: false,
      allowShellHooks: false,
      defaultId: "memo",
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok || !verdict.workflow) return;
    expect(workflowArtifactName(verdict.workflow)).toBe("document");
    expect(workflowItemLabel(verdict.workflow)).toBe("Document");
  });

  test("allows custom hookless artifact types in workspace mode", () => {
    const yaml = `
version: 1
mode: workspace
artifact: audit-packet
itemLabel: Audit
artifacts:
  audit-packet:
    change: audits/active/{name}/
    archive: audits/archive/{id}/
    reviews:
      findings: findings.md
stages:
  - id: inspect
    steps: [{ skill: payroll-check }]
  - id: sign-off
    review: [findings]
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/payroll-audit.yaml", {
      openspec: false,
      allowShellHooks: false,
      defaultId: "payroll-audit",
    });
    expect(verdict.ok).toBe(true);
    if (!verdict.ok || !verdict.workflow) return;
    expect(workflowArtifactName(verdict.workflow)).toBe("audit-packet");
    expect(workflowItemLabel(verdict.workflow)).toBe("Audit");
  });

  test("rejects submit stage in workspace mode", () => {
    const yaml = `
version: 1
mode: workspace
stages:
  - id: submit
    steps: [{ skill: mate-submit-change }]
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/bad.yaml", { openspec: false });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.problems.some((p) => p.path === "stages[0].id")).toBe(true);
  });

  test("rejects shell run hooks when allowShellHooks is false", () => {
    const yaml = `
version: 1
mode: workspace
artifact: custom-doc
artifacts:
  custom-doc:
    change: custom/{name}/
    published: ["out/**"]
    publish:
      apply:
        run: echo hello
stages:
  - id: draft
    steps: [{ skill: draft-it }]
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/custom.yaml", {
      openspec: false,
      allowShellHooks: false,
    });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.problems.some((p) => p.message.includes("shell `run` hooks are disabled"))).toBe(
      true,
    );
  });

  test("rejects redeclaring a built-in workspace artifact type", () => {
    const yaml = `
version: 1
mode: workspace
artifacts:
  case-dossier:
    change: my-cases/{name}/
stages:
  - id: intake
    steps: [{ skill: intake-step }]
`;
    const verdict = parseWorkflow(yaml, ".mate/config/workflows/bad.yaml", { openspec: false });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.problems.some((p) => p.path === "artifacts.case-dossier")).toBe(true);
  });

  test("all three shipped workspace workflow templates parse cleanly without openspec or shell hooks", () => {
    for (const id of ["case-review", "decision-record", "document-draft"] as const) {
      const yaml = builtinWorkspaceWorkflowTemplate(id);
      const verdict = parseWorkflow(yaml, `.mate/config/workflows/${id}.yaml`, {
        openspec: false,
        allowShellHooks: false,
        defaultId: id,
      });
      expect(verdict.ok).toBe(true);
      if (verdict.ok && verdict.workflow) {
        expect(workflowMode(verdict.workflow)).toBe("workspace");
        expect(workflowId(verdict.workflow)).toBe(id);
      }
    }
  });
});

describe("multi-workflow catalog loading", () => {
  test("loads multiple named workflows without OpenSpec when openspec capability is disabled", async () => {
    const dir = await makeCompanion({ openspec: false });
    const wfDir = path.join(dir, ".mate", "config", "workflows");
    await fs.mkdir(wfDir, { recursive: true });
    await fs.writeFile(
      path.join(wfDir, "case-review.yaml"),
      builtinWorkspaceWorkflowTemplate("case-review"),
      "utf8",
    );
    await fs.writeFile(
      path.join(wfDir, "decision-record.yaml"),
      builtinWorkspaceWorkflowTemplate("decision-record"),
      "utf8",
    );

    const syncCatalog = readWorkflows(dir, { allowShellHooks: false });
    expect(syncCatalog.invalid).toEqual([]);
    expect(syncCatalog.workflows.map(workflowId)).toEqual(["case-review", "decision-record"]);

    const asyncCatalog = await loadWorkflows(dir, { allowShellHooks: false });
    expect(asyncCatalog.invalid).toEqual([]);
    expect(asyncCatalog.workflows.map(workflowId)).toEqual(["case-review", "decision-record"]);
    // Missing companion skills are surfaced as warnings, not errors
    expect(asyncCatalog.workflows[0]!.warnings.length).toBeGreaterThan(0);
  });

  test("includes built-in OpenSpec alongside custom workspace workflows when openspec capability is enabled", async () => {
    const dir = await makeCompanion({ openspec: true });
    const wfDir = path.join(dir, ".mate", "config", "workflows");
    await fs.mkdir(wfDir, { recursive: true });
    await fs.writeFile(
      path.join(wfDir, "decision-record.yaml"),
      builtinWorkspaceWorkflowTemplate("decision-record"),
      "utf8",
    );

    const catalog = await loadWorkflows(dir, { allowShellHooks: false });
    expect(catalog.invalid).toEqual([]);
    expect(catalog.workflows.map(workflowId)).toEqual(["openspec", "decision-record"]);
    expect(catalog.workflows.map(workflowMode)).toEqual(["delivery", "workspace"]);
  });

  test("isolates broken workflow files without dropping valid ones", async () => {
    const dir = await makeCompanion({ openspec: false });
    const wfDir = path.join(dir, ".mate", "config", "workflows");
    await fs.mkdir(wfDir, { recursive: true });
    await fs.writeFile(
      path.join(wfDir, "document-draft.yaml"),
      builtinWorkspaceWorkflowTemplate("document-draft"),
      "utf8",
    );
    await fs.writeFile(path.join(wfDir, "broken.yaml"), "version: 1\nmode: nope\n", "utf8");
    await fs.writeFile(path.join(wfDir, "BadName.yaml"), "version: 1\nmode: workspace\n", "utf8");

    const catalog = await loadWorkflows(dir, { allowShellHooks: false });
    expect(catalog.workflows.map(workflowId)).toEqual(["document-draft"]);
    expect(catalog.invalid.map((entry) => entry.file).sort()).toEqual([
      ".mate/config/workflows/BadName.yaml",
      ".mate/config/workflows/broken.yaml",
    ]);
  });
});

describe("workspace work items end-to-end", () => {
  test("creates, tracks, reviews, and archives a case-dossier work item with zero shell hooks", async () => {
    const dir = await makeCompanion({ openspec: false });
    const verdict = parseWorkflow(
      builtinWorkspaceWorkflowTemplate("case-review"),
      ".mate/config/workflows/case-review.yaml",
      { openspec: false, allowShellHooks: false, defaultId: "case-review" },
    );
    expect(verdict.ok).toBe(true);
    if (!verdict.ok || !verdict.workflow) return;
    const workflow = verdict.workflow;

    const created = await createWorkItem(dir, workflow, "cloudledger-nda", {
      "intake.md": "# Intake\nClient: CloudLedger GmbH\n",
      "analysis.md": "# Risk Analysis\nPerpetual license clause found.\n",
    });
    expect(created.relativeDir).toBe("cases/active/cloudledger-nda");
    expect(created.files).toEqual([
      "cases/active/cloudledger-nda/intake.md",
      "cases/active/cloudledger-nda/analysis.md",
    ]);

    const work = openWork(dir, workflow);
    expect(await work.names()).toEqual(["cloudledger-nda"]);

    const item = await work.find("cloudledger-nda");
    expect("problem" in item).toBe(false);
    if ("problem" in item) return;

    await item.recordStep("intake", "case-intake");
    const input = await item.input();
    expect(input.progress.steps.intake).toEqual(["case-intake"]);
    expect(input.subject.artifacts).toEqual([
      { id: "intake", path: "cases/active/cloudledger-nda/intake.md" },
      { id: "analysis", path: "cases/active/cloudledger-nda/analysis.md" },
    ]);

    const artifactType = workflowArtifactType(workflow);
    const archived = await artifactType.apply(dir, "cloudledger-nda");
    expect(archived.ok).toBe(true);
    expect(await work.names()).toEqual([]);
  });
});

function caseReview(): Workflow {
  const verdict = parseWorkflow(
    builtinWorkspaceWorkflowTemplate("case-review"),
    ".mate/config/workflows/case-review.yaml",
    { openspec: false, allowShellHooks: false, defaultId: "case-review" },
  );
  if (!verdict.ok || !verdict.workflow) throw new Error("case-review template is invalid");
  return verdict.workflow;
}

/** A v1 delivery declaration whose own type is named like a built-in workspace pack. */
const DELIVERY_DOCUMENT = `version: 1
artifacts:
  document:
    change: notes/{name}/
    published: [notes/index.md]
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: submit
    artifact: document
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

async function writeWorkflowFile(dir: string, relative: string, body: string): Promise<void> {
  const file = path.join(dir, ...relative.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body, "utf8");
}

describe("built-in workspace artifact type", () => {
  test("refuses names that leave the change folder", async () => {
    const dir = await makeCompanion({ openspec: false });
    await fs.mkdir(path.join(dir, ".git"));
    await fs.mkdir(path.join(dir, "cases", "active"), { recursive: true });
    const type = workflowArtifactType(caseReview());
    for (const name of ["../../.git", "a/b", "a\0b", ".hidden"]) {
      expect(await type.check(dir, name)).toContain("no change folder name");
      const applied = await type.apply(dir, name);
      expect(applied.ok).toBe(false);
    }
    expect((await fs.stat(path.join(dir, ".git"))).isDirectory()).toBe(true);
  });

  test("refuses to move a change folder that is a symbolic link", async () => {
    const dir = await makeCompanion({ openspec: false });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mate-multi-wf-outside-"));
    createdDirs.push(outside);
    await fs.mkdir(path.join(dir, "cases", "active"), { recursive: true });
    await fs.symlink(outside, path.join(dir, "cases", "active", "acme"));
    const applied = await workflowArtifactType(caseReview()).apply(dir, "acme");
    expect(applied.ok).toBe(false);
    expect((await fs.lstat(path.join(dir, "cases", "active", "acme"))).isSymbolicLink()).toBe(true);
  });

  test("names the archived record after today's local date", async () => {
    const dir = await makeCompanion({ openspec: false });
    await fs.mkdir(path.join(dir, "cases", "active", "acme"), { recursive: true });
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const applied = await workflowArtifactType(caseReview()).apply(dir, "acme");
    expect(applied).toEqual({ ok: true, record: `${local}-acme` });
    expect((await fs.stat(path.join(dir, "cases", "archive", `${local}-acme`))).isDirectory()).toBe(
      true,
    );
  });
});

describe("declared workspace type without hooks", () => {
  const auditType = (archive: string) => {
    const verdict = parseWorkflow(
      `version: 1
mode: workspace
artifact: audit-packet
artifacts:
  audit-packet:
    change: audits/active/{name}/
${archive}stages:
  - id: inspect
    steps: [{ skill: payroll-check }]
`,
      ".mate/config/workflows/payroll-audit.yaml",
      { openspec: false, allowShellHooks: false, defaultId: "payroll-audit" },
    );
    if (!verdict.ok || !verdict.workflow) throw new Error("payroll-audit is invalid");
    return workflowArtifactType(verdict.workflow);
  };

  async function auditCompanion(): Promise<{ dir: string; findings: string }> {
    const dir = await makeCompanion({ openspec: false });
    initRepo(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
    const findings = path.join(dir, "audits", "active", "acme", "findings.md");
    await fs.mkdir(path.dirname(findings), { recursive: true });
    await fs.writeFile(findings, "# Findings\n", "utf8");
    return { dir, findings };
  }

  test("keeps the work item when the type declares neither archive nor apply", async () => {
    const { dir, findings } = await auditCompanion();
    const applied = await auditType("").apply(dir, "acme");
    expect(applied.ok).toBe(false);
    expect(await pathExists(findings)).toBe(true);
  });

  test("archives although the companion holds other uncommitted work", async () => {
    const { dir, findings } = await auditCompanion();
    await fs.writeFile(path.join(dir, "notes.md"), "draft\n", "utf8");
    const applied = await auditType("    archive: audits/archive/{id}/\n").apply(dir, "acme");
    expect(applied.ok).toBe(true);
    expect(await pathExists(findings)).toBe(false);
  });
});

test("a workspace workflow.yaml submits its own type, never the OpenSpec one", async () => {
  const dir = await makeCompanion({ openspec: true });
  await writeWorkflowFile(
    dir,
    ".mate/config/workflow.yaml",
    builtinWorkspaceWorkflowTemplate("case-review"),
  );
  expect((await loadSubmitWorkflow(dir)).artifactType?.name).toBe("case-dossier");
  expect((await submittedLayouts(dir)).map((layout) => layout.source)).toEqual([
    "openspec/changes",
    "cases/active",
  ]);
});

describe("delivery declarations stay compatible", () => {
  test("a v1 delivery workflow may declare its own `document` type", () => {
    const verdict = parseWorkflow(DELIVERY_DOCUMENT, undefined, { openspec: false });
    expect(verdict.ok).toBe(true);
    if (verdict.ok && verdict.workflow) {
      expect(verdict.workflow.artifacts.map((type) => type.name)).toEqual(["document"]);
      expect(verdict.workflow.submitArtifact).toBe("document");
      expect(workflowItemLabel(verdict.workflow)).toBe("Change");
    }
  });
});

describe("createWorkItem hardening", () => {
  test("refuses a symlinked change source that leads outside the companion", async () => {
    const dir = await makeCompanion({ openspec: false });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mate-multi-wf-outside-"));
    createdDirs.push(outside);
    await fs.mkdir(path.join(dir, "cases"));
    await fs.symlink(outside, path.join(dir, "cases", "active"));
    await expect(createWorkItem(dir, caseReview(), "acme", { "intake.md": "x" })).rejects.toThrow(
      "outside the companion",
    );
    expect(await fs.readdir(outside)).toEqual([]);
  });

  test("refuses an existing work item", async () => {
    const dir = await makeCompanion({ openspec: false });
    await createWorkItem(dir, caseReview(), "acme");
    await expect(createWorkItem(dir, caseReview(), "acme")).rejects.toThrow(
      "Work item `acme` already exists at cases/active/acme.",
    );
  });

  test("refuses NUL bytes in the name and initial file paths", async () => {
    const dir = await makeCompanion({ openspec: false });
    await expect(createWorkItem(dir, caseReview(), "acme\0")).rejects.toThrow("Invalid work item");
    await expect(createWorkItem(dir, caseReview(), "acme", { "a\0.md": "x" })).rejects.toThrow(
      "Invalid initial file path",
    );
    expect(await pathExists(path.join(dir, "cases", "active", "acme"))).toBe(false);
  });

  test("refuses OpenSpec workflows, whose changes OpenSpec scaffolds", async () => {
    const dir = await makeCompanion({ openspec: true });
    await expect(createWorkItem(dir, builtinWorkflow(), "acme")).rejects.toThrow(
      "scaffolded by OpenSpec",
    );
  });
});

async function pathExists(file: string): Promise<boolean> {
  return (await fs.lstat(file).catch(() => null)) !== null;
}

describe("host shell-hook policy", () => {
  test("loadWorkflow, readWorkflow and loadSubmitWorkflow honour allowShellHooks: false", async () => {
    const dir = await makeCompanion({ openspec: false });
    await writeWorkflowFile(dir, ".mate/config/workflow.yaml", DELIVERY_DOCUMENT);

    expect((await loadWorkflow(dir)).ok).toBe(true);
    expect(readWorkflow(dir).ok).toBe(true);

    for (const verdict of [
      await loadWorkflow(dir, { allowShellHooks: false }),
      readWorkflow(dir, { allowShellHooks: false }),
    ]) {
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.problems.map((problem) => problem.message)).toContain(
          "shell `run` hooks are disabled by the host policy",
        );
      }
    }
    await expect(loadSubmitWorkflow(dir, { allowShellHooks: false })).rejects.toThrow(
      "disabled by the host policy",
    );
  });
});

describe("workflow catalog edge cases", () => {
  test("reports symlinked workflow files instead of following them", async () => {
    const dir = await makeCompanion({ openspec: false });
    await writeWorkflowFile(
      dir,
      ".mate/config/workflows/case-review.yaml",
      builtinWorkspaceWorkflowTemplate("case-review"),
    );
    await writeWorkflowFile(
      dir,
      "elsewhere.yaml",
      builtinWorkspaceWorkflowTemplate("document-draft"),
    );
    await fs.symlink(
      path.join(dir, "elsewhere.yaml"),
      path.join(dir, ".mate", "config", "workflows", "linked.yaml"),
    );

    for (const catalog of [readWorkflows(dir), await loadWorkflows(dir)]) {
      expect(catalog.workflows.map(workflowId)).toEqual(["case-review"]);
      expect(catalog.invalid.map((entry) => entry.file)).toEqual([
        ".mate/config/workflows/linked.yaml",
      ]);
    }
  });

  test("refuses a symlinked workflows folder", async () => {
    const dir = await makeCompanion({ openspec: false });
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "mate-multi-wf-outside-"));
    createdDirs.push(outside);
    await writeWorkflowFile(
      outside,
      "case-review.yaml",
      builtinWorkspaceWorkflowTemplate("case-review"),
    );
    await fs.symlink(outside, path.join(dir, ".mate", "config", "workflows"));

    for (const catalog of [readWorkflows(dir), await loadWorkflows(dir)]) {
      expect(catalog.workflows).toEqual([]);
      expect(catalog.invalid.map((entry) => entry.file)).toEqual([".mate/config/workflows"]);
    }
  });

  test("a workspace workflows/openspec.yaml collides with the built-in OpenSpec workflow", async () => {
    const dir = await makeCompanion({ openspec: true });
    await writeWorkflowFile(
      dir,
      ".mate/config/workflows/openspec.yaml",
      "version: 1\nmode: workspace\nstages:\n  - id: draft\n    steps: [{ skill: write-memo }]\n",
    );

    for (const catalog of [readWorkflows(dir), await loadWorkflows(dir)]) {
      expect(catalog.workflows.map(workflowId)).toEqual(["openspec"]);
      expect(catalog.workflows.map(workflowMode)).toEqual(["delivery"]);
      expect(catalog.invalid).toEqual([
        {
          file: ".mate/config/workflows/openspec.yaml",
          problems: [{ path: "id", message: "duplicate workflow id `openspec` (built in)" }],
        },
      ]);
    }
  });

  test("an unreadable workflow.yaml is reported while named workflows still load", async () => {
    const dir = await makeCompanion({ openspec: false });
    // A directory where the file belongs: reading it fails with EISDIR.
    await fs.mkdir(path.join(dir, ".mate", "config", "workflow.yaml"));
    await writeWorkflowFile(
      dir,
      ".mate/config/workflows/case-review.yaml",
      builtinWorkspaceWorkflowTemplate("case-review"),
    );

    for (const catalog of [readWorkflows(dir), await loadWorkflows(dir)]) {
      expect(catalog.workflows.map(workflowId)).toEqual(["case-review"]);
      expect(catalog.invalid.map((entry) => entry.file)).toEqual([".mate/config/workflow.yaml"]);
    }
  });
});
