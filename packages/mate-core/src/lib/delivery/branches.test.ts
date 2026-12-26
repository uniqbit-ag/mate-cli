import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  WORKFLOW_BRANCH_VERSION,
  type Workflow,
  type WorkflowBranch,
  type WorkflowVerdict,
} from "../workflow/declaration";
import {
  classifyBranch,
  configuredBranchTemplate,
  configuredProtection,
  configuredStepModels,
  configuredTicketFormat,
  TICKETS_OFF,
  unusableKind,
  workingRepoGit,
} from "./branches";

describe("classifyBranch", () => {
  test("the default branch is protected", () => {
    expect(classifyBranch("main", { defaultBranch: "main", patterns: [] })).toEqual({
      protected: true,
      reason: "default",
    });
  });

  test("a branch matching a configured pattern is protected", () => {
    const options = {
      defaultBranch: "main",
      patterns: ["release/*", "develop"],
    };
    expect(classifyBranch("release/1.2", options)).toEqual({
      protected: true,
      reason: "pattern",
    });
    expect(classifyBranch("develop", options)).toEqual({
      protected: true,
      reason: "pattern",
    });
    expect(classifyBranch("release", options).protected).toBe(false);
  });

  test("a feature branch is not protected", () => {
    expect(
      classifyBranch("change/add-graph", {
        defaultBranch: "main",
        patterns: ["release/*"],
      }),
    ).toEqual({ protected: false, reason: null });
  });

  test("a single star does not cross a slash, a double star does", () => {
    expect(
      classifyBranch("release/a/b", {
        defaultBranch: "x",
        patterns: ["release/*"],
      }).protected,
    ).toBe(false);
    expect(
      classifyBranch("release/a/b", {
        defaultBranch: "x",
        patterns: ["release/**"],
      }).protected,
    ).toBe(true);
  });
});

describe("configuredProtection", () => {
  test("reads the openspec capability's patterns and ignores other capabilities", () => {
    expect(
      configuredProtection(
        [
          { name: "rtk" },
          {
            name: "openspec",
            protectedBranches: ["release/*", 3 as unknown as string],
          },
        ],
        declared(),
      ),
    ).toEqual({ patterns: ["release/*"], diagnostic: null });
    expect(configuredProtection([], declared())).toEqual({ patterns: [], diagnostic: null });
  });

  test("the workflow's patterns replace the capability's, also with an empty list", () => {
    const legacy = [{ name: "openspec", protectedBranches: ["release/*"] }];
    for (const patterns of [["stable/*"], []]) {
      const branch = { kinds: [], protected: patterns };
      const setting = configuredProtection(legacy, declared(branch));
      expect(setting.patterns).toEqual(patterns);
      expect(setting.diagnostic).toContain(
        "protectedBranches on the openspec capability is ignored",
      );
      expect(configuredProtection([], declared(branch)).diagnostic).toBeNull();
    }
    expect(configuredProtection(legacy, declared({ kinds: [], ticket: "jira" }))).toEqual({
      patterns: ["release/*"],
      diagnostic: null,
    });
  });

  test("a dropped branch.protected names the patterns that apply and leaves the template alone", () => {
    const legacy = [{ name: "openspec", protectedBranches: ["release/*"] }];
    const workflow = droppedKey("branch.protected", { kinds: [] });
    const setting = configuredProtection(legacy, workflow);
    expect(setting.patterns).toEqual(["release/*"]);
    expect(setting.diagnostic).toContain(
      "has an invalid branch.protected, so it is not used; protectedBranches release/* applies",
    );
    expect(configuredProtection([], workflow).diagnostic).toContain("no pattern applies");
    expect(configuredBranchTemplate(legacy, workflow)).toMatchObject({
      diagnostic: null,
      fallbackDiagnostic: null,
    });
  });

  test("an unusable branch section is reported", () => {
    expect(configuredProtection([], invalidWorkflow).diagnostic).toContain(
      "is invalid, so its branch.protected is not used; no pattern applies",
    );
  });
});

const declared = (branch?: Workflow["branch"]): WorkflowVerdict => ({
  ok: true,
  workflow: {
    file: ".mate/config/workflow.yaml",
    stages: [],
    artifacts: [],
    submitArtifact: "openspec",
    warnings: [],
    ...(branch ? { branch } : {}),
  },
});
const invalidWorkflow: WorkflowVerdict = {
  ok: false,
  file: ".mate/config/workflow.yaml",
  problems: [{ path: "branch", message: "is a mapping" }],
};
const droppedKey = (path: string, branch: WorkflowBranch): WorkflowVerdict => ({
  ok: false,
  file: ".mate/config/workflow.yaml",
  problems: [{ path, message: "invalid" }],
  branch,
});

const invalidElsewhere = (branch: WorkflowBranch | null): WorkflowVerdict => ({
  ok: false,
  file: ".mate/config/workflow.yaml",
  problems: [{ path: "stages[0].id", message: "unknown stage" }],
  branch,
});

describe("configuredBranchTemplate", () => {
  const legacy = [{ name: "openspec", branchTemplate: "feature/{ticket}-{workset}" }];
  const kinded = {
    template: "{kind}/{ticket}-{workset}",
    kinds: ["feature", "bugfix"],
  };

  test("the workflow's branch applies, without OpenSpec too", () => {
    expect(configuredBranchTemplate([], declared(kinded))).toEqual({
      ...kinded,
      diagnostic: null,
      fallbackDiagnostic: null,
    });
  });

  test("the workflow's branch wins over the openspec capability's, which is reported", () => {
    const setting = configuredBranchTemplate(legacy, declared(kinded));
    expect(setting).toMatchObject(kinded);
    expect(setting.diagnostic).toContain("branchTemplate on the openspec capability is ignored");
    expect(setting.diagnostic).toContain("keep it until they are recorded or merged");
    expect(setting.fallbackDiagnostic).toBeNull();
  });

  test("without a workflow branch the openspec capability's template applies", () => {
    expect(configuredBranchTemplate(legacy, declared())).toEqual({
      template: "feature/{ticket}-{workset}",
      kinds: [],
      diagnostic: null,
      fallbackDiagnostic: null,
    });
    expect(configuredBranchTemplate([], { ok: true, workflow: null }).template).toBe(
      "workset/{ticket}-{workset}",
    );
  });

  test("a workflow branch without a template keeps the openspec capability's", () => {
    expect(configuredBranchTemplate(legacy, declared({ kinds: [], ticket: "jira" }))).toEqual({
      template: "feature/{ticket}-{workset}",
      kinds: [],
      diagnostic: null,
      fallbackDiagnostic: null,
    });
  });

  test("an invalid workflow's naming is not used, with a diagnostic", () => {
    const setting = configuredBranchTemplate(legacy, invalidWorkflow);
    expect(setting.template).toBe("feature/{ticket}-{workset}");
    expect(setting.kinds).toEqual([]);
    expect(setting.diagnostic).toContain("workflow.yaml is invalid");
    expect(setting.fallbackDiagnostic).toBe(setting.diagnostic);
  });

  test("--kind on a workflow template without {kind} names that cause, not an ignored note", () => {
    const setting = configuredBranchTemplate(
      [{ name: "openspec", branchTemplate: "feature/{workset}" }],
      declared({ template: "feature/{workset}", kinds: [] }),
    );
    expect(unusableKind("bugfix", setting)).toContain("the branch template has no {kind}");
  });

  test("a remedy that adds a branch section names the engines.mate it needs", () => {
    const floor = `engines.mate ">=${WORKFLOW_BRANCH_VERSION}"`;
    expect(TICKETS_OFF).toContain(floor);
    expect(unusableKind("bugfix", { kinds: [], fallbackDiagnostic: null })).toContain(floor);
  });

  test("a remedy that adds a branch section names the stages a companion without OpenSpec needs", () => {
    const stages =
      "without the openspec capability, .mate/config/workflow.yaml also declares its stages";
    expect(TICKETS_OFF).toContain(stages);
    expect(unusableKind("bugfix", { kinds: [], fallbackDiagnostic: null })).toContain(stages);
  });

  test("a declaration invalid elsewhere keeps its branch naming, with a diagnostic", () => {
    const setting = configuredBranchTemplate([], invalidElsewhere(kinded));
    expect(setting).toMatchObject(kinded);
    expect(setting.diagnostic).toContain("its branch naming still applies");
    expect(setting.fallbackDiagnostic).toBeNull();
  });

  test("a dropped branch.template falls back to the legacy one, with a diagnostic", () => {
    const setting = configuredBranchTemplate(
      legacy,
      droppedKey("branch.kinds", { kinds: [], ticket: "jira" }),
    );
    expect(setting.template).toBe("feature/{ticket}-{workset}");
    expect(setting.diagnostic).toContain(
      "has an invalid branch.kinds, so it is not used; feature/{ticket}-{workset} applies",
    );
  });

  test("a dropped branch.ticket keeps the valid template", () => {
    expect(
      configuredBranchTemplate(
        [],
        droppedKey("branch.ticket", { ...kinded, kinds: [...kinded.kinds] }),
      ).template,
    ).toBe(kinded.template);
  });

  test("a declaration invalid elsewhere without branch keeps the legacy template silently", () => {
    expect(configuredBranchTemplate(legacy, invalidElsewhere(null))).toEqual({
      template: "feature/{ticket}-{workset}",
      kinds: [],
      diagnostic: null,
      fallbackDiagnostic: null,
    });
  });
});

describe("configuredTicketFormat", () => {
  const legacyJira = [{ name: "openspec", ticket: "jira" }];

  test("a declaration invalid elsewhere keeps its branch.ticket, with a diagnostic", () => {
    const setting = configuredTicketFormat([], invalidElsewhere({ kinds: [], ticket: "jira" }));
    expect(setting.format).toBe("jira");
    expect(setting.diagnostic).toContain("its branch.ticket still applies");
  });

  test("an invalid branch section's ticket is not used, with a diagnostic", () => {
    const setting = configuredTicketFormat([], invalidWorkflow);
    expect(setting.format).toBe("none");
    expect(setting.diagnostic).toContain(
      "workflow.yaml is invalid, so its branch.ticket is not used",
    );
  });

  test("a dropped branch.ticket falls back to the legacy setting, with a diagnostic", () => {
    const setting = configuredTicketFormat(legacyJira, droppedKey("branch.ticket", { kinds: [] }));
    expect(setting.format).toBe("jira");
    expect(setting.diagnostic).toContain(
      "has an invalid branch.ticket, so it is not used; ticket jira applies",
    );
  });

  test("the workflow's branch.ticket applies, without OpenSpec too", () => {
    expect(configuredTicketFormat([], declared({ kinds: [], ticket: "jira" }))).toEqual({
      format: "jira",
      diagnostic: null,
    });
  });

  test("the workflow's branch.ticket wins over the openspec capability's, which is reported", () => {
    const setting = configuredTicketFormat(legacyJira, declared({ kinds: [], ticket: "none" }));
    expect(setting.format).toBe("none");
    expect(setting.diagnostic).toContain("ticket on the openspec capability is ignored");
  });

  test("without branch.ticket the openspec capability's applies", () => {
    expect(configuredTicketFormat(legacyJira, declared()).format).toBe("jira");
    expect(configuredTicketFormat(legacyJira, invalidWorkflow).format).toBe("jira");
    expect(configuredTicketFormat(legacyJira, invalidElsewhere(null))).toEqual({
      format: "jira",
      diagnostic: null,
    });
    expect(configuredTicketFormat([], { ok: true, workflow: null })).toEqual({
      format: "none",
      diagnostic: null,
    });
  });
});

describe("configuredStepModels", () => {
  const read = (stepModels?: unknown) => configuredStepModels([{ name: "openspec", stepModels }]);

  test("only true turns recording on", () => {
    expect(read(true)).toEqual({ on: true, diagnostic: null });
    expect(read()).toEqual({ on: false, diagnostic: null });
    expect(read(false)).toEqual({ on: false, diagnostic: null });
    expect(read("on")).toEqual({ on: false, diagnostic: expect.stringContaining('"on"') });
  });
});

describe("workingRepoGit", () => {
  let root: string;
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-branches-"));
    const remote = path.join(root, "remote.git");
    const clone = path.join(root, "clone");
    git(root, "init", "--bare", "-b", "trunk", remote);
    git(root, "clone", remote, clone);
    git(clone, "config", "user.email", "t@example.com");
    git(clone, "config", "user.name", "T");
    git(clone, "commit", "--allow-empty", "-m", "first");
    git(clone, "push", "origin", "trunk");
    git(clone, "remote", "set-head", "origin", "trunk");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test("reads the default branch from origin/HEAD and the current branch", async () => {
    const repo = workingRepoGit(path.join(root, "clone"));
    expect(await repo.defaultBranch()).toBe("trunk");
    expect(await repo.currentBranch()).toBe("trunk");
  });

  test("names local commits that are not on the remote", async () => {
    const clone = path.join(root, "clone");
    git(clone, "commit", "--allow-empty", "-m", "local only");
    const repo = workingRepoGit(clone);
    const unpushed = await repo.unpushedCommits();
    expect(unpushed).toHaveLength(1);
    expect(unpushed[0]).toContain("local only");
  });

  test("reports whether a branch exists locally or on the remote", async () => {
    const clone = path.join(root, "clone");
    git(clone, "branch", "change/x");
    const repo = workingRepoGit(clone);
    expect(await repo.branchExists("change/x")).toBe(true);
    expect(await repo.branchExists("trunk")).toBe(true);
    expect(await repo.branchExists("change/y")).toBe(false);
  });

  test("without origin/HEAD an existing origin/master is the default branch", async () => {
    const remote = path.join(root, "legacy.git");
    const clone = path.join(root, "legacy");
    git(root, "init", "--bare", "-b", "master", remote);
    git(root, "init", "-b", "master", clone);
    git(clone, "config", "user.email", "t@example.com");
    git(clone, "config", "user.name", "T");
    git(clone, "commit", "--allow-empty", "-m", "first");
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "origin", "master");
    git(clone, "fetch", "origin");
    expect(await workingRepoGit(clone).defaultBranch()).toBe("master");
  });

  test("a detached HEAD has no current branch", async () => {
    const clone = path.join(root, "clone");
    git(clone, "checkout", "--detach");
    expect(await workingRepoGit(clone).currentBranch()).toBeNull();
  });
});
