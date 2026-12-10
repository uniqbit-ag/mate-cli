import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { refuseForkedCompanionWrite, registerCompanionHooks } from "../opencode/companion-hooks";
import { readContext } from "../opencode/companion-policy";
import { ARTIFACT_REFUSAL_HEADLINE } from "../runtime/artifact-refusal";
import { COMPANION_SYNC_COMMAND } from "../runtime/companion-sync";
import { readEvents } from "../runtime/friction-log";
import { writeFrictionSwitch } from "../runtime/friction-switch";
import { mateVersion } from "../runtime/install";
import { computeProjectionStamp, writeProjectionPair } from "../runtime/projection";
import { repoLocalRegistryPath } from "../runtime/repo-local";
import type { HookEnv } from "./hook-io";
import { evaluate, type HookOutcome } from "./validate-artifact-path";

const tempRoots: string[] = [];

/** A differently-cased spelling names the same folder on macOS, not on Linux. */
const CASE_INSENSITIVE_FS = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "mate-case-probe-"));
  try {
    return fs.existsSync(path.join(path.dirname(probe), path.basename(probe).toUpperCase()));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();
const REGISTRY_CONTENT = "companions: []\n";
const ARTIFACT = "openspec/changes/acme/proposal.md";
let originalHome: string | undefined;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

interface Fixture {
  root: string;
  home: string;
  repo: string;
  companion: string;
  upstream: string;
}

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mate-fork-guard-"));
  tempRoots.push(root);
  const home = path.join(root, "home");
  const repo = path.join(root, "acme");
  const remote = path.join(root, "remote.git");
  const companion = path.join(root, "acme-companion");
  const upstream = path.join(root, "upstream");
  fs.mkdirSync(home);

  git(root, "init", "-q", "--initial-branch=main", repo);
  git(repo, "config", "user.email", "mate-tests@example.com");
  git(repo, "config", "user.name", "Mate Tests");
  fs.writeFileSync(path.join(repo, "README.md"), "acme\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");

  git(root, "init", "--bare", "-q", "--initial-branch=main", remote);
  fs.mkdirSync(companion);
  git(companion, "init", "-q", "--initial-branch=main");
  git(companion, "config", "user.email", "mate-tests@example.com");
  git(companion, "config", "user.name", "Mate Tests");
  fs.mkdirSync(path.join(companion, "openspec", "changes", "acme"), { recursive: true });
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
  fs.writeFileSync(path.join(companion, ".mate", "config", "framework.yaml"), "git: auto\n");
  fs.writeFileSync(path.join(companion, "notes.md"), "base\n");
  fs.writeFileSync(path.join(companion, ".gitignore"), "scratch/\n");
  git(companion, "add", ".");
  git(companion, "commit", "-qm", "base");
  git(companion, "remote", "add", "origin", remote);
  git(companion, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, upstream);
  git(upstream, "config", "user.email", "mate-tests@example.com");
  git(upstream, "config", "user.name", "Mate Tests");

  const registryPath = repoLocalRegistryPath(repo);
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  fs.writeFileSync(registryPath, REGISTRY_CONTENT, "utf8");
  writeProjectionPair(repo, {
    stamp: computeProjectionStamp({
      version: mateVersion(),
      registryContent: REGISTRY_CONTENT,
    }),
    projection: {
      version: "0.0.0",
      companionPath: companion,
      repositoryPath: repo,
      repositoryId: "acme",
      wrapperBinPath: path.join(companion, "wrappers", "bin"),
      reactDoctorBinPath: path.join(companion, "react-doctor"),
      graphifyOut: path.join(companion, ".graphify", "acme", "graphify-out"),
    },
  });

  return { root, home, repo, companion, upstream };
}

function forkHistory(fixture: Fixture): void {
  behindOnly(fixture);
  aheadOnly(fixture);
}

function aheadOnly(fixture: Fixture): void {
  fs.appendFileSync(path.join(fixture.companion, "local.md"), "local\n");
  git(fixture.companion, "add", ".");
  git(fixture.companion, "commit", "-qm", "local");
}

function behindOnly(fixture: Fixture): void {
  fs.appendFileSync(path.join(fixture.upstream, "notes.md"), "remote\n");
  git(fixture.upstream, "commit", "-aqm", "remote");
  git(fixture.upstream, "push", "-q", "origin", "main");
  git(fixture.companion, "fetch", "-q", "origin", "main");
}

/** No `MATE_*` variable: the guard resolves the companion from the Projection Root. */
function unmanagedEnv(fixture: Fixture): HookEnv {
  return { HOME: fixture.home };
}

function managedEnv(fixture: Fixture): HookEnv {
  return {
    HOME: fixture.home,
    MATE_ARTIFACT_PATH: fixture.companion,
    MATE_REPO_PATH: fixture.repo,
  };
}

async function writeVerdict(fixture: Fixture, target: string, env: HookEnv): Promise<HookOutcome> {
  return await evaluate(
    { tool_name: "Write", tool_input: { file_path: target } },
    env,
    fixture.repo,
  );
}

beforeEach(() => {
  originalHome = process.env.HOME;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("the Claude guard and a forked companion", () => {
  test("denies an artifact write, naming the fork and the recovery command", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    const outcome = await writeVerdict(
      fixture,
      path.join(fixture.companion, ARTIFACT),
      unmanagedEnv(fixture),
    );

    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain("forked");
    expect(outcome.stderr).toContain(COMPANION_SYNC_COMMAND);
  });

  test("allows the write when the companion is only ahead", async () => {
    const fixture = makeFixture();
    aheadOnly(fixture);
    process.env.HOME = fixture.home;

    expect(
      (await writeVerdict(fixture, path.join(fixture.companion, ARTIFACT), unmanagedEnv(fixture)))
        .exitCode,
    ).toBe(0);
  });

  test("allows the write when the companion is only behind", async () => {
    const fixture = makeFixture();
    behindOnly(fixture);
    process.env.HOME = fixture.home;

    expect(
      (await writeVerdict(fixture, path.join(fixture.companion, ARTIFACT), unmanagedEnv(fixture)))
        .exitCode,
    ).toBe(0);
  });

  test("allows a non-artifact write while the history has forked", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    expect(
      (
        await writeVerdict(
          fixture,
          path.join(fixture.companion, "src", "index.ts"),
          unmanagedEnv(fixture),
        )
      ).exitCode,
    ).toBe(0);
  });

  test("allows the write in a managed session, so a launch's Git decision stands", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    expect(
      (await writeVerdict(fixture, path.join(fixture.companion, ARTIFACT), managedEnv(fixture)))
        .exitCode,
    ).toBe(0);
  });

  test("keeps the working-repository path refusal's message when both reasons apply", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    const outcome = await writeVerdict(
      fixture,
      path.join(fixture.repo, ARTIFACT),
      unmanagedEnv(fixture),
    );

    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
    expect(outcome.stderr).not.toContain("forked");
  });

  test("falls through to its existing verdict when no upstream ref is present locally", async () => {
    const fixture = makeFixture();
    aheadOnly(fixture);
    git(fixture.companion, "branch", "--unset-upstream");
    git(fixture.companion, "remote", "remove", "origin");
    git(fixture.companion, "update-ref", "-d", "refs/remotes/origin/main");
    process.env.HOME = fixture.home;

    expect(
      (await writeVerdict(fixture, path.join(fixture.companion, ARTIFACT), unmanagedEnv(fixture)))
        .exitCode,
    ).toBe(0);
  });

  test("refuses a Bash redirect into the companion while the history has forked", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    const outcome = await evaluate(
      {
        tool_name: "Bash",
        tool_input: { command: `echo hi > ${path.join(fixture.companion, ARTIFACT)}` },
      },
      unmanagedEnv(fixture),
      fixture.repo,
    );

    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain("forked");
  });

  test("computes the verdict at most once per interval rather than per write", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;
    const target = path.join(fixture.companion, ARTIFACT);

    expect((await writeVerdict(fixture, target, unmanagedEnv(fixture))).exitCode).toBe(2);

    // Repaired on disk, but the cached verdict still answers until the
    // interval elapses — which is what keeps repeated writes off Git.
    git(fixture.companion, "reset", "-q", "--hard", "origin/main");
    expect((await writeVerdict(fixture, target, unmanagedEnv(fixture))).exitCode).toBe(2);
  });
});

describe("a forked companion's ignored paths", () => {
  const IGNORED = "scratch/acme/pr-body.md";

  test("the Claude guard allows a write and a Bash redirect to an ignored path", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;
    const target = path.join(fixture.companion, IGNORED);

    expect((await writeVerdict(fixture, target, unmanagedEnv(fixture))).exitCode).toBe(0);
    expect(
      (
        await evaluate(
          { tool_name: "Bash", tool_input: { command: `echo hi > ${target}` } },
          unmanagedEnv(fixture),
          fixture.repo,
        )
      ).exitCode,
    ).toBe(0);
  });

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "letter case: both guards refuse a typed PascalCase spelling that lands in an on-disk marker folder",
    async () => {
      // The on-disk `openspec/changes` is the marker spelling; the typed one is not.
      const fixture = makeFixture();
      forkHistory(fixture);
      process.env.HOME = fixture.home;

      await expectBothRefuse(
        fixture,
        path.join(fixture.companion, "OpenSpec", "Changes", "acme", "extra.ts"),
      );
    },
  );

  test("the middleware permits a write to an ignored path", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    await expect(
      refuseForkedCompanionWrite(
        readContext(unmanagedEnv(fixture), fixture.repo),
        path.join(fixture.companion, IGNORED),
        unmanagedEnv(fixture),
      ),
    ).resolves.toBeUndefined();
  });

  function forkWithTrackedScratch(fixture: Fixture, name: string): void {
    const tracked = path.join(fixture.companion, "scratch", "acme", name);
    fs.mkdirSync(path.dirname(tracked), { recursive: true });
    fs.writeFileSync(tracked, "kept\n");
    git(fixture.companion, "add", "-f", tracked);
    git(fixture.companion, "commit", "-qm", "track kept");
    forkHistory(fixture);
    process.env.HOME = fixture.home;
  }

  async function expectBothRefuse(fixture: Fixture, target: string): Promise<void> {
    const outcome = await writeVerdict(fixture, target, unmanagedEnv(fixture));
    expect(outcome.exitCode).toBe(2);
    expect(outcome.stderr).toContain("forked");
    await expect(
      refuseForkedCompanionWrite(
        readContext(unmanagedEnv(fixture), fixture.repo),
        target,
        unmanagedEnv(fixture),
      ),
    ).rejects.toThrow("forked");
  }

  test("both runtimes still refuse a tracked file under an ignore pattern", async () => {
    const fixture = makeFixture();
    forkWithTrackedScratch(fixture, "kept.md");

    await expectBothRefuse(fixture, path.join(fixture.companion, "scratch", "acme", "kept.md"));
  });

  test.skipIf(!caseInsensitiveTmpdir())(
    "both runtimes refuse another case of a tracked file's name on a case-insensitive disk",
    async () => {
      const fixture = makeFixture();
      forkWithTrackedScratch(fixture, "Kept.md");

      await expectBothRefuse(fixture, path.join(fixture.companion, "scratch", "acme", "kept.md"));
    },
  );
});

function caseInsensitiveTmpdir(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "mate-case-probe-"));
  try {
    fs.writeFileSync(path.join(probe, "a"), "");
    return fs.existsSync(path.join(probe, "A"));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

describe("both runtimes return the same verdict", () => {
  for (const [name, prepare] of [
    ["forked", forkHistory],
    ["ahead only", aheadOnly],
    ["behind only", behindOnly],
  ] as const) {
    test(`${name}`, async () => {
      const fixture = makeFixture();
      prepare(fixture);
      process.env.HOME = fixture.home;
      const target = path.join(fixture.companion, ARTIFACT);

      const claudeRefused =
        (await writeVerdict(fixture, target, unmanagedEnv(fixture))).exitCode === 2;

      let openCodeRefused = false;
      try {
        await refuseForkedCompanionWrite(
          readContext(unmanagedEnv(fixture), fixture.repo),
          target,
          unmanagedEnv(fixture),
        );
      } catch {
        openCodeRefused = true;
      }

      expect(openCodeRefused).toBe(claudeRefused);
    });
  }

  test("the middleware permits a managed session with a forked history", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    await expect(
      refuseForkedCompanionWrite(
        readContext(managedEnv(fixture), fixture.repo),
        path.join(fixture.companion, ARTIFACT),
        managedEnv(fixture),
      ),
    ).resolves.toBeUndefined();
  });

  test("the middleware permits a non-artifact write while the history has forked", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    process.env.HOME = fixture.home;

    await expect(
      refuseForkedCompanionWrite(
        readContext(unmanagedEnv(fixture), fixture.repo),
        path.join(fixture.companion, "src", "index.ts"),
        unmanagedEnv(fixture),
      ),
    ).resolves.toBeUndefined();
  });

  test("the middleware falls through when the check cannot complete", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    git(fixture.companion, "update-ref", "-d", "refs/remotes/origin/main");
    git(fixture.companion, "branch", "--unset-upstream");
    git(fixture.companion, "remote", "remove", "origin");
    process.env.HOME = fixture.home;

    await expect(
      refuseForkedCompanionWrite(
        readContext(unmanagedEnv(fixture), fixture.repo),
        path.join(fixture.companion, ARTIFACT),
        unmanagedEnv(fixture),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("a forked-companion refusal is recorded as friction", () => {
  function selectFriction(fixture: Fixture): void {
    writeFrictionSwitch(true, fixture.home);
  }

  test("by the Claude guard", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    selectFriction(fixture);
    process.env.HOME = fixture.home;

    const outcome = await writeVerdict(
      fixture,
      path.join(fixture.companion, ARTIFACT),
      unmanagedEnv(fixture),
    );

    expect(outcome.exitCode).toBe(2);
    expect(readEvents({ sinceDays: 1, homeDir: fixture.home })).toMatchObject([
      { fingerprint: "refusal:fork:write", runtime: "claude" },
    ]);
  });

  test("by the OpenCode middleware", async () => {
    const fixture = makeFixture();
    forkHistory(fixture);
    selectFriction(fixture);
    process.env.HOME = fixture.home;
    let before: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    const api = {
      location: { directory: fixture.repo },
      tool: {
        hook: async (_name: string, callback: typeof before) => {
          before = callback;
        },
      },
    };
    await registerCompanionHooks(
      api as never,
      readContext(unmanagedEnv(fixture), fixture.repo),
      unmanagedEnv(fixture),
    );

    await expect(
      before!({
        tool: "write",
        sessionID: "s1",
        input: { filePath: path.join(fixture.companion, ARTIFACT) },
      }),
    ).rejects.toThrow("forked");
    expect(readEvents({ sinceDays: 1, homeDir: fixture.home })).toMatchObject([
      { fingerprint: "refusal:fork:write", runtime: "opencode", sessionId: "s1" },
    ]);
  });
});
