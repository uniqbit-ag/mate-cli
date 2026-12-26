import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ReactElement } from "react";

import {
  createStartupProgress,
  type StartupProgressAppProps,
  type StartupProgressDeps,
} from "../../../lib/components/startup-progress";
import {
  ensureUnambiguousCompanion,
  launchAmbiguityDeps,
  launchCommandDeps,
  makeLaunchCommand,
  parseDirectLaunchArgs,
  parseLaunchArgs,
  runLaunchToolCommand,
} from "./shared";
import {
  LaunchPreflightError,
  ToolNotAllowedError,
  WorkingRepoRequiredError,
  type LaunchRequest,
} from "../../../lib/orchestrator/types";

const originalResolveCompanionMatches = launchAmbiguityDeps.resolveCompanionMatches;
const originalResolveMissingCompanions = launchAmbiguityDeps.resolveMissingCompanions;
const originalSelectCompanion = launchAmbiguityDeps.selectCompanion;
const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
const originalRepoId = process.env.MATE_REPO_ID;
const originalRepoPath = process.env.MATE_REPO_PATH;
const originalStdinIsTTY = process.stdin.isTTY;
const originalStdoutIsTTY = process.stdout.isTTY;

beforeEach(() => {
  process.stdout.isTTY = true;
});

afterEach(() => {
  launchAmbiguityDeps.resolveCompanionMatches = originalResolveCompanionMatches;
  launchAmbiguityDeps.resolveMissingCompanions = originalResolveMissingCompanions;
  launchAmbiguityDeps.selectCompanion = originalSelectCompanion;
  if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
  else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  if (originalRepoId === undefined) delete process.env.MATE_REPO_ID;
  else process.env.MATE_REPO_ID = originalRepoId;
  if (originalRepoPath === undefined) delete process.env.MATE_REPO_PATH;
  else process.env.MATE_REPO_PATH = originalRepoPath;
  process.stdin.isTTY = originalStdinIsTTY;
  process.stdout.isTTY = originalStdoutIsTTY;
});

describe("parseLaunchArgs", () => {
  test("parses tool args after the -- separator", () => {
    expect(parseLaunchArgs(["--", "--model", "gpt-5"])).toEqual({
      agentArgs: ["--model", "gpt-5"],
    });
  });

  test("returns empty agent args when no separator is present", () => {
    expect(parseLaunchArgs([])).toEqual({ agentArgs: [] });
  });

  test("consumes --no-git only after the launch separator", () => {
    expect(parseLaunchArgs(["--", "--model", "gpt-5", "--no-git", "--verbose"])).toEqual({
      agentArgs: ["--model", "gpt-5", "--verbose"],
      skipGit: true,
    });
  });

  test("consumes companion and --yes after the separator", () => {
    expect(parseLaunchArgs(["--", "--companion", "--yes"])).toEqual({
      agentArgs: [],
      scope: "companion",
    });
  });

  test("consumes all reserved tokens while preserving agent argument order", () => {
    expect(
      parseLaunchArgs(["--", "--companion", "web", "--yes", "--no-git", "--port", "4096"]),
    ).toEqual({
      agentArgs: ["web", "--port", "4096"],
      scope: "companion",
      skipGit: true,
    });
  });

  test("forwards a seeded first prompt after the reserved tokens", () => {
    expect(
      parseLaunchArgs(["--", "--companion", "--yes", "--agent", "lead", "/mate-show-me acme"]),
    ).toEqual({
      agentArgs: ["--agent", "lead", "/mate-show-me acme"],
      scope: "companion",
    });
    expect(
      parseLaunchArgs(["--", "--companion", "--yes", "--prompt", "Use the skill on acme."]),
    ).toEqual({ agentArgs: ["--prompt", "Use the skill on acme."], scope: "companion" });
  });

  test("does not consume --no-git as a launch option before the separator", () => {
    expect(parseLaunchArgs(["--no-git"])).toBeNull();
    expect(process.exitCode).toBe(1);
  });

  test("returns null for unknown launch options", () => {
    expect(parseLaunchArgs(["--bogus"])).toBeNull();
    expect(process.exitCode).toBe(1);
  });
});

describe("parseDirectLaunchArgs", () => {
  test("passes through top-level launch args without requiring a separator", () => {
    expect(parseDirectLaunchArgs(["--session", "abc123"])).toEqual({
      agentArgs: ["--session", "abc123"],
    });
  });

  test("consumes the bypass token while preserving direct passthrough args", () => {
    expect(parseDirectLaunchArgs(["--model", "gpt-5", "--", "--no-git", "--verbose"])).toEqual({
      agentArgs: ["--model", "gpt-5", "--verbose"],
      skipGit: true,
    });
  });

  test("forwards --no-git when it is not after a separator", () => {
    expect(parseDirectLaunchArgs(["--no-git"])).toEqual({ agentArgs: ["--no-git"] });
  });

  test("forwards --companion before a separator to the agent", () => {
    expect(parseDirectLaunchArgs(["--companion"])).toEqual({ agentArgs: ["--companion"] });
  });

  test("consumes Mate controls after a direct-launch separator", () => {
    expect(
      parseDirectLaunchArgs(["--model", "test", "--", "--companion", "--yes", "--no-git", "web"]),
    ).toEqual({
      agentArgs: ["--model", "test", "web"],
      scope: "companion",
      skipGit: true,
    });
  });
});

describe("runLaunchToolCommand", () => {
  test("hands the terminal over for the sync step without a spinner", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    const renders: StartupProgressAppProps[] = [];
    const render = ((element: ReactElement) => {
      renders.push(element.props as StartupProgressAppProps);
      return {
        rerender: (next: ReactElement) => renders.push(next.props as StartupProgressAppProps),
        unmount: () => {},
      };
    }) as unknown as NonNullable<StartupProgressDeps["render"]>;
    const written: string[] = [];
    const stdout = {
      isTTY: true,
      columns: 80,
      write(chunk: string) {
        written.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const originalCreateProgress = launchCommandDeps.createProgress;

    launchCommandDeps.createLauncher = () => ({
      prepare: async () => {
        written.push("GIT\n");
        return { execute: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
      },
    });
    launchCommandDeps.createProgress = (title) =>
      createStartupProgress(title, { render, stdout, interactive: true });

    try {
      await runLaunchToolCommand("claude", []);
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
      launchCommandDeps.createProgress = originalCreateProgress;
    }

    expect(renders.flatMap((props) => props.steps)).toEqual([]);
    expect(renders.at(-1)?.log.map(({ kind, label }) => [kind, label])).toEqual([
      ["handover", "Syncing mate"],
    ]);
    expect(written.join("").replace(/\u001b\[[0-9;]*m/g, "")).toMatch(/^GIT\n {2}✓ Syncing mate\n/);
  });

  test("passes a two-stream TTY capability and hands over before preparation", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    const events: string[] = [];
    const requests: LaunchRequest[] = [];
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const originalCreateProgress = launchCommandDeps.createProgress;

    launchCommandDeps.createLauncher = () => ({
      prepare: async (request) => {
        events.push("prepare");
        requests.push(request);
        return {
          execute: async () => {
            events.push("execute");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        };
      },
    });
    launchCommandDeps.createProgress = () => ({
      start: () => events.push("progress:start"),
      succeed: () => events.push("progress:succeed"),
      fail: () => events.push("progress:fail"),
      failCurrent: () => events.push("progress:fail-current"),
      step: async (_id, _label, fn) => {
        events.push("progress:step");
        return fn();
      },
      handOver: () => events.push("progress:hand-over"),
      warn: () => events.push("progress:warn"),
      stop: () => events.push("progress:stop"),
    });

    try {
      await runLaunchToolCommand("claude", []);
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
      launchCommandDeps.createProgress = originalCreateProgress;
    }

    expect(requests[0]?.interactiveGit).toBe(true);
    expect(events.slice(0, 3)).toEqual(["progress:hand-over", "prepare", "progress:succeed"]);
    expect(events).not.toContain("progress:start");
    expect(events.indexOf("progress:stop")).toBeLessThan(events.indexOf("execute"));
  });

  test("a prepare-only launch prepares and stops before the agent", async () => {
    const events: string[] = [];
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => {
        events.push("prepare");
        return {
          execute: async () => {
            events.push("execute");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        };
      },
    });
    try {
      await runLaunchToolCommand("claude", [], { prepareOnly: true });
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
    }
    expect(events).toEqual(["prepare"]);
    expect(process.exitCode).toBe(0);
  });

  test("an unlinked folder names the typed command, not `mate launch`", async () => {
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => {
        throw new WorkingRepoRequiredError();
      },
    });
    try {
      const error = await runLaunchToolCommand("claude", [], { prepareOnly: true }).catch(
        (thrown: Error) => thrown,
      );
      expect(error).toBeInstanceOf(WorkingRepoRequiredError);
      expect((error as Error).message).toContain("Run `mate claude` from inside");
      expect((error as Error).message).not.toContain("`mate launch`");
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
    }
  });

  test("a prepared launch shows no progress and repeats no notices", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    const events: string[] = [];
    const requests: LaunchRequest[] = [];
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const originalCreateProgress = launchCommandDeps.createProgress;
    launchCommandDeps.createLauncher = () => ({
      prepare: async (request) => {
        requests.push(request);
        return {
          execute: async () => {
            events.push("execute");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        };
      },
    });
    launchCommandDeps.createProgress = () => {
      events.push("progress");
      throw new Error("a prepared launch has no progress screen");
    };
    try {
      await runLaunchToolCommand("claude", [], { prepared: true });
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
      launchCommandDeps.createProgress = originalCreateProgress;
    }
    expect(events).toEqual(["execute"]);
    expect(requests[0]?.quiet).toBe(true);
  });

  test("uses captured Git mode and blocks launch failures without a two-stream TTY", async () => {
    process.stdin.isTTY = true;
    process.stdout.isTTY = false;
    const requests: LaunchRequest[] = [];
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const originalCreateProgress = launchCommandDeps.createProgress;

    launchCommandDeps.createLauncher = () => ({
      prepare: async (request) => {
        requests.push(request);
        throw new LaunchPreflightError("authentication failed");
      },
    });
    launchCommandDeps.createProgress = () => {
      throw new Error("progress must not render without two TTY streams");
    };

    try {
      await runLaunchToolCommand("claude", []);
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
      launchCommandDeps.createProgress = originalCreateProgress;
    }

    expect(requests[0]?.interactiveGit).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  test("a companion that does not allow pi refuses `mate pi` and starts nothing", async () => {
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const written: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => {
        throw new ToolNotAllowedError("Tool is disallowed by policy: pi");
      },
    });

    try {
      await runLaunchToolCommand("pi", []);
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
      stderr.mockRestore();
    }

    expect(written.join("")).toContain("`pi` is disallowed by active repository policy");
    expect(process.exitCode).toBe(1);
  });

  test("runs without confirmation when stdin is not a TTY", async () => {
    process.stdin.isTTY = false;
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    let executed = false;
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => ({
        execute: async () => {
          executed = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    });

    try {
      await runLaunchToolCommand("opencode", [], {});
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
    }

    expect(executed).toBe(true);
  });

  test("runs a TTY launch without requesting confirmation", async () => {
    process.stdin.isTTY = true;
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    let executed = false;
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => ({
        execute: async () => {
          executed = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    });

    try {
      await runLaunchToolCommand("opencode", [], {});
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
    }

    expect(executed).toBe(true);
  });

  test("passes companion scope from the command parser into the request", async () => {
    const originalCreateLauncher = launchCommandDeps.createLauncher;
    const requests: LaunchRequest[] = [];
    launchCommandDeps.createLauncher = () => ({
      prepare: async (request) => {
        requests.push(request);
        return { execute: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
      },
    });
    try {
      await makeLaunchCommand("opencode")(["--", "--companion"]);
    } finally {
      launchCommandDeps.createLauncher = originalCreateLauncher;
    }

    expect(requests[0]?.scope).toBe("companion");
  });
});

describe("ensureUnambiguousCompanion", () => {
  test("returns true immediately when MATE_ARTIFACT_PATH is already set", async () => {
    process.env.MATE_ARTIFACT_PATH = "/tmp/pinned-companion";
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => {
      throw new Error("should not be called");
    });

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
  });

  test("can reselect when a pinned companion hides multiple matches", async () => {
    process.env.MATE_ARTIFACT_PATH = "/tmp/pinned-companion";
    delete process.env.MATE_REPO_ID;
    process.stdin.isTTY = true;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => [
      { companionPath: "/tmp/companion-a", repositoryId: "from-a" },
      { companionPath: "/tmp/companion-b", repositoryId: "from-b" },
    ]);
    launchAmbiguityDeps.selectCompanion = mock(async () => ({
      companionPath: "/tmp/companion-b",
      repositoryId: "from-b",
    }));

    expect(await ensureUnambiguousCompanion("/tmp/repo", { reselect: true })).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
    expect<string | undefined>(process.env.MATE_REPO_ID).toBe("from-b");
  });

  test("returns true when there is no ambiguity", async () => {
    delete process.env.MATE_ARTIFACT_PATH;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => []);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
  });

  test("prints guidance and returns false outside a TTY when ambiguous", async () => {
    delete process.env.MATE_ARTIFACT_PATH;
    process.stdin.isTTY = false;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => [
      { companionPath: "/tmp/companion-a", repositoryId: "from-a" },
      { companionPath: "/tmp/companion-b", repositoryId: "from-b" },
    ]);

    const reason = await ensureUnambiguousCompanion("/tmp/repo");

    expect(reason).toContain("linked from multiple companions");
    expect(reason).toEndWith("\n  - /tmp/companion-a\n  - /tmp/companion-b");
  });

  test("pins the chosen companion via env vars when the user picks one in a TTY", async () => {
    delete process.env.MATE_ARTIFACT_PATH;
    delete process.env.MATE_REPO_ID;
    process.stdin.isTTY = true;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => [
      { companionPath: "/tmp/companion-a", repositoryId: "from-a" },
      { companionPath: "/tmp/companion-b", repositoryId: "from-b" },
    ]);
    launchAmbiguityDeps.selectCompanion = mock(async () => ({
      companionPath: "/tmp/companion-b",
      repositoryId: "from-b",
    }));

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect<string | undefined>(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
    expect<string | undefined>(process.env.MATE_REPO_ID).toBe("from-b");
  });

  test("preserves the pinned repository id when MATE_ARTIFACT_PATH is already set", async () => {
    process.env.MATE_ARTIFACT_PATH = "/tmp/pinned-companion";
    process.env.MATE_REPO_ID = "already-pinned";
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => {
      throw new Error("should not be called");
    });

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/pinned-companion");
    expect(process.env.MATE_REPO_ID).toBe("already-pinned");
  });

  test("says so when the user cancels the picker", async () => {
    delete process.env.MATE_ARTIFACT_PATH;
    process.stdin.isTTY = true;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => [
      { companionPath: "/tmp/companion-a", repositoryId: "from-a" },
      { companionPath: "/tmp/companion-b", repositoryId: "from-b" },
    ]);
    launchAmbiguityDeps.selectCompanion = mock(async () => null);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBe("Aborted.");
  });
});

describe("ensureUnambiguousCompanion precedence", () => {
  const originalResolveLinkedCompanions = launchAmbiguityDeps.resolveLinkedCompanions;
  const originalResolveProjection = launchAmbiguityDeps.resolveProjection;
  const originalFindRepoLocalLinkedRepository = launchAmbiguityDeps.findRepoLocalLinkedRepository;
  const originalProjectWorkingRepository = launchAmbiguityDeps.projectWorkingRepository;

  const MATCHES = [
    { companionPath: "/tmp/companion-a", repositoryId: "from-a" },
    { companionPath: "/tmp/companion-b", repositoryId: "from-b" },
  ];

  const projecting = (companionPath: string) =>
    mock(() => ({
      repoRoot: "/tmp/repo",
      stamp: "0.0.0",
      version: "0.0.0",
      companionPath,
      repositoryPath: "/tmp/repo",
      repositoryId: "app",
      wrapperBinPath: "/bin",
      reactDoctorBinPath: "/bin",
    }));

  const neverPicks = mock(async () => {
    throw new Error("picker should not run");
  });

  beforeEach(() => {
    delete process.env.MATE_ARTIFACT_PATH;
    delete process.env.MATE_REPO_ID;
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    launchAmbiguityDeps.resolveCompanionMatches = mock(async () => MATCHES);
    launchAmbiguityDeps.resolveProjection = mock(() => null);
    launchAmbiguityDeps.findRepoLocalLinkedRepository = mock(async () => ({
      id: "app",
      path: "/tmp/repo",
    }));
    launchAmbiguityDeps.projectWorkingRepository = mock(async () => ({
      kind: "written" as const,
      projectionRoot: "/tmp/repo/.mate",
      companionPath: "/tmp/companion-b",
    }));
  });

  afterEach(() => {
    launchAmbiguityDeps.resolveLinkedCompanions = originalResolveLinkedCompanions;
    launchAmbiguityDeps.resolveProjection = originalResolveProjection;
    launchAmbiguityDeps.findRepoLocalLinkedRepository = originalFindRepoLocalLinkedRepository;
    launchAmbiguityDeps.projectWorkingRepository = originalProjectWorkingRepository;
  });

  function captureStderr(): { chunks: string[]; restore: () => void } {
    const chunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      chunks.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    return { chunks, restore: () => void (process.stderr.write = originalWrite) };
  }

  test("a projected companion answers ambiguity without prompting", async () => {
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-b");
    launchAmbiguityDeps.selectCompanion = neverPicks;

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
    expect(process.env.MATE_REPO_ID).toBe("from-b");
  });

  test("a projected companion answers ambiguity without a TTY", async () => {
    process.stdin.isTTY = false;
    process.stdout.isTTY = false;
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-a");

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-a");
  });

  test("the launch environment outranks the projection", async () => {
    process.env.MATE_ARTIFACT_PATH = "/tmp/companion-a";
    process.env.MATE_REPO_ID = "from-a";
    launchAmbiguityDeps.resolveProjection = mock(() => {
      throw new Error("projection should not be read");
    });

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-a");
  });

  test("a projected companion that no longer links the repo falls through to the picker", async () => {
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-gone");
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
  });

  test("ignoreProjection asks again even when an answer is recorded", async () => {
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-a");
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(
      await ensureUnambiguousCompanion("/tmp/repo", { ignoreProjection: true }),
    ).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
  });

  test("reselect ignores the projection too", async () => {
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-a");
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(await ensureUnambiguousCompanion("/tmp/repo", { reselect: true })).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
  });

  test("the picker's answer is recorded at the Projection Root", async () => {
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(launchAmbiguityDeps.projectWorkingRepository).toHaveBeenCalledWith("/tmp/companion-b", {
      id: "app",
      path: "/tmp/repo",
    });
  });

  test("a companion-scoped picker pins without recording", async () => {
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(
      await ensureUnambiguousCompanion("/tmp/repo", { persistSelection: false }),
    ).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
    expect(launchAmbiguityDeps.projectWorkingRepository).not.toHaveBeenCalled();
  });

  test("an unlinked working repo records nothing", async () => {
    launchAmbiguityDeps.findRepoLocalLinkedRepository = mock(async () => null);
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(launchAmbiguityDeps.projectWorkingRepository).not.toHaveBeenCalled();
  });

  test("a failed recording does not fail the command", async () => {
    launchAmbiguityDeps.projectWorkingRepository = mock(async () => ({
      kind: "failed" as const,
      error: new Error("read-only"),
    }));
    launchAmbiguityDeps.selectCompanion = mock(async () => MATCHES[1]!);

    expect(await ensureUnambiguousCompanion("/tmp/repo")).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
  });

  test("cancelling the picker records nothing and leaves the answer unset", async () => {
    launchAmbiguityDeps.resolveProjection = projecting("/tmp/companion-a");
    launchAmbiguityDeps.selectCompanion = mock(async () => null);

    expect(await ensureUnambiguousCompanion("/tmp/repo", { ignoreProjection: true })).toBeString();

    expect(launchAmbiguityDeps.projectWorkingRepository).not.toHaveBeenCalled();
    expect(process.env.MATE_ARTIFACT_PATH).toBeUndefined();
  });

  test("an explicit companion outranks the launch environment", async () => {
    process.env.MATE_ARTIFACT_PATH = "/tmp/companion-a";
    process.env.MATE_REPO_ID = "from-a";
    launchAmbiguityDeps.resolveLinkedCompanions = mock(async () => MATCHES);
    launchAmbiguityDeps.selectCompanion = neverPicks;

    expect(
      await ensureUnambiguousCompanion("/tmp/repo", { companion: "/tmp/companion-b" }),
    ).toBeUndefined();
    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
    expect(process.env.MATE_REPO_ID).toBe("from-b");
  });

  test("an explicit companion is checked against the session's Working Repository", async () => {
    const repo = path.resolve("/tmp/repo");
    const otherRepo = path.resolve("/tmp/other-repo");
    launchAmbiguityDeps.resolveLinkedCompanions = mock(async (cwd: string) => {
      if (cwd === repo) return MATCHES;
      if (cwd === otherRepo) return [{ companionPath: "/tmp/companion-c", repositoryId: "c" }];
      return [];
    });
    const explicit = { companion: "/tmp/companion-b", sessionRepository: true };
    delete process.env.MATE_REPO_PATH;
    expect(await ensureUnambiguousCompanion("/tmp/companion-b", explicit)).toBeString();

    process.env.MATE_REPO_PATH = repo;
    expect(
      await ensureUnambiguousCompanion("/tmp/companion-b", { companion: "/tmp/companion-b" }),
    ).toBeString();
    expect(await ensureUnambiguousCompanion("/tmp/companion-b", explicit)).toBeUndefined();
    expect(
      await ensureUnambiguousCompanion(otherRepo, {
        companion: "/tmp/companion-c",
        sessionRepository: true,
      }),
    ).toBeString();
    expect(await ensureUnambiguousCompanion(otherRepo, explicit)).toBeUndefined();

    expect(process.env.MATE_ARTIFACT_PATH).toBe("/tmp/companion-b");
  });

  test("an explicit companion that does not link the repo fails, listing the linked set", async () => {
    launchAmbiguityDeps.resolveLinkedCompanions = mock(async () => MATCHES);

    const reason = await ensureUnambiguousCompanion("/tmp/repo", {
      companion: "/tmp/companion-gone",
    });

    expect(reason).toContain("does not link this working repo");
    expect(reason).toContain("/tmp/companion-a");
    expect(reason).toContain("/tmp/companion-b");
    expect(process.env.MATE_ARTIFACT_PATH).toBeUndefined();
  });

  test("an explicit companion whose linked folder is missing is named as missing", async () => {
    const gone = path.resolve("/tmp/companion-gone");
    launchAmbiguityDeps.resolveLinkedCompanions = mock(async () => MATCHES);
    launchAmbiguityDeps.resolveMissingCompanions = mock(async () => [gone]);

    const reason = await ensureUnambiguousCompanion("/tmp/repo", {
      companion: gone,
    });

    expect(reason).toStartWith("companion folder not found: /tmp/companion-gone");
    expect(process.env.MATE_ARTIFACT_PATH).toBeUndefined();
  });

  test("the non-TTY guidance names wrap alongside the env override", async () => {
    process.stdin.isTTY = false;
    process.stdout.isTTY = false;

    const reason = await ensureUnambiguousCompanion("/tmp/repo");

    expect(reason).toContain("wrap --companion");
    expect(reason).toContain("MATE_ARTIFACT_PATH");
  });
});

describe("the sandbox warning of a pi launch", () => {
  async function launch(
    tool: "pi" | "claude",
    behavior: { prepareThrows?: boolean; warningThrows?: boolean } = {},
  ) {
    const original = { ...launchCommandDeps };
    const events: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      events.push(`stderr:${chunk.trim()}`);
      return true;
    }) as never);
    launchCommandDeps.createLauncher = () => ({
      prepare: async () => {
        if (behavior.prepareThrows) throw new Error("prepare failed");
        return {
          execute: async () => {
            events.push("execute");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        };
      },
    });
    launchCommandDeps.sandboxWarning = async () => {
      if (behavior.warningThrows) throw new Error("check failed");
      return "blocked: ~/.mate";
    };
    try {
      await runLaunchToolCommand(tool, []).catch((error: Error) => {
        events.push(`threw:${error.message}`);
      });
    } finally {
      stderr.mockRestore();
      Object.assign(launchCommandDeps, original);
    }
    return events;
  }

  test("is printed before pi starts, and never stops the launch", async () => {
    expect((await launch("pi")).filter((e) => e !== "")).toEqual([
      "stderr:blocked: ~/.mate",
      "execute",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("is printed even when prepare throws", async () => {
    expect(await launch("pi", { prepareThrows: true })).toEqual([
      "stderr:blocked: ~/.mate",
      "threw:prepare failed",
    ]);
  });

  test("a failing check never blocks the launch", async () => {
    expect((await launch("pi", { warningThrows: true })).filter((e) => e !== "")).toEqual([
      "execute",
    ]);
  });

  test("is not checked for the other agents", async () => {
    expect(await launch("claude")).toEqual(["execute"]);
  });
});
