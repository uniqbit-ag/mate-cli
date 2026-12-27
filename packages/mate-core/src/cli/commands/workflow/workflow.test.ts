import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { git, initRepo } from "../../../../test/git-checkouts";
import { RESEARCH_FRAMEWORK, RESEARCH_PATH, RESEARCH_TYPES } from "../../../../test/research-type";
import { writeWorkflowBranch } from "../../../../test/workflow-branch";
import { readDeliveryRecord } from "../../../lib/delivery/record";
import {
  STAGE_TEXTS_VERSION,
  WORKFLOW_BRANCH_VERSION,
  WORKFLOW_FILE,
} from "../../../lib/workflow/declaration";
import { companionIdentity, isCommandTrusted } from "../../../lib/workflow/hook-trust";
import { noteStepStart, readStepNote } from "../../../runtime/turn-state.mjs";
import { launchAmbiguityDeps } from "../shared/companion-selection";
import {
  runWorkflowCommand,
  type BranchWorkResult,
  type ChangeNext,
  type CommandsTrust,
  type NoWorkflow,
  type PathList,
  type StageSteps,
  type StepDone,
  type WorkflowFailure,
} from "./workflow";

let companion: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "mate-workflow-command-"));
  out = [];
  err = [];
  spyOn(launchAmbiguityDeps, "resolveLinkedCompanions").mockResolvedValue([]);
});

afterEach(async () => {
  mock.restore();
  await fs.rm(companion, { recursive: true, force: true });
});

const deps = (env: Record<string, string> = {}) => ({
  resolveCompanion: async () => companion,
  stdout: (line: string) => out.push(line),
  stderr: (line: string) => err.push(line),
  env,
});

async function declare(source: string): Promise<void> {
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.writeFile(path.join(companion, WORKFLOW_FILE), source);
}

async function steps(stage: string): Promise<StageSteps | WorkflowFailure> {
  await runWorkflowCommand("steps", [stage, "--json"], deps());
  expect(out).toHaveLength(1);
  return JSON.parse(out[0]!) as StageSteps | WorkflowFailure;
}

const TAIL = `  - id: submit
    artifact: openspec
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

const NOTES = `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: draft
    steps: [{ skill: acme-draft }]
  - id: plan-review
    review: schema
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

describe("a companion without a workflow", () => {
  beforeEach(async () => {
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "capabilities:\n  - name: rtk\n",
    );
  });

  test("done prints nothing and exits 0", async () => {
    process.exitCode = 0;
    await runWorkflowCommand("done", ["mate-grill-me"], deps());
    expect(out).toEqual([]);
    expect(err).toEqual([]);
    expect(process.exitCode).toBe(0);
  });

  test("steps --json prints that there is no workflow", async () => {
    process.exitCode = 0;
    await runWorkflowCommand("steps", ["submit", "--json"], deps());
    expect(out.map((line) => JSON.parse(line))).toEqual([{ ok: true, workflow: null }]);
    expect(process.exitCode).toBe(0);
  });

  test("branch --json prints that there is no workflow", async () => {
    process.exitCode = 0;
    await runWorkflowCommand("branch", ["workset/acme-fix", "--json"], deps());
    expect(out.map((line) => JSON.parse(line))).toEqual([{ ok: true, workflow: null }]);
    expect(process.exitCode).toBe(0);
  });

  test("next and trust print nothing", async () => {
    process.exitCode = 0;
    await runWorkflowCommand("next", ["acme-fix"], deps());
    await runWorkflowCommand("trust", [], deps());
    expect(out).toEqual([]);
    expect(err).toEqual([]);
    expect(process.exitCode).toBe(0);
  });
});

describe("mate workflow steps", () => {
  test("refuses a second stage, as JSON", async () => {
    await runWorkflowCommand("steps", ["apply", "submit", "--json"], deps());
    expect(JSON.parse(out[0]!)).toMatchObject({
      ok: false,
      problems: [{ message: expect.stringContaining("workflow steps takes one stage.") }],
    });
    expect(process.exitCode).toBe(1);
  });

  test("the default without a file", async () => {
    expect(await steps("explore")).toEqual({
      ok: true,
      workflow: "default",
      stage: "explore",
      source: "default",
      file: null,
      steps: [{ skill: "mate-explore-change", own: true }],
      entry: "mate-explore-change",
      description: "Investigates the code and possible approaches.",
      next: { id: "propose", kind: "skill", entry: "mate-propose-change", optional: [] },
      warnings: [],
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a declared chain in order, the Mate stage skill marked as its own", async () => {
    await declare(`version: 1
stages:
  - id: propose
    steps: [{ skill: mate-propose-change }, { skill: acme-plan-check }]
  - id: review
    review: [specs, tasks]
${TAIL}`);

    expect(await steps("propose")).toMatchObject({
      source: "declared",
      file: WORKFLOW_FILE,
      steps: [{ skill: "mate-propose-change", own: true }, { skill: "acme-plan-check" }],
      entry: "mate-propose-change",
      next: { id: "review", kind: "review", review: ["specs", "tasks"] },
      warnings: [expect.stringContaining("acme-plan-check")],
    });
    expect(err).toEqual([expect.stringContaining("warning: acme-plan-check")]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a stage is started with its first step's skill", async () => {
    await declare(
      `version: 1\nstages:\n  - id: apply\n    steps: [{ skill: acme-prepare }, { skill: mate-apply-change }]\n${TAIL}`,
    );

    const result = (await steps("apply")) as StageSteps;

    expect(result.entry).toBe("acme-prepare");
    expect(result.steps).toEqual([
      { skill: "acme-prepare" },
      { skill: "mate-apply-change", own: true },
    ]);
  });

  test("submit reports the artifact type it handles", async () => {
    expect(await steps("submit")).toMatchObject({
      artifact: "openspec",
      steps: [{ skill: "mate-submit-change", own: true }, { skill: "mate-write-pr" }],
      next: { id: "publish" },
    });
    out = [];
    await declare(NOTES);
    expect(await steps("submit")).toMatchObject({ artifact: "acme-notes" });
  });

  test("numbered text without --json, and nothing is written", async () => {
    await runWorkflowCommand("steps", ["apply"], deps());

    expect(out).toEqual([
      "apply (default)",
      "  1. mate-apply-change (the stage's own work)",
      "  entry: mate-apply-change",
      "  next: submit (mate-submit-change)",
    ]);
    expect(await fs.readdir(companion)).toEqual([]);
  });

  test("an invalid declaration exits 1 with its problems, never the default steps", async () => {
    await declare("version: 1\nstages: [");

    const result = await steps("apply");

    expect(result).toMatchObject({ ok: false, file: WORKFLOW_FILE });
    expect((result as WorkflowFailure).problems.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("steps");
    expect(err[0]).toContain(`${WORKFLOW_FILE} is invalid`);
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ["review", "review is a review stage"],
    ["acme-missing", "unknown stage acme-missing"],
    ["write-pr", "unknown stage write-pr"],
  ])("%s as argument exits 1 naming the skill stages", async (stage, reason) => {
    const result = (await steps(stage)) as WorkflowFailure;

    expect(result.ok).toBe(false);
    expect(result.problems[0]!.message).toContain(reason);
    expect(result.problems[0]!.message).toContain("explore, propose, apply");
    expect(process.exitCode).toBe(1);
  });
});

const CHAINED = `version: 1
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }, { skill: acme-lint }, { skill: acme-verify }]
  - id: submit
    artifact: openspec
    steps: [{ skill: acme-pr-check }, { skill: mate-submit-change }, { skill: acme-announce }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

async function change(name: string, taskMarks = "", delivery?: string): Promise<string> {
  const dir = path.join(companion, "openspec", "changes", name);
  await fs.mkdir(path.join(dir, "specs"), { recursive: true });
  if (taskMarks) {
    const lines = [...taskMarks].map((mark, index) => `- [${mark}] 1.${index + 1} Task`);
    await fs.writeFile(path.join(dir, "tasks.md"), `${lines.join("\n")}\n`);
  }
  if (delivery !== undefined) await fs.writeFile(path.join(dir, "delivery.yaml"), delivery);
  return dir;
}

describe("mate workflow done", () => {
  const record = (dir: string): Promise<string> =>
    fs.readFile(path.join(companion, dir, "delivery.yaml"), "utf8");

  async function done(...args: string[]): Promise<StepDone | WorkflowFailure> {
    out = [];
    await runWorkflowCommand("done", [...args, "--json"], deps());
    expect(out).toHaveLength(1);
    return JSON.parse(out[0]!) as StepDone | WorkflowFailure;
  }

  const failure = async (...args: string[]): Promise<string> => {
    const result = (await done(...args)) as WorkflowFailure;
    expect(result.ok).toBe(false);
    expect(process.exitCode).toBe(1);
    return result.problems[0]!.message;
  };

  test("records the step in the built-in type's change, changing nothing else", async () => {
    const head = "version: 1\nchange: acme-fix\n";
    const deliveries = "deliveries:\n  - repository: acme/app\n    branch: workset/acme-fix\n";
    await change("acme-fix", "xx", `${head}${deliveries}`);

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], deps());

    expect(await record("openspec/changes/acme-fix")).toBe(
      `${head}stages:\n  apply:\n    - mate-apply-change\n${deliveries}`,
    );
    expect(out).toEqual([
      "next: /mate-submit-change acme-fix",
      "optional: /mate-show-me acme-fix, /mate-simplify-code acme-fix.",
    ]);
    expect(err).toEqual([]);
  });

  test("the first of several steps hands off to the next, which the developer starts", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");

    expect(await done("mate-apply-change", "acme-fix")).toEqual({
      ok: true,
      workflow: "default",
      stage: "apply",
      change: "acme-fix",
      step: "mate-apply-change",
      recorded: true,
      remaining: ["acme-lint", "acme-verify"],
      counted: {},
      complete: false,
      handoff: "## Next steps\n/acme-lint acme-fix",
      actions: [{ kind: "skill", skill: "acme-lint", change: "acme-fix" }],
      optional: [],
    });
  });

  test("the last step completes the stage and hands off from the change's position", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");
    await done("mate-apply-change", "acme-fix");
    await done("acme-lint", "acme-fix");

    expect(await done("acme-verify", "acme-fix")).toMatchObject({
      recorded: true,
      remaining: [],
      counted: {},
      complete: true,
      handoff: "## Next steps\n/acme-pr-check acme-fix",
    });
    expect(await record("openspec/changes/acme-fix")).toContain(
      "apply:\n    - mate-apply-change\n    - acme-lint\n    - acme-verify\n",
    );
  });

  test("a step recorded twice changes nothing", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");
    await done("mate-apply-change", "acme-fix");
    const written = await record("openspec/changes/acme-fix");

    expect(await done("mate-apply-change", "acme-fix")).toMatchObject({
      recorded: true,
      handoff: "## Next steps\n/acme-lint acme-fix",
    });
    expect(await record("openspec/changes/acme-fix")).toBe(written);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a step after an unreported one is recorded, and the unreported one counts", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");
    await done("mate-apply-change", "acme-fix");

    expect(await done("acme-verify", "acme-fix")).toMatchObject({
      recorded: true,
      remaining: [],
      counted: { apply: ["acme-lint"] },
      complete: true,
      handoff: [
        "Counted, not reported: /acme-lint acme-fix. Not an action below; run it if it did not run.",
        "",
        "## Next steps",
        "/acme-pr-check acme-fix",
      ].join("\n"),
    });
    expect(await record("openspec/changes/acme-fix")).toContain(
      "apply:\n    - mate-apply-change\n    - acme-verify\n",
    );
    expect(process.exitCode ?? 0).toBe(0);
    out = [];
    await runWorkflowCommand("done", ["acme-verify", "acme-fix"], deps());
    expect(out).toEqual([
      "next: /acme-pr-check acme-fix",
      "Counted, not reported: /acme-lint acme-fix. Not an action below; run it if it did not run.",
    ]);
  });

  test("a Mate stage skill that did not report itself is covered by the plan", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");

    expect(await done("acme-lint", "acme-fix")).toMatchObject({
      counted: {},
      remaining: ["acme-verify"],
      handoff: "## Next steps\n/acme-verify acme-fix",
    });
  });

  test("a skill that is no step and a call without a skill are refused, naming the fix", async () => {
    await declare(CHAINED);
    const dir = await change("acme-fix", "xx");

    expect(await failure("acme-unknown", "acme-fix")).toBe(
      "acme-unknown is no step of the Delivery Path; the steps are apply (mate-apply-change, acme-lint, acme-verify); submit (acme-pr-check, mate-submit-change, acme-announce); publish (mate-publish-artifact).",
    );
    expect(await failure()).toStartWith(
      "workflow done: a step's skill is required. Usage: mate workflow done <skill> [<change>]",
    );
    expect(await failure("apply", "acme-fix", "mate-apply-change")).toContain(
      "it takes a skill and one change name",
    );
    expect(await fs.readdir(dir)).not.toContain("delivery.yaml");
  });

  test("a change without a folder is refused where it should exist, naming the changes", async () => {
    await change("acme-fix", "xx");
    await change("acme-queue", "xx");

    expect(await failure("mate-apply-change", "acme-fx")).toBe(
      "acme-fx has no change folder at openspec/changes/acme-fx/; the changes are acme-fix, acme-queue.",
    );
    process.exitCode = 0;
    expect(await done("mate-explore-change", "acme-fx")).toMatchObject({ recorded: false });
    expect(process.exitCode).not.toBe(1);
  });

  test("explore hands off without a folder when a required clarify-intent precedes it", async () => {
    await declare(`version: 1
stages:
  - id: clarify-intent
    steps: [{ skill: mate-clarify-intent }]
  - id: explore
    steps: [{ skill: mate-explore-change }]
  - id: propose
    steps: [{ skill: mate-propose-change }]
${TAIL}`);

    expect(await done("mate-explore-change", "acme-fx")).toMatchObject({
      recorded: false,
      handoff: "## Next steps\n/mate-propose-change acme-fx",
    });
    expect(process.exitCode).not.toBe(1);
  });

  test("apply with open tasks hands back to apply", async () => {
    await change("acme-queue", "xx  ");

    expect(await done("mate-apply-change", "acme-queue")).toMatchObject({
      complete: true,
      handoff: "## Next steps\n2 tasks open:\n/mate-apply-change acme-queue",
    });
  });

  test("propose hands off to the reviews of the artifacts the change has", async () => {
    const dir = await change("acme-queue", "  ");
    await fs.writeFile(path.join(dir, "proposal.md"), "# Proposal\n");

    expect(((await done("mate-propose-change", "acme-queue")) as StepDone).handoff).toBe(
      [
        "## Next steps",
        "1. Review proposal: openspec/changes/acme-queue/proposal.md",
        "2. Review specs: openspec/changes/acme-queue/specs/",
        "3. Review tasks: openspec/changes/acme-queue/tasks.md",
        "4. Start a fresh session",
        "5. After your review: /mate-apply-change acme-queue",
      ].join("\n"),
    );
  });

  test("submit records only the steps before mate-submit-change", async () => {
    await declare(CHAINED);
    const submitted =
      "version: 1\nchange: acme-fix\nstate: submitted\ndeliveries:\n  - repository: acme/app\n    branch: workset/acme-fix\n";
    await change("acme-fix", "xx");

    expect(await done("acme-pr-check", "acme-fix")).toMatchObject({
      recorded: true,
      counted: { apply: ["acme-lint", "acme-verify"] },
      handoff: [
        "Counted, not reported: /acme-lint acme-fix, /acme-verify acme-fix. Not actions below; run each if it did not run.",
        "",
        "## Next steps",
        "not submitted:",
        "/mate-submit-change acme-fix",
      ].join("\n"),
    });
    await fs.writeFile(
      path.join(companion, "openspec", "changes", "acme-fix", "delivery.yaml"),
      submitted,
    );
    expect(await done("mate-submit-change", "acme-fix")).toMatchObject({
      recorded: false,
      remaining: ["acme-announce"],
      handoff: "## Next steps\n/acme-announce acme-fix",
    });
    expect(await done("acme-announce", "acme-fix")).toMatchObject({
      recorded: false,
      complete: true,
      handoff: "## Next steps\n1. Merge workset/acme-fix\n2. /mate-publish-artifact",
    });
    expect(await record("openspec/changes/acme-fix")).toBe(submitted);
  });

  test("submit records its steps before its Mate skill only", async () => {
    await declare(CHAINED);
    const dir = await change("acme-fix", "xx");

    expect(await done("acme-announce", "acme-fix")).toMatchObject({ recorded: false });
    expect(await fs.readdir(dir)).not.toContain("delivery.yaml");
    expect(await done("acme-pr-check", "acme-fix")).toMatchObject({ recorded: true });
    expect(await record("openspec/changes/acme-fix")).toContain("- acme-pr-check");
  });

  test("after submit the pull request step is handed off without a change and records nothing", async () => {
    const submitted =
      "version: 1\nchange: acme-fix\nstate: submitted\ndeliveries:\n  - repository: acme/app\n    branch: workset/acme-fix\n";
    await change("acme-fix", "xx", submitted);

    expect(await done("mate-submit-change", "acme-fix")).toMatchObject({
      recorded: false,
      remaining: ["mate-write-pr"],
      actions: [{ kind: "skill", skill: "mate-write-pr" }],
      optional: [],
      handoff: "## Next steps\n/mate-write-pr",
    });
    expect(await done("mate-write-pr", "acme-fix")).toMatchObject({
      stage: "submit",
      recorded: false,
      handoff: "## Next steps\n1. Merge workset/acme-fix\n2. /mate-publish-artifact",
    });
    expect(await record("openspec/changes/acme-fix")).toBe(submitted);
  });

  test("an optional stage records nothing and still hands off", async () => {
    const dir = await change("acme-fix", "xx");

    expect(await done("mate-show-me", "acme-fix")).toMatchObject({
      stage: "inspect-outcome",
      recorded: false,
      complete: true,
      handoff:
        "Optional: /mate-simplify-code acme-fix.\n\n## Next steps\n/mate-submit-change acme-fix",
    });
    expect(await fs.readdir(dir)).not.toContain("delivery.yaml");
  });

  test("publish records nothing, needs no folder and prints nothing", async () => {
    expect(await done("mate-publish-artifact", "acme-fix")).toEqual({
      ok: true,
      workflow: "default",
      stage: "publish",
      change: "acme-fix",
      step: "mate-publish-artifact",
      recorded: false,
      remaining: [],
      counted: {},
      complete: true,
      actions: [],
      optional: [],
    });
    out = [];
    await runWorkflowCommand("done", ["mate-publish-artifact", "acme-fix"], deps());
    expect(out).toEqual([]);
    expect(await fs.readdir(companion)).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("without a change it hands off to the stage after it and writes nothing", async () => {
    expect(await done("mate-explore-change")).toEqual({
      ok: true,
      workflow: "default",
      stage: "explore",
      change: null,
      step: "mate-explore-change",
      recorded: false,
      remaining: [],
      counted: {},
      complete: true,
      handoff: "## Next steps\n/mate-propose-change",
      actions: [{ kind: "skill", skill: "mate-propose-change" }],
      optional: [],
    });
    expect(await fs.readdir(companion)).toEqual([]);
  });

  test("records in the folder of the declared type submit handles", async () => {
    await declare(NOTES);
    await fs.mkdir(path.join(companion, "notes", "acme-glossary"), { recursive: true });

    expect(await done("acme-draft", "acme-glossary")).toMatchObject({
      stage: "draft",
      recorded: true,
      handoff: "## Next steps\nAfter your review:\n/mate-submit-change acme-glossary",
    });
    expect(await record("notes/acme-glossary")).toContain("stages:\n  draft:\n    - acme-draft\n");
  });

  test("in OpenCode the actions use its `@` syntax", async () => {
    await declare(NOTES);

    await runWorkflowCommand(
      "done",
      ["acme-draft", "acme-glossary"],
      deps({ OPENCODE_SESSION_ID: "ses_acme" }),
    );

    expect(out).toEqual(["next: @mate-submit-change acme-glossary"]);
  });

  test("in OpenCode the JSON section uses `@`, its actions the bare skill name", async () => {
    await change("acme-fix", "xx");
    out = [];

    await runWorkflowCommand(
      "done",
      ["mate-apply-change", "acme-fix", "--json"],
      deps({ OPENCODE_SESSION_ID: "ses_acme" }),
    );

    expect(JSON.parse(out[0]!)).toMatchObject({
      handoff: expect.stringContaining("\n@mate-submit-change acme-fix"),
      actions: [{ kind: "skill", skill: "mate-submit-change", change: "acme-fix" }],
      optional: [
        { kind: "skill", skill: "mate-show-me", change: "acme-fix" },
        { kind: "skill", skill: "mate-simplify-code", change: "acme-fix" },
      ],
    });
  });

  test("the first stage, before its change exists, hands off by name with no note", async () => {
    await declare(NOTES);

    await runWorkflowCommand("done", ["acme-draft", "acme-glossary"], deps());

    expect(err).toEqual([]);
    expect(out[0]).toStartWith("next: ");
    expect(out[0]).toEndWith(" acme-glossary");
    expect(process.exitCode).not.toBe(1);
  });

  test("an invalid declaration records nothing", async () => {
    const dir = await change("acme-fix");
    await declare("version: 2\n");

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], deps());

    expect(err.join("\n")).toContain("needs a newer mate");
    expect(await fs.readdir(dir)).toEqual(["specs"]);
    expect(process.exitCode).toBe(1);
  });
});

describe("mate workflow done notes the turn", () => {
  const SESSION = "acme/session";
  const home = () => path.join(companion, "home");
  const stateDir = () => path.join(home(), ".mate", "turn-hooks");
  const stateFile = () => path.join(stateDir(), "acme_session.json");
  const inSession = (env: Record<string, string> = {}) =>
    deps({ HOME: home(), CLAUDE_CODE_SESSION_ID: SESSION, ...env });
  const notes = async () =>
    (await fs.readFile(stateFile(), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
  const openspec = async (setting = "") => {
    const dir = path.join(companion, ".mate", "config");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "framework.yaml"),
      `capabilities:\n  - name: openspec\n${setting && `    ${setting}\n`}`,
    );
  };
  const noteModelA = async () => {
    const transcript = path.join(companion, "transcript.jsonl");
    await fs.writeFile(
      transcript,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-02T10:00:01.000Z",
        message: { model: "acme-model-a" },
      }),
    );
    const step = { skill: "mate-apply-change", change: "acme-fix" };
    const note = path.join(stateDir(), "acme_session.steps.json");
    await noteStepStart(note, transcript, step, "2026-01-02T10:00:00.000Z");
    return { transcript, note, step };
  };
  const record = (name: string) =>
    readDeliveryRecord(path.join(companion, "openspec", "changes", name));

  test("a recorded step, appended to the session's state file in a private folder", async () => {
    await change("acme-fix", "xx");

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());
    await runWorkflowCommand("done", ["--json", "mate-apply-change", "acme-fix"], inSession());

    expect(await notes()).toEqual([
      { recorded: [{ skill: "mate-apply-change", change: "acme-fix" }] },
      { recorded: [{ skill: "mate-apply-change", change: "acme-fix" }] },
    ]);
    if (process.platform !== "win32") {
      expect((await fs.stat(stateDir())).mode & 0o777).toBe(0o700);
      expect((await fs.stat(stateFile())).mode & 0o777).toBe(0o600);
    }
  });

  test("the Step Model comes from the noted transcript; outside a session there is none", async () => {
    await change("acme-fix", "xx");
    await change("acme-other", "xx");
    await openspec("stepModels: true");
    const { transcript, note, step } = await noteModelA();

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());
    await runWorkflowCommand("done", ["mate-apply-change", "acme-other"], deps({ HOME: home() }));

    expect(await record("acme-fix")).toMatchObject({
      stages: { apply: ["mate-apply-change"] },
      models: { apply: { "mate-apply-change": ["acme-model-a"] } },
    });
    expect((await record("acme-other"))?.stages).toEqual({ apply: ["mate-apply-change"] });
    expect(await record("acme-other")).not.toHaveProperty("models");
    expect(await readStepNote(note, step)).toEqual({ transcript });
  });

  test.each([
    ["no stepModels key", "", []],
    [
      "stepModels: on",
      "stepModels: on",
      [expect.stringContaining('warning: Unknown stepModels setting "on"')],
    ],
    [
      "a framework.yaml that cannot be loaded",
      "stepModels: true\nplugins: [{ package: acme, version: 1.0.0, policy: required }]",
      [expect.stringContaining("warning: Step Models are off:")],
    ],
  ])("with %s the step is recorded without a Step Model", async (_, setting, warnings) => {
    await change("acme-fix", "xx");
    await openspec(setting);
    await noteModelA();
    process.exitCode = 0;

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());

    expect((await record("acme-fix"))?.stages).toEqual({ apply: ["mate-apply-change"] });
    expect(await record("acme-fix")).not.toHaveProperty("models");
    expect(err).toEqual(warnings);
    expect(process.exitCode).toBe(0);
  });

  test("with recording off, a recorded Step Model stays", async () => {
    await change(
      "acme-fix",
      "xx",
      "version: 1\nstages:\n  apply: [mate-apply-change]\nmodels:\n  apply:\n    mate-apply-change: [acme-model-a]\n",
    );
    await declare(CHAINED);
    await openspec();

    await runWorkflowCommand("done", ["acme-verify", "acme-fix"], inSession());

    expect(await record("acme-fix")).toMatchObject({
      stages: { apply: ["mate-apply-change", "acme-verify"] },
      models: { apply: { "mate-apply-change": ["acme-model-a"] } },
    });
  });

  test("a noted skill that is no step gives no Step Model", async () => {
    await change("acme-fix", "xx");
    await openspec("stepModels: true");
    const transcript = path.join(companion, "transcript.jsonl");
    await fs.writeFile(transcript, JSON.stringify({ type: "assistant", message: { model: "m" } }));
    const note = path.join(stateDir(), "acme_session.steps.json");
    await noteStepStart(note, transcript, { skill: "acme-notes", change: "acme-fix" }, "t");

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());

    expect((await record("acme-fix"))?.stages).toEqual({ apply: ["mate-apply-change"] });
    expect(await record("acme-fix")).not.toHaveProperty("models");
  });

  test("in OpenCode, by its session id", async () => {
    await change("acme-fix", "xx");

    await runWorkflowCommand(
      "done",
      ["mate-apply-change", "acme-fix"],
      deps({ HOME: home(), OPENCODE_SESSION_ID: "ses_acme" }),
    );

    const file = path.join(stateDir(), "ses_acme.json");
    expect(await fs.readFile(file, "utf8")).toBe(
      `${JSON.stringify({ recorded: [{ skill: "mate-apply-change", change: "acme-fix" }] })}\n`,
    );
  });

  test("a step that records nothing, and a run without a change", async () => {
    await change("acme-fix", "xx");

    await runWorkflowCommand("done", ["mate-submit-change", "acme-fix"], inSession());
    await runWorkflowCommand("done", ["mate-explore-change"], inSession());

    expect(process.exitCode ?? 0).toBe(0);
    expect(await notes()).toEqual([
      { recorded: [{ skill: "mate-submit-change", change: "acme-fix" }] },
      { recorded: [{ skill: "mate-explore-change", change: "" }] },
    ]);
  });

  test("a refused skill, no session id, or hooks off: no state file", async () => {
    await change("acme-fix", "xx");

    await runWorkflowCommand("done", ["acme-typo", "acme-fix"], inSession());
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], deps({ HOME: home() }));
    await runWorkflowCommand(
      "done",
      ["mate-apply-change", "acme-fix"],
      inSession({ MATE_TURN_HOOKS: "off" }),
    );

    expect(await fs.stat(stateDir()).catch(() => null)).toBeNull();
    expect(
      await fs.readFile(path.join(companion, "openspec/changes/acme-fix/delivery.yaml"), "utf8"),
    ).toContain("mate-apply-change");
  });

  test("a planted state-file link: the step is recorded, nothing written through it", async () => {
    await change("acme-fix", "xx");
    await fs.mkdir(stateDir(), { recursive: true, mode: 0o700 });
    const target = path.join(companion, "acme-target");
    await fs.writeFile(target, "");
    await fs.symlink(target, stateFile());

    await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());

    expect(process.exitCode ?? 0).toBe(0);
    expect(await fs.readFile(target, "utf8")).toBe("");
    expect(
      await fs.readFile(path.join(companion, "openspec/changes/acme-fix/delivery.yaml"), "utf8"),
    ).toContain("mate-apply-change");
  });

  test.skipIf(process.platform === "win32")(
    "a state folder open to others: the step is recorded, no note written",
    async () => {
      await change("acme-fix", "xx");
      await fs.mkdir(stateDir(), { recursive: true });
      await fs.chmod(stateDir(), 0o755);

      await runWorkflowCommand("done", ["mate-apply-change", "acme-fix"], inSession());

      expect(process.exitCode ?? 0).toBe(0);
      expect(out[0]).toStartWith("next: ");
      expect(await fs.readdir(stateDir())).toEqual([]);
    },
  );
});

describe("mate workflow next", () => {
  async function next(...args: string[]): Promise<ChangeNext | WorkflowFailure> {
    out = [];
    await runWorkflowCommand("next", [...args, "--json"], deps());
    expect(out).toHaveLength(1);
    return JSON.parse(out[0]!) as ChangeNext | WorkflowFailure;
  }

  test("names the stage, what is open and the next actions, writing nothing", async () => {
    const dir = await change("acme-fix", "xx  ");

    expect(await next("acme-fix")).toEqual({
      ok: true,
      workflow: "default",
      change: "acme-fix",
      stage: "apply",
      open: "2 tasks open",
      handoff: "## Next steps\n2 tasks open:\n/mate-apply-change acme-fix",
      actions: [
        { kind: "skill", skill: "mate-apply-change", change: "acme-fix", note: "2 tasks open" },
      ],
      optional: [],
    });
    expect(await fs.readdir(dir)).not.toContain("delivery.yaml");
  });

  test("a missing change names the other Linked Companion that holds it, in the problem text", async () => {
    const feature = path.join(companion, "acme-feature-companion");
    const quoted = process.platform === "win32" ? `'${feature}'` : feature;
    await fs.mkdir(path.join(feature, "openspec", "changes", "acme-change"), { recursive: true });
    spyOn(launchAmbiguityDeps, "resolveLinkedCompanions").mockResolvedValue([
      { companionPath: companion, repositoryId: "acme-app" },
      { companionPath: feature, repositoryId: "acme-app" },
    ]);
    expect(await next("acme-change")).toEqual({
      ok: false,
      file: WORKFLOW_FILE,
      problems: [
        {
          path: "",
          message: `acme-change has no change folder at openspec/changes/acme-change/; there are no changes.\nacme-change is in the linked companion ${feature}; re-run with --companion ${quoted}.`,
        },
      ],
    });
  });

  test("a step after the Mate stage skill, with the text a developer reads", async () => {
    await declare(CHAINED);
    await change("acme-fix", "xx");

    expect(await next("acme-fix")).toMatchObject({
      stage: "apply",
      open: "acme-lint, acme-verify not recorded",
      handoff: "## Next steps\n/acme-lint acme-fix",
    });
    out = [];
    await runWorkflowCommand("next", ["acme-fix"], deps());
    expect(out).toEqual([
      "acme-fix is at Apply change (acme-lint, acme-verify not recorded).",
      "",
      "## Next steps",
      "/acme-lint acme-fix",
    ]);
  });

  test("names a counted step above the section, not as an action", async () => {
    await declare(CHAINED);
    await change(
      "acme-fix",
      "xx",
      "version: 1\nchange: acme-fix\nstages:\n  apply: [acme-verify]\n",
    );

    expect(await next("acme-fix")).toMatchObject({
      stage: "submit",
      handoff: [
        "Counted, not reported: /acme-lint acme-fix. Not an action below; run it if it did not run.",
        "",
        "## Next steps",
        "/acme-pr-check acme-fix",
      ].join("\n"),
    });
  });

  test("a submitted change waits for its merge, then publication", async () => {
    await change(
      "acme-fix",
      "xx",
      "version: 1\nchange: acme-fix\nstate: submitted\ndeliveries:\n  - repository: acme/app\n    branch: workset/acme-fix\n",
    );

    expect(await next("acme-fix")).toMatchObject({
      stage: "publish",
      open: null,
      handoff: "## Next steps\n1. Merge workset/acme-fix\n2. /mate-publish-artifact",
      actions: [
        { kind: "text", text: "Merge workset/acme-fix" },
        { kind: "skill", skill: "mate-publish-artifact" },
      ],
    });
  });

  test("reviews are text actions, the stage after them a skill action after the review", async () => {
    await change(
      "acme-fix",
      "  ",
      "version: 1\nchange: acme-fix\nstages:\n  propose: [mate-propose-change]\n",
    );

    expect(await next("acme-fix")).toMatchObject({
      handoff: [
        "## Next steps",
        "1. Review specs: openspec/changes/acme-fix/specs/",
        "2. Review tasks: openspec/changes/acme-fix/tasks.md",
        "3. After your review: /mate-apply-change acme-fix",
      ].join("\n"),
      actions: [
        { kind: "text", text: "Review specs: openspec/changes/acme-fix/specs/" },
        { kind: "text", text: "Review tasks: openspec/changes/acme-fix/tasks.md" },
        { kind: "skill", skill: "mate-apply-change", change: "acme-fix", afterReview: true },
      ],
    });
  });

  test("--after prints the hand-off `done` printed for that step, writing nothing", async () => {
    await declare(CHAINED);
    const submitted =
      "version: 1\nchange: acme-fix\nstate: submitted\ndeliveries:\n  - repository: acme/app\n    branch: workset/acme-fix\n";
    const dir = await change("acme-fix", "xx", submitted);

    expect(await next("acme-fix", "--after", "mate-submit-change")).toMatchObject({
      stage: "publish",
      handoff: "## Next steps\n/acme-announce acme-fix",
    });
    expect(await next("acme-fix", "--after", "acme-announce")).toMatchObject({
      handoff: "## Next steps\n1. Merge workset/acme-fix\n2. /mate-publish-artifact",
    });
    expect(await fs.readFile(path.join(dir, "delivery.yaml"), "utf8")).toBe(submitted);
    const refused = (await next("acme-fix", "--after", "acme-unknown")) as WorkflowFailure;
    expect(refused.problems[0]!.message).toContain("acme-unknown is no step of the Delivery Path");
    expect(process.exitCode).toBe(1);
  });

  test("a mistyped change exits 1 naming the changes", async () => {
    await change("acme-fix", "xx");

    const result = (await next("acme-fx")) as WorkflowFailure;

    expect(result.problems[0]!.message).toContain("the changes are acme-fix");
    expect(process.exitCode).toBe(1);
  });
});

describe("mate workflow branch", () => {
  const BRANCH = "workset/acme-auth";
  let root: string;
  let checkout: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-web-"));
    checkout = initRepo(path.join(root, "web"));
    git(checkout, "remote", "add", "origin", "https://example.com/acme/web.git");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function branch(...args: string[]): Promise<BranchWorkResult | WorkflowFailure> {
    await runWorkflowCommand("branch", [...args, "--json"], {
      ...deps(),
      resolveRepository: async () => checkout,
    });
    expect(out).toHaveLength(1);
    return JSON.parse(out[0]!) as BranchWorkResult | WorkflowFailure;
  }

  const delivered = (name: string, repository: string, rest = ""): Promise<string> =>
    change(
      name,
      "",
      `version: 1\nchange: ${name}\n${rest}deliveries:\n  - repository: ${repository}\n    branch: ${BRANCH}\n`,
    );

  test("a branch recorded for another repository lists no change", async () => {
    await delivered("acme-login", "acme/api");

    expect(await branch(BRANCH)).toEqual({
      ok: true,
      repository: "acme/web",
      branch: BRANCH,
      createUrl: null,
      workset: null,
      ticket: null,
      changes: [],
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("createUrl is built from origin, with or without a change on the branch", async () => {
    git(checkout, "remote", "set-url", "origin", "git@github.com:acme/web.git");
    const createUrl = "https://github.com/acme/web/compare/workset/acme-auth?expand=1";

    expect(await branch(BRANCH)).toMatchObject({ createUrl, changes: [] });
    await delivered("acme-login", "acme/web");
    out = [];
    expect(await branch(BRANCH)).toMatchObject({ createUrl, changes: [{ name: "acme-login" }] });

    out = [];
    await runWorkflowCommand("branch", [BRANCH], {
      ...deps(),
      resolveRepository: async () => checkout,
    });
    expect(out).toContain(`  create: ${createUrl}`);
  });

  test("the checkout's branch: steps in stage order with their models, and the Workset record's Ticket", async () => {
    git(checkout, "switch", "-q", "-c", BRANCH);
    await delivered(
      "acme-login",
      "acme/web",
      "state: submitted\nstages:\n  apply: [mate-apply-change, acme-verify]\n  propose: [mate-propose-change]\nmodels:\n  apply:\n    mate-apply-change: [acme-model-a, acme-model-b]\n",
    );
    await fs.mkdir(path.join(companion, ".mate", "scratchpad"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "scratchpad", "acme-auth.yaml"),
      "id: acme-auth\nticket: ABC-123\nrepositories: [acme/web]\nchanges: [acme-login]\n",
    );

    expect(await branch()).toEqual({
      ok: true,
      repository: "acme/web",
      branch: BRANCH,
      createUrl: null,
      workset: "acme-auth",
      ticket: "ABC-123",
      changes: [
        {
          name: "acme-login",
          state: "submitted",
          url: null,
          steps: [
            { stage: "propose", skill: "mate-propose-change", models: [] },
            {
              stage: "apply",
              skill: "mate-apply-change",
              models: ["acme-model-a", "acme-model-b"],
            },
            { stage: "apply", skill: "acme-verify", models: [] },
          ],
        },
      ],
    });

    out.length = 0;
    await runWorkflowCommand("branch", [], { ...deps(), resolveRepository: async () => checkout });
    expect(out).toContain("    apply: mate-apply-change (acme-model-a, acme-model-b)");
    expect(out).toContain("    apply: acme-verify");
  });

  describe("the Ticket the changes name", () => {
    const names = (dir: string, file: string, ticket: string) =>
      fs.writeFile(path.join(dir, file), `---\nticket: ${ticket}\n---\n`);
    const tickets = (ticket: string) =>
      fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        `capabilities:\n  - name: openspec\n    ticket: ${ticket}\n`,
      );

    beforeEach(() => fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true }));

    test("stands in for a missing Workset record, unless the changes disagree or tickets are off", async () => {
      await tickets("jira");
      await delivered("acme-login", "acme/web");
      await delivered("acme-logout", "acme/web");
      const folder = (name: string) => path.join(companion, "openspec", "changes", name);
      await names(folder("acme-login"), "proposal.md", "abc-123");
      expect(await branch(BRANCH)).toMatchObject({ workset: null, ticket: "ABC-123" });

      await tickets("none");
      out = [];
      expect(await branch(BRANCH)).toMatchObject({ ticket: null });

      await tickets("jira");
      await names(folder("acme-logout"), "tasks.md", "ABC-9");
      out = [];
      expect(await branch(BRANCH)).toMatchObject({ ticket: null });
    });

    test("is null when one change names several or an invalid one", async () => {
      await tickets("jira");
      const login = await delivered("acme-login", "acme/web");
      await names(await delivered("acme-logout", "acme/web"), "proposal.md", "ABC-3");
      await names(login, "proposal.md", "ABC-1");
      await names(login, "tasks.md", "ABC-2");
      expect(await branch(BRANCH)).toMatchObject({ ticket: null });

      await fs.rm(path.join(login, "tasks.md"));
      await names(login, "proposal.md", "onboarding");
      out = [];
      expect(await branch(BRANCH)).toMatchObject({ ticket: null });
    });

    test("yields to a branch name that holds only other keys", async () => {
      await tickets("jira");
      const on = async (name: string) => {
        const dir = await change(
          "acme-login",
          "",
          `version: 1\nchange: acme-login\ndeliveries:\n  - repository: acme/web\n    branch: ${name}\n`,
        );
        await names(dir, "proposal.md", "ABC-123");
        out = [];
        return branch(name);
      };
      expect(await on("workset/ABC-999-acme-login")).toMatchObject({ ticket: null });
      expect(await on("workset/ABC-1-ABC-2-acme-login")).toMatchObject({ ticket: null });
      expect(await on("workset/abc-123-acme-login")).toMatchObject({ ticket: "ABC-123" });
    });

    test("reads no other key from the change name in the branch", async () => {
      await tickets("jira");
      const on = async (name: string, delivery: string) => {
        const dir = await change(
          name,
          "",
          `version: 1\nchange: ${name}\ndeliveries:\n  - repository: acme/web\n    branch: ${delivery}\n`,
        );
        await names(dir, "proposal.md", "ABC-123");
        out = [];
        return branch(delivery);
      };
      expect(await on("oauth-2-login", "workset/oauth-2-login")).toMatchObject({
        ticket: "ABC-123",
      });
      expect(await on("phase-2", "workset/phase-2")).toMatchObject({ ticket: "ABC-123" });
      expect(await on("utf-8-names", "workset/ABC-999-utf-8-names")).toMatchObject({
        ticket: null,
      });
      expect(await on("fix", "feature/fix-12-fix")).toMatchObject({ ticket: null });
    });

    test("reads no other key from a Workset id without a record or the template's fixed text", async () => {
      await fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        "capabilities:\n  - name: openspec\n    ticket: jira\n    branchTemplate: release-2/{ticket}-{workset}\n",
      );
      const on = async (name: string) => {
        const dir = await change(
          "acme-encoding",
          "",
          `version: 1\nchange: acme-encoding\ndeliveries:\n  - repository: acme/web\n    branch: ${name}\n`,
        );
        await names(dir, "proposal.md", "ABC-123");
        out = [];
        return branch(name);
      };
      for (const name of ["workset/utf-8-fix", "release-2/acme", "release-2/ABC-123-utf-8-fix"]) {
        expect(await on(name)).toMatchObject({ workset: null, ticket: "ABC-123" });
      }
      expect(await on("release-2/ABC-999-acme")).toMatchObject({ ticket: null });
      expect(await on("release-2/abc-999-acme-encoding")).toMatchObject({ ticket: null });
    });

    test("a missing framework.yaml is not created and an unreadable one turns tickets off", async () => {
      await names(await delivered("acme-login", "acme/web"), "proposal.md", "ABC-123");
      const framework = path.join(companion, ".mate", "config", "framework.yaml");
      await fs.rm(framework, { force: true });
      expect(await branch(BRANCH)).toMatchObject({ ok: true, ticket: null });
      await expect(fs.access(framework)).rejects.toThrow();

      await fs.writeFile(framework, "capabilities: [\n");
      out = [];
      expect(await branch(BRANCH)).toMatchObject({ ok: true, ticket: null });
    });

    test("is read from a declared type's own artifact", async () => {
      await fs.writeFile(
        path.join(companion, ".mate", "config", "workflow.yaml"),
        `version: 1
branch: { ticket: jira }
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    archive: notes-history/{id}/
    publish: { apply: { run: "true" } }
stages:
  - id: draft
    steps: [{ skill: acme-draft }]
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`,
      );
      await fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        `engines:\n  mate: ">=${WORKFLOW_BRANCH_VERSION}"\ncapabilities:\n  - name: rtk\n`,
      );
      const folder = path.join(companion, "notes", "acme-glossary");
      await fs.mkdir(folder, { recursive: true });
      await names(folder, "brief.md", "ABC-7");
      await fs.writeFile(
        path.join(folder, "delivery.yaml"),
        `version: 1\nchange: acme-glossary\ndeliveries:\n  - repository: acme/web\n    branch: ${BRANCH}\n`,
      );
      expect(await branch(BRANCH)).toMatchObject({
        ticket: "ABC-7",
        changes: [{ name: "acme-glossary" }],
      });
    });
  });

  function fetchedInbox(url: string): string {
    git(companion, "init", "-q");
    git(companion, "remote", "add", "origin", url);
    git(companion, "add", "openspec");
    git(companion, "commit", "-q", "-m", "submit");
    const commit = git(companion, "rev-parse", "HEAD").trim();
    git(companion, "update-ref", "refs/remotes/origin/main", commit);
    git(companion, "update-ref", "refs/remotes/origin/mate/inbox", commit);
    return commit;
  }

  test("a submitted change links its folder at the pending branch's commit; an active one has no link", async () => {
    git(checkout, "remote", "set-url", "origin", "git@github.com:acme/web.git");
    await delivered("acme-fix", "acme/web", "state: submitted\n");
    await delivered("acme-logout", "acme/web");
    const commit = fetchedInbox("git@github.com:acme/companion.git");
    const url = `https://github.com/acme/companion/tree/${commit}/openspec/changes/acme-fix`;

    expect(await branch(BRANCH)).toMatchObject({
      changes: [
        { name: "acme-fix", url },
        { name: "acme-logout", url: null },
      ],
    });
    out = [];
    await runWorkflowCommand("branch", [BRANCH], {
      ...deps(),
      resolveRepository: async () => checkout,
    });
    expect(out).toContain(`    url: ${url}`);

    git(companion, "rm", "-rq", "--cached", "openspec/changes/acme-fix");
    git(companion, "commit", "-q", "-m", "publish");
    git(companion, "update-ref", "refs/remotes/origin/mate/inbox", "HEAD");
    out = [];
    expect(await branch(BRANCH)).toMatchObject({ changes: [{ url: null }, { url: null }] });
  });

  test("a self-hosted remote: the checkout's files name the forge, also for a companion on that host", async () => {
    git(checkout, "remote", "set-url", "origin", "git@git.acme.example:acme/web.git");
    await delivered("acme-fix", "acme/web", "state: submitted\n");
    const commit = fetchedInbox("https://git.acme.example/acme/companion.git");

    expect(await branch(BRANCH)).toMatchObject({ createUrl: null, changes: [{ url: null }] });

    await fs.writeFile(path.join(checkout, ".gitlab-ci.yml"), "");
    out = [];
    expect(await branch(BRANCH)).toMatchObject({
      createUrl:
        "https://git.acme.example/acme/web/-/merge_requests/new?merge_request%5Bsource_branch%5D=workset%2Facme-auth",
      changes: [
        {
          url: `https://git.acme.example/acme/companion/-/tree/${commit}/openspec/changes/acme-fix`,
        },
      ],
    });

    await fs.mkdir(path.join(checkout, ".github"));
    out = [];
    expect(await branch(BRANCH)).toMatchObject({ createUrl: null, changes: [{ url: null }] });
  });

  test("a checkout and companion on an ssh host link to its web host", async () => {
    git(
      checkout,
      "remote",
      "set-url",
      "origin",
      "ssh://git@ssh.git.acme.example:2222/acme/web.git",
    );
    await fs.writeFile(path.join(checkout, ".gitlab-ci.yml"), "");
    await delivered("acme-fix", "acme/web", "state: submitted\n");
    const commit = fetchedInbox("ssh://git@ssh.git.acme.example:2222/acme/companion.git");

    expect(await branch(BRANCH)).toMatchObject({
      createUrl:
        "https://git.acme.example/acme/web/-/merge_requests/new?merge_request%5Bsource_branch%5D=workset%2Facme-auth",
      changes: [
        {
          url: `https://git.acme.example/acme/companion/-/tree/${commit}/openspec/changes/acme-fix`,
        },
      ],
    });
  });

  test("in an Umbrella Repository, the child checkout it runs in", async () => {
    git(checkout, "switch", "-q", "-c", BRANCH);
    await delivered("acme-login", "acme/web");
    const before = process.cwd();
    process.chdir(checkout);
    try {
      await runWorkflowCommand("branch", ["--json"], {
        ...deps(),
        resolveRepository: async () => root,
      });
    } finally {
      process.chdir(before);
    }

    expect(JSON.parse(out[0]!)).toMatchObject({
      ok: true,
      repository: "acme/web",
      branch: BRANCH,
      changes: [{ name: "acme-login" }],
    });
  });

  test("a damaged record exits 1 naming the change, with no partial list", async () => {
    await delivered("acme-login", "acme/web");
    await change("acme-fix", "", "deliveries: [");

    const result = (await branch(BRANCH)) as WorkflowFailure;

    expect(result.ok).toBe(false);
    expect(result.problems[0]!.message).toContain("acme-fix");
    expect(result).not.toHaveProperty("changes");
    expect(process.exitCode).toBe(1);
  });

  test("a change on a path the companion does not declare exits 1, with no partial list", async () => {
    await delivered("acme-login", "acme/web");
    await delivered("acme-fix", "acme/web", "workflow: hotfix\n");

    const result = (await branch(BRANCH)) as WorkflowFailure;

    expect(result.ok).toBe(false);
    expect(result.problems[0]!.message).toContain("acme-fix follows hotfix");
    expect(result).not.toHaveProperty("changes");
    expect(process.exitCode).toBe(1);
  });

  test("a checkout on no branch, without <branch>, exits 1", async () => {
    git(checkout, "checkout", "-q", "--detach");

    const result = (await branch()) as WorkflowFailure;

    expect(result.ok).toBe(false);
    expect(result.problems[0]!.message).toContain("a branch is required");
    expect(process.exitCode).toBe(1);
  });
});

test("an unknown subcommand lists the workflow commands and exits 1", async () => {
  await runWorkflowCommand("nope", [], deps());

  expect(err[0]).toBe("mate: Unknown workflow command: nope");
  expect(err[1]).toContain("mate workflow done ");
  expect(err[1]).not.toContain("mate install");
  expect(process.exitCode).toBe(1);
});

describe("named Delivery Paths", () => {
  const BUGFIX = `version: 1
label: Bugfix
stages:
  - id: explore
    steps: [{ skill: mate-explore-change }]
  - id: propose
    steps: [{ skill: mate-propose-change }]
  - id: apply
    steps: [{ skill: mate-apply-change }, { skill: acme-regression-test }]
${TAIL}`;

  beforeEach(async () => {
    await fs.mkdir(path.join(companion, ".mate", "config", "workflows"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "capabilities:\n  - name: openspec\n",
    );
    await fs.writeFile(path.join(companion, ".mate", "config", "workflows", "bugfix.yaml"), BUGFIX);
  });

  async function json<T>(subcommand: string, ...args: string[]): Promise<T> {
    out = [];
    await runWorkflowCommand(subcommand, [...args, "--json"], deps());
    expect(out).toHaveLength(1);
    return JSON.parse(out[0]!) as T;
  }

  test("explore on a named path hands off with --workflow and records nothing", async () => {
    const done = await json<StepDone>("done", "mate-explore-change", "--workflow", "bugfix");

    expect(done).toMatchObject({ workflow: "bugfix", recorded: false });
    expect(done.handoff).toBe("## Next steps\n/mate-propose-change --workflow bugfix");
  });

  test("steps --workflow resolves the stage on that path", async () => {
    expect(await json<StageSteps>("steps", "apply", "--workflow", "bugfix")).toMatchObject({
      workflow: "bugfix",
      file: ".mate/config/workflows/bugfix.yaml",
      steps: [{ skill: "mate-apply-change", own: true }, { skill: "acme-regression-test" }],
    });
  });

  test("an unknown path exits 1 and lists the paths", async () => {
    process.exitCode = 0;
    expect(await json<WorkflowFailure>("steps", "apply", "--workflow", "hotfix")).toMatchObject({
      ok: false,
      problems: [{ message: "unknown path hotfix; the paths are default, bugfix." }],
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ["no floor", "capabilities:\n  - name: openspec\n"],
    ["a 1.0.0 floor", 'engines:\n  mate: ">=1.0.0"\ncapabilities:\n  - name: openspec\n'],
  ])("list --json is valid with %s", async (_name, framework) => {
    await fs.writeFile(path.join(companion, ".mate", "config", "framework.yaml"), framework);

    const list = await json<PathList>("list");

    expect(list.ok).toBe(true);
    expect(list.paths.map((entry) => entry.name)).toEqual(["default", "bugfix"]);
  });

  test("done --workflow records the path in its own file, not in delivery.yaml", async () => {
    const dir = await change("acme-fix");

    const done = await json<StepDone>(
      "done",
      "mate-propose-change",
      "acme-fix",
      "--workflow",
      "bugfix",
    );

    expect(done).toMatchObject({ workflow: "bugfix", recorded: true });
    expect(await fs.readFile(path.join(dir, "delivery-path.yaml"), "utf8")).toBe("path: bugfix\n");
    expect(await fs.readFile(path.join(dir, "delivery.yaml"), "utf8")).not.toContain("workflow");
  });

  test("next keeps the path after delivery.yaml is rewritten without it", async () => {
    const dir = await change("acme-fix", "xx");
    await json<StepDone>("done", "mate-apply-change", "acme-fix", "--workflow", "bugfix");
    await fs.writeFile(
      path.join(dir, "delivery.yaml"),
      "version: 1\nchange: acme-fix\nstate: submitted\nstages:\n  apply:\n    - mate-apply-change\ndeliveries: []\n",
    );

    expect((await json<ChangeNext>("next", "acme-fix")).workflow).toBe("bugfix");
  });

  test("next follows a path an earlier record holds as its workflow key, else the default", async () => {
    await change(
      "acme-fix",
      "xx",
      "version: 1\nworkflow: bugfix\nstages:\n  apply: [mate-apply-change, acme-regression-test]\ndeliveries: []\n",
    );
    await change("acme-login", "xx");

    const fix = await json<ChangeNext>("next", "acme-fix");
    expect(fix).toMatchObject({ workflow: "bugfix", stage: "submit", optional: [] });
    const login = await json<ChangeNext>("next", "acme-login");
    expect(login.workflow).toBe("default");
    expect(login.optional.map((action) => action.skill)).toContain("mate-show-me");
  });

  test("list --json gives the patterns of the Worksets' branch names", async () => {
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "capabilities:\n  - name: openspec\n    branchTemplate: team/{ticket}-{workset}\n",
    );
    writeWorkflowBranch(companion, {
      template: "{kind}/{ticket}-{workset}",
      kinds: ["feature", "bugfix"],
    });

    await change("acme-login", "xx");
    await fs.mkdir(path.join(companion, ".mate", "scratchpad"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "scratchpad", "acme-idea.yaml"),
      "id: acme-idea\nrepositories: [acme/web]\nchanges: []\n",
    );

    const { worksetBranches, worksetIds } = await json<PathList>("list");

    expect(worksetIds).toEqual(["acme-idea", "acme-login"]);

    const named = (branch: string) =>
      worksetBranches.some((pattern) => new RegExp(pattern).test(branch));
    expect(
      ["feature/acme", "bugfix/ABC-123-acme", "team/acme", "workset/acme"].filter(named),
    ).toHaveLength(4);
    expect(["main", "spike", "hotfix/acme", "feature/acme/x"].filter(named)).toEqual([]);
  });

  test("list --json describes the default path first, then the named ones", async () => {
    const { paths } = await json<PathList>("list");

    expect(paths).toEqual([
      expect.objectContaining({
        name: "default",
        label: "default",
        default: true,
        source: "default",
        file: null,
        artifact: "openspec",
      }),
      {
        name: "bugfix",
        label: "Bugfix",
        description: null,
        default: false,
        source: "declared",
        file: ".mate/config/workflows/bugfix.yaml",
        stages: [
          {
            id: "explore",
            label: "Explore change",
            kind: "skill",
            optional: false,
            steps: [{ skill: "mate-explore-change", own: true }],
            entry: "mate-explore-change",
          },
          {
            id: "propose",
            label: "Propose change",
            kind: "skill",
            optional: false,
            steps: [{ skill: "mate-propose-change", own: true }],
            entry: "mate-propose-change",
          },
          {
            id: "apply",
            label: "Apply change",
            kind: "skill",
            optional: false,
            steps: [{ skill: "mate-apply-change", own: true }, { skill: "acme-regression-test" }],
            entry: "mate-apply-change",
          },
          {
            id: "submit",
            label: "Submit change",
            kind: "skill",
            optional: false,
            steps: [{ skill: "mate-submit-change", own: true }],
            entry: "mate-submit-change",
          },
          {
            id: "publish",
            label: "Publish companion artifacts",
            kind: "skill",
            optional: false,
            steps: [{ skill: "mate-publish-artifact", own: true }],
            entry: "mate-publish-artifact",
          },
        ],
        artifact: "openspec",
        delivery: "branch",
      },
    ]);
  });

  test("list --json details each stage of the built-in path", async () => {
    const { paths } = await json<PathList>("list");
    const { stages } = paths[0]!;
    const detail = (id: string) => stages.find((stage) => stage.id === id);

    expect(stages.map((stage) => stage.id)).toEqual([
      "clarify-intent",
      "explore",
      "propose",
      "review",
      "apply",
      "inspect-outcome",
      "refine-code",
      "submit",
      "publish",
    ]);
    expect(stages.filter((stage) => !stage.description)).toEqual([]);
    expect(stages[0]).toEqual({
      id: "clarify-intent",
      label: "Clarify intent",
      kind: "skill",
      optional: true,
      description: "Settles open questions before planning starts.",
      when: "The goal or the scope of the request is unclear.",
      steps: [{ skill: "mate-clarify-intent", own: true }],
      entry: "mate-clarify-intent",
    });
    expect(detail("review")).toEqual({
      id: "review",
      label: "Human review",
      kind: "review",
      optional: false,
      description: "A person checks the scope, the specs and the tasks.",
      review: "schema",
    });
    expect(detail("submit")).toEqual({
      id: "submit",
      label: "Submit change",
      kind: "skill",
      optional: false,
      description: "Hands in the finished change for publication and writes the pull request.",
      steps: [{ skill: "mate-submit-change", own: true }, { skill: "mate-write-pr" }],
      entry: "mate-submit-change",
    });
  });

  test("list --json details a declared review, the optional stage after it and labels", async () => {
    await fs.writeFile(
      path.join(companion, ".mate", "config", "workflows", "bugfix.yaml"),
      `version: 1
stages:
  - id: propose
    steps: [{ skill: mate-propose-change }]
  - id: review
    review: [specs, tasks]
  - id: security-audit
    optional: true
    steps: [{ skill: acme-security-audit }]
  - id: apply
    label: Build
    steps: [{ skill: acme-prepare }, { skill: mate-apply-change }]
${TAIL}`,
    );

    const { paths } = await json<PathList>("list");

    expect(paths[1]!.stages.map((stage) => stage.id)).toEqual([
      "propose",
      "review",
      "security-audit",
      "apply",
      "submit",
      "publish",
    ]);
    expect(paths[1]!.stages.slice(1, 4)).toEqual([
      {
        id: "review",
        label: "Review",
        kind: "review",
        optional: false,
        review: ["specs", "tasks"],
      },
      {
        id: "security-audit",
        label: "Security audit",
        kind: "skill",
        optional: true,
        steps: [{ skill: "acme-security-audit" }],
        entry: "acme-security-audit",
      },
      {
        id: "apply",
        label: "Build",
        kind: "skill",
        optional: false,
        steps: [{ skill: "acme-prepare" }, { skill: "mate-apply-change", own: true }],
        entry: "acme-prepare",
      },
    ]);
  });

  test("list and steps --json print a stage's texts; next stays the same", async () => {
    const file = path.join(companion, ".mate", "config", "workflows", "bugfix.yaml");
    const bugfix = (texts: string) => `version: 1
stages:
  - id: propose
    steps: [{ skill: mate-propose-change }]
  - id: apply
    steps: [{ skill: mate-apply-change }]
  - id: security-audit
    optional: true
${texts}    steps: [{ skill: acme-security-audit }]
${TAIL}`;
    const texts = {
      description: "Looks for vulnerabilities.",
      when: "The change touches logins.",
      outputs: "Findings with their location.",
    };
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      `engines:\n  mate: ">=${STAGE_TEXTS_VERSION}"\ncapabilities:\n  - name: openspec\n`,
    );
    await change("acme-fix", "xx", "version: 1\nworkflow: bugfix\ndeliveries: []\n");
    await fs.writeFile(file, bugfix(""));
    const before = await json<ChangeNext>("next", "acme-fix");

    await fs.writeFile(
      file,
      bugfix(
        Object.entries(texts)
          .map(([key, text]) => `    ${key}: ${text}\n`)
          .join(""),
      ),
    );

    const { paths } = await json<PathList>("list");
    expect(paths[1]!.stages[2]).toEqual({
      id: "security-audit",
      label: "Security audit",
      kind: "skill",
      optional: true,
      ...texts,
      steps: [{ skill: "acme-security-audit" }],
      entry: "acme-security-audit",
    });
    expect(await json<StageSteps>("steps", "security-audit", "--workflow", "bugfix")).toMatchObject(
      texts,
    );
    const propose = await json<StageSteps>("steps", "propose", "--workflow", "bugfix");
    for (const key of Object.keys(texts)) expect(propose).not.toHaveProperty(key);
    expect(await json<ChangeNext>("next", "acme-fix")).toEqual(before);
  });

  test("list without --json prints only titles, stage ids and descriptions", async () => {
    await fs.writeFile(
      path.join(companion, ".mate", "config", "workflows", "bugfix.yaml"),
      BUGFIX.replace("label: Bugfix\n", "label: Bugfix\ndescription: Fix a defect.\n"),
    );

    await runWorkflowCommand("list", [], deps());

    expect(out).toEqual([
      "default: clarify-intent, explore, propose, review, apply, inspect-outcome, refine-code, submit, publish",
      "bugfix (Bugfix): explore, propose, apply, submit, publish",
      "  Fix a defect.",
    ]);
  });

  describe("a file with a mode key", () => {
    const FILE = ".mate/config/workflows/acme-delivery.yaml";

    beforeEach(async () => {
      await fs.writeFile(
        path.join(companion, FILE),
        `${BUGFIX}id: acme-delivery\nmode: workspace\n`,
      );
    });

    test("is named by list --json as left out", async () => {
      const { paths, leftOut, leftOutProblems } = await json<PathList>("list");

      expect(paths.map((entry) => entry.name)).toEqual(["default", "bugfix"]);
      expect(leftOut).toEqual([FILE]);
      expect(leftOutProblems).toEqual([]);
    });

    test("is named by list after the paths", async () => {
      await runWorkflowCommand("list", [], deps());

      expect(out).toHaveLength(3);
      expect(out[2]).toBe(`${FILE}: left out, since its \`mode\` is not \`delivery\``);
    });

    test("is no path for a change that records it", async () => {
      const dir = await change("acme-fix");
      await fs.writeFile(path.join(dir, "delivery-path.yaml"), "path: acme-delivery\n");

      const failure = await json<WorkflowFailure>("next", "acme-fix");

      expect(failure.ok).toBe(false);
      expect(failure.problems[0]!.message).toBe(
        "acme-fix follows acme-delivery, which the companion does not declare; the paths are default, bugfix.",
      );
      expect(process.exitCode).toBe(1);
    });

    test("leaves a companion without a workflow at workflow: null", async () => {
      await fs.rm(path.join(companion, ".mate", "config", "workflows", "bugfix.yaml"));
      await fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        "capabilities:\n  - name: rtk\n",
      );

      expect(await json<NoWorkflow>("list")).toEqual({ ok: true, workflow: null });
    });
  });

  describe("a mode: delivery file", () => {
    const FILE = ".mate/config/workflows/code-delivery.yaml";
    const DELIVERY = `version: 1
id: code-delivery
itemLabel: Change
mode: delivery
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }]
${TAIL}`;
    const write = (text: string) => fs.writeFile(path.join(companion, FILE), text);
    const follows = async (name: string) => {
      const dir = await change(name, "xx");
      await fs.writeFile(path.join(dir, "delivery-path.yaml"), "path: code-delivery\n");
    };

    test("is listed as a path when it is usable", async () => {
      await write(DELIVERY);

      const { paths, leftOut, leftOutProblems } = await json<PathList>("list");

      expect(paths.map((entry) => entry.name)).toEqual(["default", "bugfix", "code-delivery"]);
      expect(paths[2]!.stages.map((stage) => stage.id)).toEqual(["apply", "submit", "publish"]);
      expect(paths[2]).toMatchObject({ file: FILE, artifact: "openspec" });
      expect(paths[2]).not.toHaveProperty("itemLabel");
      expect({ leftOut, leftOutProblems }).toEqual({ leftOut: [], leftOutProblems: [] });
    });

    test("is followed only by a change that records it", async () => {
      await change("acme-login", "xx");
      const before = await json<ChangeNext>("next", "acme-login");
      await write(DELIVERY);
      await follows("acme-fix");

      expect(await json<ChangeNext>("next", "acme-fix")).toMatchObject({
        workflow: "code-delivery",
      });
      expect(before.workflow).toBe("default");
      expect(await json<ChangeNext>("next", "acme-login")).toEqual(before);
    });

    test("is listed with each reason when it is unusable", async () => {
      await write(`${DELIVERY.replace("id: code-delivery", "id: acme")}artifacts: {}\n`);
      await fs.writeFile(
        path.join(companion, ".mate", "config", "workflows", "default.yaml"),
        "mode: delivery\n",
      );

      const { paths, leftOut, leftOutProblems } = await json<PathList>("list");
      expect(process.exitCode ?? 0).toBe(0);
      expect(paths.map((entry) => entry.name)).toEqual(["default", "bugfix"]);
      expect(leftOut).toEqual([FILE, ".mate/config/workflows/default.yaml"]);
      expect(leftOutProblems).toEqual([
        { path: "workflows/code-delivery.yaml: id", message: expect.any(String) },
        { path: "workflows/code-delivery.yaml: artifacts", message: expect.any(String) },
        { path: "workflows/default.yaml", message: expect.any(String) },
      ]);

      out = [];
      await runWorkflowCommand("list", [], deps());
      expect(out.slice(2)).toEqual([
        `${FILE}: id: left out, \`id\` must be the file's name, \`code-delivery\``,
        `${FILE}: artifacts: left out, artifact types are declared in \`${WORKFLOW_FILE}\``,
        `.mate/config/workflows/default.yaml: left out, \`default\` names the path of \`${WORKFLOW_FILE}\``,
      ]);
    });

    test("is no path for a change that records it while it is unusable", async () => {
      await write(`${DELIVERY}artifacts: {}\n`);
      await follows("acme-fix");

      const failure = await json<WorkflowFailure>("next", "acme-fix");

      expect(failure).toMatchObject({
        ok: false,
        problems: [
          {
            message:
              "acme-fix follows code-delivery, which the companion does not declare; the paths are default, bugfix.",
          },
        ],
      });
      expect(process.exitCode).toBe(1);
    });
  });

  describe("a research path that touches no Working Repository", () => {
    beforeEach(async () => {
      await fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        RESEARCH_FRAMEWORK,
      );
      await declare(RESEARCH_TYPES);
      await fs.writeFile(
        path.join(companion, ".mate", "config", "workflows", "research.yaml"),
        RESEARCH_PATH,
      );
    });

    test("list --json says how each path delivers", async () => {
      const { paths } = await json<PathList>("list");

      expect(paths.map(({ name, source, delivery }) => ({ name, source, delivery }))).toEqual([
        { name: "default", source: "default", delivery: "branch" },
        { name: "bugfix", source: "declared", delivery: "branch" },
        { name: "research", source: "declared", delivery: "none" },
      ]);
    });

    test("next after submit names only publication", async () => {
      const folder = path.join(companion, "research", "acme-auth-options");
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(
        path.join(folder, "delivery.yaml"),
        "version: 1\nchange: acme-auth-options\nworkflow: research\nstate: submitted\ndeliveries: []\n",
      );

      expect(await json<ChangeNext>("next", "acme-auth-options")).toMatchObject({
        workflow: "research",
        stage: "publish",
        actions: [{ kind: "skill", skill: "mate-publish-artifact" }],
      });
    });
  });

  test("list --json without named paths holds only default", async () => {
    await fs.rm(path.join(companion, ".mate", "config", "workflows"), { recursive: true });

    const { paths, leftOut } = await json<PathList>("list");

    expect(paths.map((entry) => entry.name)).toEqual(["default"]);
    expect(leftOut).toEqual([]);
  });
});

describe("mate workflow trust", () => {
  const run = "acme-notes merge {change}";
  const declared = () => declare(NOTES);
  const trusted = async (text = run) =>
    isCommandTrusted({
      type: "acme-notes",
      hook: "apply",
      run: text,
      companion: await companionIdentity(companion),
    });

  test("--json lists each command and approves nothing", async () => {
    await declared();

    await runWorkflowCommand("trust", ["--json"], deps());

    expect(JSON.parse(out[0]!) as CommandsTrust).toEqual({
      ok: true,
      commands: [{ type: "acme-notes", hook: "apply", run, trusted: false }],
    });
    expect(await trusted()).toBe(false);
  });

  test("inside an agent session it approves nothing", async () => {
    await declared();

    await runWorkflowCommand("trust", [], deps({ CLAUDECODE: "1" }));

    expect(err.join("\n")).toContain("outside an agent session");
    expect(process.exitCode).toBe(1);
    expect(await trusted()).toBe(false);
  });

  test("inside a pi shell it approves nothing", async () => {
    await declared();

    await runWorkflowCommand("trust", [], deps({ PI_CODING_AGENT: "1" }));

    expect(err.join("\n")).toContain("outside an agent session");
    expect(await trusted()).toBe(false);
  });

  test("outside a terminal it approves nothing and exits 1", async () => {
    await declared();

    await runWorkflowCommand("trust", [], { ...deps(), confirm: async () => null });

    expect(out).toContain(`  acme-notes apply: ${run}`);
    expect(err.join("\n")).toContain("needs a terminal");
    expect(process.exitCode).toBe(1);
    expect(await trusted()).toBe(false);
  });

  test("indents a multi-line command's later lines", async () => {
    await declare(NOTES.replace(run, `${run}\\nacme-notes lint`));

    await runWorkflowCommand("trust", [], { ...deps(), confirm: async () => null });

    expect(out).toContain(`  acme-notes apply: ${run}\n      acme-notes lint`);
  });

  test("a no keeps the command untrusted; a yes approves it", async () => {
    await declared();

    await runWorkflowCommand("trust", [], { ...deps(), confirm: async () => false });
    expect(await trusted()).toBe(false);

    await runWorkflowCommand("trust", [], { ...deps(), confirm: async () => true });
    expect(await trusted()).toBe(true);
    expect(out.at(-1)).toBe("Approved 1 command.");

    out = [];
    await runWorkflowCommand("trust", [], { ...deps(), confirm: async () => null });
    expect(out).toEqual([`Every run: command in ${WORKFLOW_FILE} is trusted on this machine.`]);
    expect(process.exitCode).toBe(0);
  });
});

describe("in a Launch Session", () => {
  const original = process.env.MATE_ARTIFACT_PATH;

  afterEach(() => {
    if (original === undefined) delete process.env.MATE_ARTIFACT_PATH;
    else process.env.MATE_ARTIFACT_PATH = original;
  });

  test("the stage resolves and records in the companion the environment names", async () => {
    process.env.MATE_ARTIFACT_PATH = companion;
    await declare(
      `version: 1\nstages:\n  - id: apply\n    steps: [{ skill: acme-apply }]\n${TAIL}`,
    );
    await fs.mkdir(path.join(companion, "openspec", "changes", "acme-fix"), { recursive: true });
    const { stdout, stderr } = deps();

    await runWorkflowCommand("steps", ["apply", "--json"], { stdout, stderr });
    await runWorkflowCommand("done", ["acme-apply", "acme-fix", "--json"], {
      stdout,
      stderr,
    });

    expect(JSON.parse(out[0]!)).toMatchObject({ source: "declared", entry: "acme-apply" });
    expect(JSON.parse(out[1]!)).toMatchObject({ recorded: true, complete: true });
    expect(
      await fs.readFile(
        path.join(companion, "openspec", "changes", "acme-fix", "delivery.yaml"),
        "utf8",
      ),
    ).toContain("apply:\n    - acme-apply");
  });
});
