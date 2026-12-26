import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkingRepoGit } from "../../../../lib/delivery/branches";
import { DELIVERY_FILE } from "../../../../lib/delivery/record";
import {
  RESEARCH_FRAMEWORK,
  RESEARCH_PATH,
  RESEARCH_TYPES,
} from "../../../../../test/research-type";
import type { LaunchContext } from "../../../../lib/orchestrator/framework-context";
import { launchAmbiguityDeps } from "../../shared/companion-selection";
import { writeWorkflowBranch } from "../../../../../test/workflow-branch";
import { runArtifactLinkCommand, type LinkCommandDeps, type LinkResult } from "./link";
import { writeCompanionSettings } from "../../../../../test/companion-settings";

const REPO = "acme/acme-app";

let companion: string;
let out: string[];
let err: string[];

function repoGit(overrides: Partial<WorkingRepoGit> = {}): WorkingRepoGit {
  return {
    currentBranch: async () => "change/x",
    defaultBranch: async () => "main",
    remoteUrl: async () => "git@github.com:acme/acme-app.git",
    unpushedCommits: async () => [],
    branchExists: async () => false,
    hasRef: async () => false,
    ...overrides,
  };
}

function recordRequests(): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    calls.push(String(input));
    throw new Error("no request expected");
  }) as unknown as typeof fetch;
  return calls;
}

const savedFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = savedFetch;
});

function deps(overrides: Partial<LinkCommandDeps> = {}): LinkCommandDeps {
  return {
    ensureUnambiguousCompanion: async () => undefined,
    resolveContext: async () =>
      ({
        companionPath: companion,
        repositoryId: "acme-app",
        repository: { id: "acme-app", path: "/repo" },
      }) as unknown as LaunchContext,
    loadCapabilities: async () => [{ name: "openspec", protectedBranches: ["release/*"] }],
    workingRepoGit: () => repoGit(),
    now: () => new Date("2026-10-28T10:00:00.000Z"),
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    ...overrides,
  };
}

async function run(
  argv: string[],
  overrides: Partial<LinkCommandDeps> = {},
): Promise<LinkResult[]> {
  out = [];
  err = [];
  await runArtifactLinkCommand([...argv, "--json"], deps(overrides));
  return out.length ? (JSON.parse(out[0]) as LinkResult[]) : [];
}

async function readRaw(change: string): Promise<string> {
  return fs.readFile(path.join(companion, "openspec", "changes", change, DELIVERY_FILE), "utf8");
}

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "artifact-link-"));
  await writeCompanionSettings(companion);
  for (const change of ["x", "a", "b"]) {
    await fs.mkdir(path.join(companion, "openspec", "changes", change), { recursive: true });
  }
  spyOn(launchAmbiguityDeps, "resolveLinkedCompanions").mockResolvedValue([]);
});

afterEach(async () => {
  mock.restore();
  await fs.rm(companion, { recursive: true, force: true });
});

describe("mate artifact link", () => {
  test("read-only defaults and invalid-record diagnostics are exposed without writes", async () => {
    expect((await run(["x"]))[0]).toMatchObject({ defaultBranch: "workset/x", diagnostics: [] });
    await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
    await fs.writeFile(path.join(companion, ".mate/scratchpad/acme-invalid.yaml"), "id: wrong\n");
    const [result] = await run(["x"]);
    expect(result.defaultBranch).toBeNull();
    expect(result.diagnostics.join()).toContain(".mate/scratchpad/acme-invalid.yaml");
    expect(err.join()).toContain(".mate/scratchpad/acme-invalid.yaml");
    await expect(readRaw("x")).rejects.toThrow();
  });

  test("one linked change is recorded on the agent session it runs in; a batch is not", async () => {
    const attributed: unknown[] = [];
    const attribute = async (
      attribution: { change: string },
      env?: Record<string, string | undefined>,
    ) => {
      attributed.push([attribution.change, env?.CLAUDE_CODE_SESSION_ID]);
      return null;
    };
    const sessionEnv = { CLAUDE_CODE_SESSION_ID: "0b7c-acme" };
    await run(["x"], { attribute, sessionEnv });
    await run(["a", "b"], { attribute, sessionEnv });
    expect(attributed).toEqual([["x", "0b7c-acme"]]);
  });

  test("every result, read-only included, reports whether the session is isolated", async () => {
    const repo = path.join(companion, "acme-app");
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    const resolveContext = async () =>
      ({
        companionPath: companion,
        repositoryId: "acme-app",
        repository: { id: "acme-app", path: repo },
      }) as unknown as LaunchContext;
    const attribute = async () => null;
    const config = path.join(companion, "claude-config");
    const jobDir = path.join(config, "jobs", "acme");
    await fs.mkdir(jobDir, { recursive: true });
    const writeJob = (state: object) =>
      fs.writeFile(path.join(jobDir, "state.json"), JSON.stringify(state));
    const isolated = async (argv: string[], sessionEnv: Record<string, string>) =>
      (await run(argv, { attribute, resolveContext, sessionEnv })).map(
        (result) => result.session.isolated,
      );
    const bg = { CLAUDE_JOB_DIR: jobDir, CLAUDE_CONFIG_DIR: config };

    await writeJob({});
    const [read] = await run(["x"], { attribute, resolveContext, sessionEnv: bg });
    expect(read.session).toEqual({ isolated: true });
    expect(await readRaw("x").catch(() => null)).toBeNull();
    expect(await isolated(["a", "b"], bg)).toEqual([true, true]);

    const inPlace = JSON.stringify({ worktree: { bgIsolation: "none" } });
    await writeJob({ respawnFlags: ["--bg", "--settings", inPlace] });
    expect(await isolated(["x"], bg)).toEqual([false]);
    await writeJob({ bgIsolation: "none" });
    expect(await isolated(["x"], bg)).toEqual([false]);
    expect(await isolated(["x"], { CLAUDE_CONFIG_DIR: config })).toEqual([false]);
  });

  test("regrouping preserves recorded delivery until an explicit branch edit", async () => {
    await run(["x", "--branch", "workset/x"]);
    await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate/scratchpad/acme-login.yaml"),
      `id: acme-login\nrepositories: [${REPO}]\nchanges: [x]\n`,
    );
    const [read] = await run(["x"]);
    expect(read.defaultBranch).toBe("workset/x");
    expect(read.record.deliveries[0].branch).toBe("workset/x");
    expect(await readRaw("x")).toContain("workset/x");
    const [edited] = await run(["x", "--branch", "workset/acme-login"]);
    expect(edited.record.deliveries[0].branch).toBe("workset/acme-login");
  });

  describe("--ticket", () => {
    const jira = { loadCapabilities: async () => [{ name: "openspec", ticket: "jira" }] };

    test("records the branch the ticket names, not the ticket", async () => {
      const [result] = await run(["x", "--ticket", "abc-123"], jira);
      expect(result).toMatchObject({
        ticketFormat: "jira",
        defaultBranch: "workset/ABC-123-x",
        record: { deliveries: [{ repository: REPO, branch: "workset/ABC-123-x" }] },
      });
      expect(await readRaw("x")).not.toContain("ticket");
    });

    test("an underscore key names the branch", async () => {
      const [result] = await run(["x", "--ticket", "ACME_X-123"], jira);
      expect(result).toMatchObject({
        record: { deliveries: [{ repository: REPO, branch: "workset/ACME_X-123-x" }] },
      });
    });

    test("is refused together with --branch or --not-applicable", async () => {
      await run(["x", "--branch", "workset/ABC-123-x", "--ticket", "ABC-123"], jira);
      expect(err.join()).toContain("excludes --branch and --not-applicable");
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
    });

    test("an invalid key names the format and writes nothing", async () => {
      await run(["x", "--ticket", "abc123"], jira);
      expect(err.join()).toContain("Jira key such as ABC-123");
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
    });

    test("the workflow's branch.ticket turns tickets on without the openspec capability's", async () => {
      writeWorkflowBranch(companion, { ticket: "jira" });
      const [result] = await run(["x", "--ticket", "ABC-123"]);
      expect(result).toMatchObject({ ticketFormat: "jira", defaultBranch: "workset/ABC-123-x" });
    });

    test("an underscore before the hyphen names both key forms and writes nothing", async () => {
      await run(["x", "--ticket", "ACME_-123"], jira);
      expect(err.join()).toContain("ABC-123 or ABC_X-123");
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
    });

    test("is refused while tickets are off", async () => {
      await run(["x", "--ticket", "ABC-123"]);
      expect(err.join()).toContain("branch.ticket: jira");
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
    });

    test("an unknown setting counts as off and is warned about", async () => {
      const [result] = await run(["x"], {
        loadCapabilities: async () => [{ name: "openspec", ticket: "linear" }],
      });
      expect(result.ticketFormat).toBe("none");
      expect(err.join()).toContain('Unknown ticket setting "linear"');
    });

    test("reading reports defaultBranch and ticketCandidate and writes nothing", async () => {
      await run(["x", "--ticket", "ABC-123"], jira);
      const [ticketed] = await run(["x"], jira);
      expect(ticketed).toMatchObject({
        defaultBranch: "workset/ABC-123-x",
        ticketCandidate: "ABC-123",
      });
      const [candidate] = await run(["a"], {
        ...jira,
        workingRepoGit: () => repoGit({ currentBranch: async () => "feature/ABC-9-retry" }),
      });
      expect(candidate.ticketCandidate).toBe("ABC-9");
      await expect(readRaw("a")).rejects.toThrow();
    });
  });

  describe("changeTicket", () => {
    const proposal = () => path.join(companion, "openspec", "changes", "x", "proposal.md");

    beforeEach(() => fs.writeFile(proposal(), "---\nticket: ABC-123\n---\n\n## Why\n"));

    test("is the change's own key and names no branch", async () => {
      const [result] = await run(["x"], {
        loadCapabilities: async () => [{ name: "openspec", ticket: "jira" }],
        workingRepoGit: () => repoGit({ currentBranch: async () => "main" }),
      });
      expect(result).toMatchObject({
        changeTicket: "ABC-123",
        ticketCandidate: null,
        defaultBranch: "workset/x",
      });
    });

    test("is null while tickets are off", async () => {
      const [result] = await run(["x"]);
      expect(result.changeTicket).toBeNull();
    });
  });

  describe("--kind", () => {
    const kinded = { loadCapabilities: async () => [{ name: "openspec" }] };

    beforeEach(async () => {
      await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
      await fs.writeFile(
        path.join(companion, ".mate", "config", "framework.yaml"),
        "capabilities:\n  - name: openspec\n",
      );
      writeWorkflowBranch(companion, {
        template: "{kind}/{ticket}-{workset}",
        kinds: ["feature", "bugfix"],
      });
    });

    test("records the branch the kind names and reports the kinds", async () => {
      const [result] = await run(["x", "--kind", "bugfix"], kinded);
      expect(result).toMatchObject({
        kinds: ["feature", "bugfix"],
        defaultBranch: "bugfix/x",
        record: { deliveries: [{ repository: REPO, branch: "bugfix/x" }] },
      });
      expect(await readRaw("x")).not.toContain("kind");
    });

    test("a kind is matched without case", async () => {
      const [result] = await run(["x", "--kind", "Bugfix"], kinded);
      expect(result).toMatchObject({ defaultBranch: "bugfix/x" });
    });

    test("an unlisted kind names the kinds and writes nothing", async () => {
      await run(["x", "--kind", "chore"], kinded);
      expect(err.join()).toContain(
        "unknown kind chore; the branch template's kinds are feature, bugfix.",
      );
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
    });

    test("is refused without {kind} in the template, which reports no kinds", async () => {
      await fs.rm(path.join(companion, ".mate", "config", "workflow.yaml"));
      await run(["x", "--kind", "bugfix"]);
      expect(err.join()).toContain("the branch template has no {kind}");
      expect(process.exitCode).toBe(1);
      await expect(readRaw("x")).rejects.toThrow();
      const [result] = await run(["x"]);
      expect(result.kinds).toEqual([]);
    });

    test("is refused together with --branch", async () => {
      await run(["x", "--branch", "bugfix/x", "--kind", "bugfix"], kinded);
      expect(err.join()).toContain("--kind names the resolved branch");
      expect(process.exitCode).toBe(1);
    });
  });

  test("regrouping reports differing recorded branches", async () => {
    await run(["x", "--branch", "workset/x"]);
    await run(["a", "--branch", "workset/acme-login"]);
    await fs.mkdir(path.join(companion, ".mate/scratchpad"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate/scratchpad/acme-login.yaml"),
      `id: acme-login\nrepositories: [${REPO}]\nchanges: [x, a]\n`,
    );
    const [read] = await run(["x"]);
    expect(read.defaultBranch).toBeNull();
    expect(read.record.deliveries[0].branch).toBe("workset/x");
    expect(err.join()).toContain("record different branches");
  });

  test("--fetch needs --refresh", async () => {
    await runArtifactLinkCommand(["x", "--fetch"], deps());
    expect(err.join("\n")).toContain("--fetch needs --refresh");
    expect(process.exitCode).toBe(1);
  });

  test("--branch records the Working Repository's delivery branch", async () => {
    const [result] = await run(["x", "--branch", "change/x"]);
    expect(result.record.deliveries).toEqual([{ repository: REPO, branch: "change/x" }]);
    expect(result.settlement.status).toBe("waiting");
    expect(await readRaw("x")).toContain("change/x");
  });

  test("a protected branch is refused without --direct and recorded as direct with it", async () => {
    for (const branch of ["main", "release/2"]) {
      await run(["x", "--branch", branch]);
      expect(process.exitCode).toBe(1);
      expect(err[0]).toContain("--direct");
      process.exitCode = 0;
    }
    const [result] = await run(["x", "--branch", "main", "--direct"]);
    expect(result.record.deliveries[0]).toEqual({ repository: REPO, branch: "main", direct: true });
  });

  test("the workflow's protected patterns apply in place of the capability's", async () => {
    writeWorkflowBranch(companion, { protected: ["stable/*"] });
    await run(["x", "--branch", "stable/2"]);
    expect(process.exitCode).toBe(1);
    expect(err[0]).toContain("protectedBranches on the openspec capability is ignored");
    expect(err[1]).toContain("--direct");
    process.exitCode = 0;
    const [result] = await run(["x", "--branch", "release/2"]);
    expect(result.record.deliveries).toEqual([{ repository: REPO, branch: "release/2" }]);
  });

  test("--direct records a direct delivery on an unprotected branch", async () => {
    const [result] = await run(["x", "--branch", "change/x", "--direct"]);
    expect(result.record.deliveries[0]).toEqual({
      repository: REPO,
      branch: "change/x",
      direct: true,
    });
  });

  test("a repeated or bare value flag is refused instead of read as absent", async () => {
    await run(["x", "--repository", "acme/a", "--repository", "acme/b", "--branch", "change/x"]);
    expect(process.exitCode).toBe(1);
    expect(err[0]).toContain("--repository takes exactly one value");
    for (const argv of [
      ["x", "--branch"],
      ["x", "--branch", "change/x", "--pr"],
    ]) {
      await expect(run(argv)).rejects.toThrow("needs a value");
    }
    await expect(readRaw("x")).rejects.toThrow();
  });

  test("another repository without a linked checkout is recorded without a warning", async () => {
    const [result] = await run(["x", "--repository", "acme/acme-lib", "--branch", "develop"]);
    expect(result.record.deliveries).toEqual([{ repository: "acme/acme-lib", branch: "develop" }]);
    expect(err).toEqual([]);
  });

  test("an unprotected branch is recorded without any request", async () => {
    const calls = recordRequests();
    const [result] = await run(["x", "--branch", "staging/acme"]);
    expect(result.record.deliveries).toEqual([{ repository: REPO, branch: "staging/acme" }]);
    expect(calls).toEqual([]);
  });

  test("a confirmation without a recorded branch is refused and writes nothing", async () => {
    await run(["x", "--confirm-merged"]);
    expect(process.exitCode).toBe(1);
    await expect(readRaw("x")).rejects.toThrow();
  });

  test("an edit without an origin remote names --repository", async () => {
    await run(["x", "--branch", "change/x"], {
      workingRepoGit: () => repoGit({ remoteUrl: async () => null }),
    });
    expect(process.exitCode).toBe(1);
    expect(err[0]).toBe(
      "mate: the Working Repository has no origin remote to identify it; pass --repository <org/repo>.",
    );
  });

  test("--repository must be a repository path and a case variant keeps the Working Repository's delivery", async () => {
    await run(["x", "--repository", "acme-app", "--branch", "change/x"]);
    expect(process.exitCode).toBe(1);
    expect(err[0]).toBe(
      "mate: --repository expects a repository path such as <org/repo> or <group/subgroup/repo>.",
    );
    await expect(readRaw("x")).rejects.toThrow();
    process.exitCode = 0;

    const [result] = await run(["x", "--repository", "Acme/Acme-App", "--branch", "change/x"]);
    expect(result.record.deliveries).toEqual([{ repository: REPO, branch: "change/x" }]);
  });

  test("an unknown change is refused", async () => {
    await run(["nope", "--branch", "b"]);
    expect(process.exitCode).toBe(1);
    expect(err[0]).toContain("nope");
  });

  test("an unlinked repository needs an answer and sends no request", async () => {
    const calls = recordRequests();
    await run(["x", "--branch", "change/x"]);
    const [result] = await run(["x", "--refresh"]);
    expect(result.outcomes[0]).toMatchObject({ needsAnswer: true, answerReason: "no-checkout" });
    expect(calls).toEqual([]);

    out = [];
    await runArtifactLinkCommand(["x", "--refresh"], deps());
    expect(out).toContain(
      "  change/x: acme/acme-app is not linked on this machine; needs an answer",
    );
  });

  test("a direct delivery's refresh asks the user and records nothing", async () => {
    await run(["x", "--branch", "main", "--direct"]);
    const [result] = await run(["x", "--refresh"]);
    expect(result.outcomes[0]).toMatchObject({ answerReason: "direct", needsAnswer: true });
    expect(result.outcomes[0]).not.toHaveProperty("evidence");
    expect(result.record.deliveries[0].merge).toBeUndefined();

    out = [];
    await runArtifactLinkCommand(["x", "--refresh"], deps());
    expect(out).toContain("  main: needs an answer (direct)");
  });
});

describe("repository identity", () => {
  const NESTED = "acme/platform/api";
  const scoped = async (repository: string) =>
    fs.writeFile(
      path.join(companion, "openspec", "changes", "x", "proposal.md"),
      `---\nscopes:\n  - repository: ${repository}\n    area: .\n---\n`,
    );

  test("a nested remote keys the delivery by its full path and settles the nested scope", async () => {
    await scoped(NESTED);
    const [result] = await run(["x", "--branch", "change/x"], {
      workingRepoGit: () =>
        repoGit({ remoteUrl: async () => "git@gitlab.acme.dev:acme/platform/api.git" }),
    });
    expect(result.record.deliveries).toEqual([{ repository: NESTED, branch: "change/x" }]);
    expect(result.settlement.missing ?? []).toEqual([]);
  });

  test("a linked repository is recorded through its own checkout, without any request", async () => {
    const calls = recordRequests();
    const [result] = await run(["x", "--repository", "acme/platform/web", "--branch", "develop"], {
      loadLinkedRepositories: async () => [
        { id: "acme-app", path: "/repo" },
        { id: "web", path: "/web" },
      ],
      workingRepoGit: (repoPath) =>
        repoGit(
          repoPath === "/web"
            ? { remoteUrl: async () => "https://gitlab.acme.dev/acme/platform/web.git" }
            : {},
        ),
    });
    expect(result.record.deliveries).toEqual([
      { repository: "acme/platform/web", branch: "develop" },
    ]);
    expect(calls).toEqual([]);
  });

  test("a delivery outside the scopes is warned about without changing the record or exit code", async () => {
    await scoped("acme/api");
    const [result] = await run(["x", "--repository", "acme/web", "--branch", "change/x"]);
    expect(process.exitCode).toBe(0);
    expect(result.settlement.unscoped).toEqual([{ repository: "acme/web" }]);
    expect(err).toContain("mate: warning: acme/web matches none of x's scopes.");
    expect(await readRaw("x")).toContain("repository: acme/web");
  });

  test("a matching scope spelling, ignoring case, stays quiet", async () => {
    await scoped("Acme/Acme-App");
    const [result] = await run(["x", "--branch", "change/x"]);
    expect(result.settlement.unscoped).toEqual([]);
    expect(err.filter((line) => line.includes("matches none"))).toEqual([]);
  });

  test("an unimplemented dependency is warned about and never blocks the record", async () => {
    const changes = path.join(companion, "openspec", "changes");
    await fs.writeFile(path.join(changes, "x", "proposal.md"), "---\ndependsOn: [a, b]\n---\n");
    await fs.writeFile(path.join(changes, "a", "tasks.md"), "- [x] 1.1 done\n- [ ] 1.2 open\n");
    await fs.writeFile(path.join(changes, "b", "tasks.md"), "- [x] 1.1 done\n");
    const [result] = await run(["x", "--branch", "change/x"]);
    expect(process.exitCode).toBe(0);
    expect(result.warnings).toEqual([expect.objectContaining({ kind: "dependency", change: "a" })]);
    expect(err).toEqual([`mate: warning: ${result.warnings[0].message}`]);
    expect(await readRaw("x")).toContain("branch: change/x");
  });

  test("an unlinked repository is never inspected and needs an answer", async () => {
    const calls = recordRequests();
    const [result] = await run([
      "x",
      "--repository",
      "acme/acme-lib",
      "--branch",
      "develop",
      "--refresh",
    ]);
    expect(result.outcomes[0]).toMatchObject({ answerReason: "no-checkout" });
    expect(result.record.deliveries).toEqual([{ repository: "acme/acme-lib", branch: "develop" }]);
    expect(calls).toEqual([]);
  });
});

describe("mate artifact link in an Umbrella Repository", () => {
  let umbrella: string;
  const ORIGINS: Record<string, string> = {
    api: "git@github.com:acme/api.git",
    web: "https://github.com/acme/web.git",
  };

  beforeEach(async () => {
    umbrella = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-link-acme-")));
    for (const child of Object.keys(ORIGINS)) {
      await fs.mkdir(path.join(umbrella, child, ".git"), { recursive: true });
    }
  });

  afterEach(async () => {
    await fs.rm(umbrella, { recursive: true, force: true });
  });

  async function scope(change: string, ...repositories: string[]): Promise<void> {
    const scopes = repositories.map((repository) => `  - repository: ${repository}\n    area: .\n`);
    await fs.writeFile(
      path.join(companion, "openspec", "changes", change, "proposal.md"),
      `---\nchange: ${change}\nscopes:\n${scopes.join("")}---\n\n## Why\n`,
    );
  }

  const inUmbrella = (): Partial<LinkCommandDeps> => ({
    resolveContext: async () =>
      ({
        companionPath: companion,
        repositoryId: "acme",
        repository: { id: "acme", path: umbrella },
      }) as unknown as LaunchContext,
    workingRepoGit: (repoPath) =>
      repoGit({ remoteUrl: async () => ORIGINS[path.basename(repoPath)] ?? null }),
    readChildOrigin: async (checkout) => ORIGINS[path.basename(checkout)] ?? null,
  });

  test("one scoped child takes the delivery", async () => {
    await scope("x", "acme/api");
    const [result] = await run(["x", "--branch", "workset/x"], inUmbrella());
    expect(process.exitCode).toBe(0);
    expect(result.record.deliveries).toEqual([{ repository: "acme/api", branch: "workset/x" }]);
  });

  test("two scoped children are refused and name both", async () => {
    await scope("x", "acme/api", "acme/web");
    await run(["x", "--branch", "workset/x"], inUmbrella());
    expect(process.exitCode).toBe(1);
    expect(err[0]).toContain("acme/api, acme/web");
    expect(err[0]).toContain("--repository");
    await expect(readRaw("x")).rejects.toThrow();
  });

  test("an explicit repository is recorded, and a read needs none", async () => {
    await scope("x", "acme/api", "acme/web");
    const [read] = await run(["x"], inUmbrella());
    expect(process.exitCode).toBe(0);
    expect(read.record.deliveries).toEqual([]);
    const [result] = await run(
      ["x", "--repository", "acme/web", "--branch", "workset/x"],
      inUmbrella(),
    );
    expect(result.record.deliveries).toEqual([{ repository: "acme/web", branch: "workset/x" }]);
  });

  test("an unknown change is refused as unknown, not for the umbrella", async () => {
    await run(["acme-typo", "--branch", "workset/x"], inUmbrella());
    expect(process.exitCode).toBe(1);
    expect(err[0]).toBe('mate: no active or archived change named "acme-typo".');
  });

  test("a refresh through the one scoped child still refreshes every delivery", async () => {
    await scope("x", "acme/api");
    await run(["x", "--branch", "main", "--direct"], inUmbrella());
    await run(["x", "--repository", "acme/web", "--branch", "main", "--direct"], inUmbrella());
    const [result] = await run(["x", "--refresh"], inUmbrella());
    expect(process.exitCode).toBe(0);
    expect(result.outcomes.map((outcome) => outcome.repository)).toEqual(["acme/api", "acme/web"]);
  });
});

test("an unknown change names the other Linked Companion that holds it", async () => {
  const feature = path.join(companion, "acme-feature-companion");
  const quoted = process.platform === "win32" ? `'${feature}'` : feature;
  await fs.mkdir(path.join(feature, "openspec", "changes", "acme-change"), { recursive: true });
  spyOn(launchAmbiguityDeps, "resolveLinkedCompanions").mockResolvedValue([
    { companionPath: companion, repositoryId: "acme-app" },
    { companionPath: feature, repositoryId: "acme-app" },
  ]);
  for (const argv of [["acme-change"], ["acme-change", "--json"]]) {
    out = [];
    err = [];
    await runArtifactLinkCommand(argv, deps());
    expect(process.exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([
      `mate: no active or archived change named "acme-change".\nacme-change is in the linked companion ${feature}; re-run with --companion ${quoted}.`,
    ]);
  }
});

describe("mate artifact link and the companion's workflow", () => {
  async function config(name: string, content: string): Promise<void> {
    const file = path.join(companion, ".mate", "config", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }

  test("says there is no workflow and records nothing without one", async () => {
    await config("framework.yaml", "capabilities:\n  - name: rtk\n");
    process.exitCode = 0;
    expect(
      (await run(["x", "--branch", "change/x"], {
        loadCapabilities: async () => [],
      })) as unknown,
    ).toEqual({ ok: true, workflow: null });
    expect(err).toEqual([]);
    expect(process.exitCode).toBe(0);
    await expect(readRaw("x")).rejects.toThrow();
  });

  test("records a declared type's change without the openspec capability", async () => {
    await config("framework.yaml", "capabilities:\n  - name: rtk\n");
    await config(
      "workflow.yaml",
      `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    published: [notes/index.md]
    publish:
      apply: { run: "acme-notes merge {change}" }
stages:
  - id: submit
    artifact: acme-notes
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`,
    );
    await fs.mkdir(path.join(companion, "notes", "acme-fix"), { recursive: true });

    const [result] = await run(["acme-fix", "--branch", "change/x"], {
      loadCapabilities: async () => [],
    });

    expect(result).toMatchObject({ change: "acme-fix", path: "notes/acme-fix" });
    expect(
      await fs.readFile(path.join(companion, "notes", "acme-fix", DELIVERY_FILE), "utf8"),
    ).toContain("branch: change/x");
  });

  test("a branch is refused for a change whose type touches no Working Repository", async () => {
    await config("framework.yaml", RESEARCH_FRAMEWORK);
    await config("workflow.yaml", RESEARCH_TYPES);
    await config("workflows/research.yaml", RESEARCH_PATH);
    const folder = path.join(companion, "research", "acme-auth-options");
    await fs.mkdir(folder, { recursive: true });

    for (const argv of [
      ["--branch", "workset/acme-auth-options"],
      ["--branch", "main", "--direct"],
      ["--pr", "https://github.com/acme/acme/pull/1"],
      ["--kind", "bugfix"],
    ]) {
      process.exitCode = 0;
      expect(await run(["acme-auth-options", ...argv])).toEqual([]);
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("type research touches no Working Repository");
    }
    process.exitCode = 0;
    expect(await fs.readdir(folder)).toEqual([]);
  });
});
