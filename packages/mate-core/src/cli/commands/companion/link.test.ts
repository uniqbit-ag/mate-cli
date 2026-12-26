import { CommandFailure, reportCommandFailure } from "../../command-failure";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";

import {
  companionLinkCommandDeps,
  runCompanionLinkCommand,
  runCompanionLinkCommandWithDeps,
} from "./link";
import type { CompanionLinkWizardOptions } from "../../companion-link-wizard";
import type { LinkedRepository } from "../../../lib/orchestrator/types";
import { FRAMEWORK_NAME } from "../../../framework";
import * as editor from "../../../lib/orchestrator/editor";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import {
  RepoLocalRegistryStore,
  writeRepoLocalFrameworkConfig,
} from "../../../lib/orchestrator/repo-local-store";
import {
  CompanionResolver,
  companionRootedStore,
  readCompanionRegistry,
} from "../../../lib/orchestrator/repository-link";
import { repoLocalRegistryPath } from "../../../runtime/repo-local";
import { createStartupProgress } from "../../../lib/components/startup-progress";
import { channels } from "../../print";
import { runSetupFlowAtPath } from "../setup";

function plainProgress() {
  const lines: string[] = [];
  const stdout = {
    isTTY: false,
    write(chunk: string) {
      lines.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { lines, create: (title: string) => createStartupProgress(title, { stdout }) };
}

async function settled(fn: () => Promise<unknown>): Promise<{ error: unknown }> {
  try {
    await fn();
    return { error: null };
  } catch (error) {
    reportCommandFailure(error);
    return { error };
  }
}

function mockClone(opts: { status: number; stderr?: string; stdout?: string }) {
  return mock(async (_url: string, _destination: string) => ({
    status: opts.status,
    stderr: opts.stderr ?? "",
    stdout: opts.stdout ?? "",
  }));
}

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function runLinkWithShadowScan(
  findShadowedRegistries: () => Promise<string[]>,
): Promise<{ logs: string[]; errors: string[] }> {
  const originalIsTTY = process.stdin.isTTY;
  const originalLog = console.log;
  const originalError = channels.err;
  const logs: string[] = [];
  const errors: string[] = [];
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  console.log = (msg?: unknown) => logs.push(String(msg ?? ""));
  channels.err = (msg?: unknown) => errors.push(String(msg ?? ""));

  try {
    await runCompanionLinkCommandWithDeps([], {
      selectCompanionLinkInputs: async () => ({
        source: "existing",
        companionPaths: [path.join(process.env.HOME!, ".mate", "companions", "test-companion")],
      }),
      ownCompanionLinks: async () => [],
      detectCompanionFolders: async () => [],
      listCompanions: async () => [],
      stat: async () => ({ isDirectory: () => true }),
      localRootKind: async () => "companion",
      inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
      installCompanion: async () => {},
      registerRepository: async (repository) => repository,
      registerCompanion: async () => {},
      findDescendantRepoLocalRegistries: findShadowedRegistries,
    });
  } finally {
    Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    console.log = originalLog;
    channels.err = originalError;
  }

  return { logs, errors };
}

describe("runCompanionLinkCommand", () => {
  test("delegates to runCompanionLinkCommandWithDeps via the exported wrapper", async () => {
    const original = companionLinkCommandDeps.runCompanionLinkCommandWithDeps;
    const wrapperMock = mock(async () => {});
    companionLinkCommandDeps.runCompanionLinkCommandWithDeps = wrapperMock;

    try {
      await runCompanionLinkCommand([]);
    } finally {
      companionLinkCommandDeps.runCompanionLinkCommandWithDeps = original;
    }

    expect(wrapperMock).toHaveBeenCalledWith([]);
  });
});

describe("runCompanionLinkCommandWithDeps", () => {
  test("prints no warning when no descendant links are found", async () => {
    const { logs, errors } = await runLinkWithShadowScan(async () => []);

    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Successfully linked companion");
  });

  test("warns with every descendant link while still reporting success", async () => {
    const shadowedPaths = ["/workspace/working-a", "/workspace/nested/working-b"];
    const { logs, errors } = await runLinkWithShadowScan(async () => shadowedPaths);

    expect(errors.join("\n")).toContain("existing companion links will shadow this new link");
    for (const shadowedPath of shadowedPaths) {
      expect(errors.join("\n")).toContain(shadowedPath);
    }
    expect(errors.join("\n")).toContain(
      "mate commands run from inside these directories will keep resolving to their existing link",
    );
    expect(logs.join("\n")).toContain("Successfully linked companion");
  });

  test("names the file to delete for a direct child, and none for a deeper checkout", async () => {
    const cwd = path.resolve(process.cwd());
    const child = path.join(cwd, "web");
    const grandchild = path.join(cwd, "tools", "cli");
    const { errors } = await runLinkWithShadowScan(async () => [child, grandchild]);
    const text = errors.join("\n");

    expect(text).toContain(path.join(child, ".mate", "config", "registry.yaml"));
    expect(text).toContain(grandchild);
    expect(text).not.toContain(path.join(grandchild, ".mate", "config", "registry.yaml"));
  });

  test("continues successfully when the descendant scan fails", async () => {
    const { logs, errors } = await runLinkWithShadowScan(async () => {
      throw new Error("scan failed");
    });

    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("Successfully linked companion");
  });

  test("clones git-backed companions, bootstraps setup, registers source provenance, and injects the workspace", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => logs.push(String(msg ?? ""));

    const registerRepository = mock(async (repository: LinkedRepository) => repository);
    const runSetup = mock(async () => {});
    const installCompanion = mock(async () => {});
    const clone = mockClone({ status: 0 });
    const progress = plainProgress();

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "git",
          gitUrl: "https://github.com/user/test-companion.git",
        }),
        extractRepoName: () => "test-companion",
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        stat: async () => {
          throw new Error("ENOENT");
        },
        mkdir: async () => {},
        cloneCompanion: clone,
        inspectSetupPreflight: async () => ({ kind: "unrecognized" }),
        runSetupFlowAtPath: runSetup,
        installCompanion,
        registerRepository,
        registerCompanion: async () => {},
        createProgress: progress.create,
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      console.log = originalLog;
    }

    const expectedCompanionPath = path.join(
      path.join(process.env.HOME!, ".mate", "companions"),
      "test-companion",
    );
    expect(progress.lines).toEqual([
      "mate · Linking companion\n",
      "  Cloning companion\n",
      "  ✓ Cloning companion\n",
    ]);
    expect(clone).toHaveBeenCalledWith(
      "https://github.com/user/test-companion.git",
      expectedCompanionPath,
    );
    expect(runSetup).toHaveBeenCalledWith(expectedCompanionPath);
    expect(installCompanion).toHaveBeenCalledWith(expectedCompanionPath);
    expect(registerRepository).toHaveBeenCalledWith(
      expect.objectContaining({
        id: path.basename(process.cwd()),
        path: path.resolve(process.cwd()),
      }),
      {
        companionPath: expectedCompanionPath,
        companionSource: "git",
      },
    );
    expect(logs.join("\n")).toContain("→ mate companion open   open the workspace in your editor");
  });

  test("uses the repository name from an explicit ssh URL", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const originalLog = console.log;
    console.log = () => {};

    const clone = mockClone({ status: 0 });

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "git",
          gitUrl: "ssh://git@git.example.test:22222/example-org/example-group/acme-companion.git",
        }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        stat: async () => {
          throw new Error("ENOENT");
        },
        mkdir: async () => {},
        cloneCompanion: clone,
        inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
        localRootKind: async () => "companion",
        installCompanion: async () => {},
        registerRepository: async (repository) => repository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      console.log = originalLog;
    }

    const expectedCompanionPath = path.join(
      path.join(process.env.HOME!, ".mate", "companions"),
      "acme-companion",
    );
    expect(clone).toHaveBeenCalledWith(
      "ssh://git@git.example.test:22222/example-org/example-group/acme-companion.git",
      expectedCompanionPath,
    );
  });

  test.each([
    ["with settings", "companion", 0],
    ["without settings, after setup,", null, 1],
  ] as const)(
    "reuses an existing git companion directory %s instead of recloning",
    async (_name, kind, setups) => {
      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

      const logs: string[] = [];
      const originalLog = console.log;
      console.log = (msg?: unknown) => logs.push(String(msg ?? ""));

      const registerRepository = mock(async (repository: LinkedRepository) => repository);
      const runSetup = mock(async () => {});
      const clone = mockClone({ status: 0 });

      try {
        await runCompanionLinkCommandWithDeps([], {
          selectCompanionLinkInputs: async () => ({
            source: "git",
            gitUrl: "https://github.com/user/test-companion.git",
          }),
          extractRepoName: () => "test-companion",
          ownCompanionLinks: async () => [],
          detectCompanionFolders: async () => [],
          stat: async (candidatePath: string) => ({
            isDirectory: () =>
              candidatePath.endsWith(path.join(".mate", "companions", "test-companion")),
          }),
          mkdir: async () => {},
          readOrigin: () => "git@github.com:user/test-companion.git",
          cloneCompanion: clone,
          inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
          localRootKind: async () => kind,
          runSetupFlowAtPath: runSetup,
          installCompanion: async () => {},
          registerRepository,
          registerCompanion: async () => {},
        });
      } finally {
        Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
        console.log = originalLog;
      }

      const expectedCompanionPath = path.join(
        path.join(process.env.HOME!, ".mate", "companions"),
        "test-companion",
      );
      expect(clone).not.toHaveBeenCalled();
      expect(runSetup).toHaveBeenCalledTimes(setups);
      expect(registerRepository).toHaveBeenCalledWith(
        expect.objectContaining({ path: path.resolve(process.cwd()) }),
        {
          companionPath: expectedCompanionPath,
          companionSource: "git",
        },
      );
      expect(logs.join("\n")).toContain(`Companion  ${expectedCompanionPath}`);
    },
  );

  test("reports a failed clone and registers nothing", async () => {
    const progress = plainProgress();
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const originalStderrWrite = process.stderr.write;
    const stderr: string[] = [];
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const registerRepository = mock(async (repository: LinkedRepository) => repository);

    try {
      const { error } = await settled(() =>
        runCompanionLinkCommandWithDeps([], {
          selectCompanionLinkInputs: async () => ({
            source: "git",
            gitUrl: "https://example.test/acme/acme-companion.git",
          }),
          ownCompanionLinks: async () => [],
          detectCompanionFolders: async () => [],
          stat: async () => {
            throw new Error("ENOENT");
          },
          mkdir: async () => {},
          cloneCompanion: mockClone({ status: 128, stderr: "fatal: repository not found" }),
          registerRepository,
          registerCompanion: async () => {},
          createProgress: progress.create,
        }),
      );
      expect(error).toBeInstanceOf(CommandFailure);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      process.stderr.write = originalStderrWrite;
    }

    expect(progress.lines).toEqual([
      "mate · Linking companion\n",
      "  Cloning companion\n",
      "  ✗ Cloning companion failed\n",
    ]);
    expect(stderr.join("")).toContain("failed to clone companion repository");
    expect(stderr.join("")).toContain("repository not found");
    expect(registerRepository).not.toHaveBeenCalled();
  });

  test("links an existing companion and succeeds without touching the editor", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => logs.push(String(msg ?? ""));

    const localCompanionPath = path.join(
      process.env.HOME!,
      ".mate",
      "companions",
      "local-companion",
    );
    const clone = mockClone({ status: 0 });
    const runSetup = mock(async () => {});
    let selectedOptions: CompanionLinkWizardOptions | undefined;

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async (options) => {
          selectedOptions = options;
          return {
            source: "existing",
            companionPaths: [localCompanionPath],
          };
        },
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [localCompanionPath],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        cloneCompanion: clone,
        inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
        runSetupFlowAtPath: runSetup,
        installCompanion: async () => {},
        registerRepository: async (repository) => repository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      console.log = originalLog;
    }

    expect(clone).not.toHaveBeenCalled();
    expect(runSetup).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain(`Companion  ${path.resolve(localCompanionPath)}`);
    expect(logs.join("\n")).toContain("Source     git");
    expect(logs.join("\n")).toContain("→ mate companion open   open the workspace in your editor");
    expect(selectedOptions?.existingCompanions).toEqual([
      { path: path.resolve(localCompanionPath), registered: true },
    ]);
  });

  test.each([
    [
      "names the first allowed agent in launch order",
      "allowedAgents:\n  - opencode\n  - claude\n",
      "claude",
    ],
    ["names no agent when the companion allows none", "allowedAgents: []\n", undefined],
  ])("%s", async (_, policy, agent) => {
    const companionPath = await makeTempDir("mate-link-agent-tip-");
    await fs.mkdir(path.join(companionPath, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companionPath, ".mate", "config", "framework.yaml"),
      `type: companion\n${policy}`,
    );
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => logs.push(String(msg ?? ""));
    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [companionPath],
        }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [companionPath],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        cloneCompanion: mockClone({ status: 0 }),
        inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
        runSetupFlowAtPath: async () => {},
        installCompanion: async () => {},
        registerRepository: async (repository) => repository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      console.log = originalLog;
    }

    const output = logs.join("\n");
    if (agent)
      expect(output).toMatch(new RegExp(`→ mate ${agent} +start a session with the companion`));
    else expect(output).not.toContain("start a session");
    expect(output).toContain("→ mate companion open");
  });

  test("allows linking another companion when the working repo is already linked", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const companionsDir = path.join(process.env.HOME!, ".mate", "companions");
    const firstCompanionPath = path.join(companionsDir, "first-companion");
    const secondCompanionPath = path.join(companionsDir, "second-companion");
    const registerRepository = mock(async (repository: LinkedRepository) => repository);
    const registerCompanion = mock(async () => {});

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async (options) => {
          expect(options.existingCompanions?.map((companion) => companion.path)).toContain(
            path.resolve(firstCompanionPath),
          );
          return {
            source: "existing",
            companionPaths: [secondCompanionPath],
            replace: false,
          };
        },
        ownCompanionLinks: async () => [firstCompanionPath],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [firstCompanionPath, secondCompanionPath],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
        registerRepository,
        registerCompanion,
        installCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    }

    expect(registerRepository).toHaveBeenCalledWith(
      expect.objectContaining({ path: path.resolve(process.cwd()) }),
      {
        companionPath: path.resolve(secondCompanionPath),
        companionSource: "git",
      },
    );
    expect(registerCompanion).toHaveBeenCalledWith(path.resolve(secondCompanionPath));
  });

  test("links a local companion outside the managed companions directory", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const localCompanionPath = path.join(os.tmpdir(), "mate-companion-from-local-path");
    const registerRepository = mock(async (repository: LinkedRepository) => repository);

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async (options) => {
          expect(options.existingCompanions).toEqual([]);
          return {
            source: "local",
            localPath: localCompanionPath,
          };
        },
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        installCompanion: async () => {},
        registerRepository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    }

    expect(registerRepository).toHaveBeenCalledWith(
      expect.objectContaining({ path: path.resolve(process.cwd()) }),
      {
        companionPath: path.resolve(localCompanionPath),
        companionSource: "local",
      },
    );
  });

  test("expands a leading ~ in a typed local path to the home folder", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const registerRepository = mock(async (repository: LinkedRepository) => repository);

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({ source: "local", localPath: "~/acme-companion" }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        installCompanion: async () => {},
        registerRepository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    }

    expect(registerRepository).toHaveBeenCalledWith(expect.anything(), {
      companionPath: path.join(os.homedir(), "acme-companion"),
      companionSource: "local",
    });
  });

  test("never touches the editor, even inside a VS Code or Cursor session", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const localCompanionPath = path.join(
      process.env.HOME!,
      ".mate",
      "companions",
      "local-companion",
    );

    const detectInvokingEditorCli = spyOn(editor, "detectInvokingEditorCli").mockReturnValue(
      "cursor",
    );
    const openEditorWorkspace = spyOn(editor, "openEditorWorkspace");
    const originalTermProgram = process.env.TERM_PROGRAM;
    process.env.TERM_PROGRAM = "cursor";

    try {
      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [localCompanionPath],
        }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        stat: async () => ({ isDirectory: () => true }),
        localRootKind: async () => "companion",
        inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
        runSetupFlowAtPath: mock(async () => {}),
        installCompanion: async () => {},
        registerRepository: async (repository) => repository,
        registerCompanion: async () => {},
      });
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      process.env.TERM_PROGRAM = originalTermProgram;
    }

    expect(detectInvokingEditorCli).not.toHaveBeenCalled();
    expect(openEditorWorkspace).not.toHaveBeenCalled();
  });

  test("writes both the repo-local pointer and the companion-side registry entry", async () => {
    const originalIsTTY = process.stdin.isTTY;
    const originalCwd = process.cwd();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const root = await makeTempDir("mate-companion-link-");
    const companionPath = path.join(root, "companion");
    const workingPath = path.join(root, "working");

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg?: unknown) => logs.push(String(msg ?? ""));

    try {
      await fs.mkdir(path.join(companionPath, `.${FRAMEWORK_NAME}`, "config"), {
        recursive: true,
      });
      await fs.mkdir(workingPath, { recursive: true });
      await fs.writeFile(
        path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
        "type: companion\nallowedAgents:\n  - claude\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml"),
        "repos: []\n",
        "utf8",
      );
      process.chdir(workingPath);

      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [companionPath],
        }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        registerCompanion: async () => {},
        installCompanion: async () => {},
      });
      const workspaceRegistry = await fs.readFile(
        path.join(workingPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml"),
        "utf8",
      );
      const workspaceFramework = await fs.readFile(
        path.join(workingPath, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
        "utf8",
      );
      const companionRegistry = await fs.readFile(
        path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml"),
        "utf8",
      );
      const resolvedWorkingPath = process.cwd();

      expect(workspaceRegistry).toContain("repository:");
      expect(workspaceRegistry).toContain("id: working");
      expect(workspaceRegistry).toContain(`path: ${resolvedWorkingPath}`);
      expect(workspaceRegistry).toContain(`- path: ${companionPath}`);
      expect(workspaceFramework).toContain("type: working");
      expect(companionRegistry).toContain("id: working");
      expect(companionRegistry).toContain(`path: ${resolvedWorkingPath}`);
      expect(logs.join("\n")).toContain(`Companion  ${companionPath}`);
    } finally {
      process.chdir(originalCwd);
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      console.log = originalLog;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("creates the companion-side registry when linking a companion that has never had one", async () => {
    const originalIsTTY = process.stdin.isTTY;
    const originalCwd = process.cwd();
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

    const root = await makeTempDir("mate-companion-link-fresh-");
    const companionPath = path.join(root, "companion");
    const workingPath = path.join(root, "working");

    try {
      await fs.mkdir(path.join(companionPath, `.${FRAMEWORK_NAME}`, "config"), {
        recursive: true,
      });
      await fs.mkdir(workingPath, { recursive: true });
      await fs.writeFile(
        path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
        "type: companion\nallowedAgents:\n  - claude\n",
        "utf8",
      );
      process.chdir(workingPath);

      await runCompanionLinkCommandWithDeps([], {
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [companionPath],
        }),
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        registerCompanion: async () => {},
        installCompanion: async () => {},
      });

      const companionRegistry = await fs.readFile(
        path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml"),
        "utf8",
      );
      const resolvedWorkingPath = process.cwd();

      expect(companionRegistry).toContain("id: working");
      expect(companionRegistry).toContain(`path: ${resolvedWorkingPath}`);
    } finally {
      process.chdir(originalCwd);
      Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("fails without a TTY", async () => {
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });

    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(chunk);
      return true;
    }) as typeof process.stderr.write;

    const { error } = await settled(() => runCompanionLinkCommandWithDeps([]));

    Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    process.stderr.write = originalWrite;

    expect(error).toBeInstanceOf(CommandFailure);
    expect(stderrChunks.join("")).toContain("pass --companion <path> --yes");
  });
});

type LinkDeps = NonNullable<Parameters<typeof runCompanionLinkCommandWithDeps>[1]>;

async function runLinkIn(cwd: string | null, deps: LinkDeps) {
  const originalIsTTY = process.stdin.isTTY;
  const originalCwd = process.cwd();
  const originalLog = console.log;
  const originalError = channels.err;
  const originalStderrWrite = process.stderr.write;
  const logs: string[] = [];
  const errors: string[] = [];
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  console.log = (msg?: unknown) => logs.push(String(msg ?? ""));
  channels.err = (msg?: unknown) => errors.push(String(msg ?? ""));
  process.stderr.write = ((chunk: string) => {
    errors.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  if (cwd) process.chdir(cwd);
  try {
    const { error } = await settled(() => runCompanionLinkCommandWithDeps([], deps));
    return { logs, errors, error };
  } finally {
    process.chdir(originalCwd);
    Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    console.log = originalLog;
    channels.err = originalError;
    process.stderr.write = originalStderrWrite;
  }
}

const directoryStat = (directories: string[]) => async (candidate: string) => {
  if (!directories.includes(candidate)) throw new Error("ENOENT");
  return { isDirectory: () => true };
};

async function writeCompanion(companionPath: string, repos: string[] = []): Promise<void> {
  const configDir = path.join(companionPath, `.${FRAMEWORK_NAME}`, "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "framework.yaml"), "type: companion\n", "utf8");
  const entries = repos.map((repo) => `  - id: working\n    path: ${repo}\n`).join("");
  await fs.writeFile(
    path.join(configDir, "registry.yaml"),
    repos.length ? `repos:\n${entries}` : "repos: []\n",
    "utf8",
  );
}

async function linkedToOldCompanion() {
  const root = await fs.realpath(await makeTempDir("mate-companion-relink-"));
  const working = path.join(root, "working");
  const oldCompanion = path.join(root, "old-companion");
  const newCompanion = path.join(root, "new-companion");
  await fs.mkdir(working, { recursive: true });
  await writeCompanion(oldCompanion, [working]);
  await writeCompanion(newCompanion);
  await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).save({
    repository: { id: "working", path: working },
    companions: [{ path: oldCompanion, repositoryId: "working", source: "local" }],
  });
  return { root, working, oldCompanion, newCompanion };
}

const quietLinkDeps: LinkDeps = {
  ownCompanionLinks: async () => [],
  listCompanions: async () => [],
  detectCompanionFolders: async () => [],
  inspectSetupPreflight: async () => ({ kind: "existing-companion" }),
  installCompanion: async () => {},
  registerCompanion: async () => {},
};

describe("companion link choice", () => {
  test("offers every registered companion that still exists, wherever it lives", async () => {
    let offered: CompanionLinkWizardOptions["existingCompanions"];
    await runLinkIn(null, {
      ...quietLinkDeps,
      listCompanions: async () => [
        path.resolve("/work/acme-companion"),
        path.resolve("/work/gone-companion"),
      ],
      stat: directoryStat([path.resolve("/work/acme-companion")]),
      selectCompanionLinkInputs: async (options) => {
        offered = options.existingCompanions;
        return null;
      },
    });

    expect(offered).toEqual([{ path: path.resolve("/work/acme-companion"), registered: true }]);
  });

  test("offers an unregistered companion next to the working repositories and registers it when chosen", async () => {
    const root = await fs.realpath(await makeTempDir("mate-companion-detect-"));
    const work = path.join(root, "work");
    const companion = path.join(work, "acme-companion");
    try {
      await writeCompanion(companion);
      await writeRepoLocalFrameworkConfig(path.join(work, "acme-app"));
      const registerCompanion = mock(async () => {});
      const registerRepository = mock(async (repository: LinkedRepository) => repository);
      let offered: CompanionLinkWizardOptions["existingCompanions"];

      await runLinkIn(work, {
        ...quietLinkDeps,
        detectCompanionFolders: undefined,
        ownCompanionLinks: async () => [],
        registerCompanion,
        registerRepository,
        selectCompanionLinkInputs: async (options) => {
          offered = options.existingCompanions;
          return { source: "existing", companionPaths: [companion] };
        },
      });

      expect(offered).toEqual([{ path: companion, registered: false }]);
      expect(registerCompanion).toHaveBeenCalledWith(companion);
      expect(registerRepository).toHaveBeenCalledWith(expect.objectContaining({ path: work }), {
        companionPath: companion,
        companionSource: "local",
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("links a clone already on the machine instead of cloning the URL", async () => {
    const clone = mockClone({ status: 0 });
    const registerRepository = mock(async (repository: LinkedRepository) => repository);
    const url = "https://example.com/acme/acme-companion.git";

    await runLinkIn(null, {
      ...quietLinkDeps,
      localRootKind: async () => "companion",
      detectCompanionFolders: async () => [path.resolve("/work/acme-companion")],
      stat: directoryStat([path.resolve("/work/acme-companion")]),
      readOrigin: () => "git@example.com:acme/acme-companion.git",
      cloneCompanion: clone,
      registerRepository,
      selectCompanionLinkInputs: async (options) => {
        expect(options.clonesOf?.(url)).toEqual([path.resolve("/work/acme-companion")]);
        expect(options.clonesOf?.("https://example.com/acme/other.git")).toEqual([]);
        return { source: "git", gitUrl: url, clonePath: path.resolve("/work/acme-companion") };
      },
    });

    expect(clone).not.toHaveBeenCalled();
    expect(registerRepository).toHaveBeenCalledWith(expect.anything(), {
      companionPath: path.resolve("/work/acme-companion"),
      companionSource: "local",
    });
  });

  test("refuses a managed companion folder that holds another repository, before any write", async () => {
    const managed = path.join(process.env.HOME!, ".mate", "companions", "acme-companion");
    const registerRepository = mock(async (repository: LinkedRepository) => repository);
    const registerCompanion = mock(async () => {});
    const url = "https://example.com/acme/acme-companion.git";

    const { errors, error } = await runLinkIn(null, {
      ...quietLinkDeps,
      stat: directoryStat([managed]),
      readOrigin: () => "https://example.com/other/acme-companion.git",
      cloneCompanion: mockClone({ status: 0 }),
      registerRepository,
      registerCompanion,
      selectCompanionLinkInputs: async () => ({ source: "git", gitUrl: url }),
    });

    expect(error).toBeInstanceOf(CommandFailure);
    const message = errors.join("");
    expect(message).toContain(managed);
    expect(message).toContain("https://example.com/other/acme-companion.git");
    expect(message).toContain(url);
    expect(registerRepository).not.toHaveBeenCalled();
    expect(registerCompanion).not.toHaveBeenCalled();
  });

  test("Replace leaves only the chosen companion linked", async () => {
    const { root, working, oldCompanion, newCompanion } = await linkedToOldCompanion();
    try {
      await runLinkIn(working, {
        ...quietLinkDeps,
        ownCompanionLinks: undefined,
        selectCompanionLinkInputs: async (options) => {
          expect(
            options.replacedBy?.({ source: "existing", companionPaths: [oldCompanion] }),
          ).toEqual([]);
          return { source: "existing", companionPaths: [newCompanion], replace: true };
        },
      });

      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([newCompanion]);
      expect((await readCompanionRegistry(oldCompanion)).repos).toEqual([]);
      const resolution = await new CompanionResolver(
        new GlobalConfigStore(),
      ).resolveWithDiagnostics(working, { write: false });
      expect(resolution.match?.companionPath).toBe(newCompanion);
      expect(resolution.ambiguousMatches).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("offers to replace a missing companion when the live one is linked again", async () => {
    const { root, working, oldCompanion, newCompanion } = await linkedToOldCompanion();
    try {
      await companionRootedStore(newCompanion).registerRepository({ id: "work", path: working });
      await fs.rm(oldCompanion, { recursive: true });
      const { errors } = await runLinkIn(working, {
        ...quietLinkDeps,
        ownCompanionLinks: undefined,
        selectCompanionLinkInputs: async (options) => {
          expect(
            options.replacedBy?.({ source: "existing", companionPaths: [newCompanion] }),
          ).toEqual([oldCompanion]);
          return { source: "existing", companionPaths: [newCompanion], replace: true };
        },
      });

      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([newCompanion]);
      expect(await fs.stat(oldCompanion).catch(() => null)).toBeNull();
      expect(errors.join("\n")).not.toContain(oldCompanion);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("does not offer Replace for a link inherited from an ancestor folder", async () => {
    const { root, working, newCompanion } = await linkedToOldCompanion();
    const subfolder = path.join(working, "packages", "sub");
    try {
      await fs.mkdir(subfolder, { recursive: true });
      let replaced: string[] | undefined;
      await runLinkIn(subfolder, {
        ...quietLinkDeps,
        ownCompanionLinks: undefined,
        selectCompanionLinkInputs: async (options) => {
          replaced = options.replacedBy?.({ source: "existing", companionPaths: [newCompanion] });
          return null;
        },
      });

      expect(replaced).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("keeps the old link when the new link fails after Replace", async () => {
    const { root, working, oldCompanion, newCompanion } = await linkedToOldCompanion();
    try {
      const { error } = await runLinkIn(working, {
        ...quietLinkDeps,
        ownCompanionLinks: undefined,
        registerRepository: async () => {
          throw new Error("another mate process is still writing registry.yaml; try again.");
        },
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [newCompanion],
          replace: true,
        }),
      });

      expect(String(error)).toContain("try again");
      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([oldCompanion]);
      expect((await readCompanionRegistry(oldCompanion)).repos.map((repo) => repo.path)).toEqual([
        working,
      ]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("Keep both keeps the current companion linked", async () => {
    const { root, working, oldCompanion, newCompanion } = await linkedToOldCompanion();
    try {
      await runLinkIn(working, {
        ...quietLinkDeps,
        ownCompanionLinks: undefined,
        selectCompanionLinkInputs: async () => ({
          source: "existing",
          companionPaths: [newCompanion],
          replace: false,
        }),
      });

      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([oldCompanion, newCompanion]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("completes a Replace with a warning when the old companion's registry cannot be written", async () => {
    const removeRepoLocalPointer = mock(async () => {});
    const registerRepository = mock(async (repository: LinkedRepository) => repository);

    const { logs, errors } = await runLinkIn(null, {
      ...quietLinkDeps,
      localRootKind: async () => "companion",
      ownCompanionLinks: async () => [path.resolve("/work/old-companion")],
      stat: directoryStat([
        path.resolve("/work/old-companion"),
        path.resolve("/work/new-companion"),
      ]),
      removeRepoLocalPointer,
      removeCompanionRepository: async () => {
        throw new Error("EACCES: permission denied");
      },
      registerRepository,
      selectCompanionLinkInputs: async () => ({
        source: "existing",
        companionPaths: [path.resolve("/work/new-companion")],
        replace: true,
      }),
    });

    expect(removeRepoLocalPointer).toHaveBeenCalledWith(
      path.resolve(process.cwd()),
      path.resolve("/work/old-companion"),
    );
    expect(errors.join("\n")).toContain(path.resolve("/work/old-companion"));
    expect(registerRepository).toHaveBeenCalledWith(expect.anything(), {
      companionPath: path.resolve("/work/new-companion"),
      companionSource: "local",
    });
    expect(logs.join("\n")).toContain("Successfully linked companion");
  });
});

describe("companion link to a folder without a companion config", () => {
  const typed = (localPath: string) => async () => ({
    source: "local" as const,
    localPath,
    replace: true,
  });
  const filesIn = async (folder: string) =>
    (await fs.readdir(folder, { recursive: true })).toSorted();

  async function withPlainFolder(
    run: (
      context: Awaited<ReturnType<typeof linkedToOldCompanion>> & { plain: string },
    ) => Promise<void>,
  ) {
    const fixture = await linkedToOldCompanion();
    const plain = path.join(fixture.root, "acme-plain");
    await fs.mkdir(plain);
    try {
      await run({ ...fixture, plain });
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  }

  const realChecks: LinkDeps = {
    ...quietLinkDeps,
    ownCompanionLinks: undefined,
    inspectSetupPreflight: undefined,
  };

  const setupWith = (confirm: () => Promise<boolean>): LinkDeps => ({
    confirm,
    runSetupFlowAtPath: (companionPath, deps) =>
      runSetupFlowAtPath(companionPath, {
        ...deps,
        selectSetupCompatibilities: async ({ initialSelections }) => initialSelections!,
        executeSetup: async (_selections, options) => {
          await writeCompanion(options!.cwd!);
          return { config: { type: "companion" } } as never;
        },
      }),
  });

  test("asks once, sets the typed folder up, then links it", async () => {
    await withPlainFolder(async ({ working, plain }) => {
      const confirm = mock(async (_question: string) => true);
      const { error } = await runLinkIn(working, {
        ...realChecks,
        ...setupWith(confirm as never),
        registerRepository: undefined,
        selectCompanionLinkInputs: typed(plain),
      });

      expect(error).toBeNull();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0]![0]).toContain(plain);
      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([plain]);
    });
  });

  test("writes nothing and keeps the old link when setup is declined", async () => {
    await withPlainFolder(async ({ working, oldCompanion, plain }) => {
      const before = await filesIn(working);
      const { error } = await runLinkIn(working, {
        ...realChecks,
        ...setupWith(async () => false),
        selectCompanionLinkInputs: typed(plain),
      });

      expect(error).toBeInstanceOf(CommandFailure);
      expect(await filesIn(plain)).toEqual([]);
      expect(await filesIn(working)).toEqual(before);
      const local = await new RepoLocalRegistryStore(repoLocalRegistryPath(working)).load();
      expect(local.companions.map((pointer) => pointer.path)).toEqual([oldCompanion]);
      expect((await readCompanionRegistry(oldCompanion)).repos.map((repo) => repo.path)).toEqual([
        working,
      ]);
    });
  });

  test.each([
    ["a linked repository", (working: string) => working],
    ["a folder inside a linked repository", (working: string) => path.join(working, "docs")],
  ])("refuses %s without running setup", async (_, targetIn) => {
    await withPlainFolder(async ({ working, oldCompanion, plain }) => {
      const target = targetIn(working);
      await fs.mkdir(target, { recursive: true });
      const before = await filesIn(working);
      const runSetup = mock(async () => {});
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        runSetupFlowAtPath: runSetup,
        selectCompanionLinkInputs: typed(target),
      });

      expect(String(error)).toContain(oldCompanion);
      expect(runSetup).not.toHaveBeenCalled();
      expect(await filesIn(working)).toEqual(before);
      expect(await filesIn(plain)).toEqual([]);
    });
  });

  test("refuses a symbolic link into a linked repository without running setup", async () => {
    await withPlainFolder(async ({ root, working, oldCompanion, plain }) => {
      const docs = path.join(working, "docs");
      await fs.mkdir(docs);
      const link = path.join(root, "docs-link");
      await fs.symlink(docs, link);
      const runSetup = mock(async () => {});
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        runSetupFlowAtPath: runSetup,
        selectCompanionLinkInputs: typed(link),
      });

      expect(String(error)).toContain(oldCompanion);
      expect(runSetup).not.toHaveBeenCalled();
      expect(await filesIn(docs)).toEqual([]);
    });
  });

  test("declining setup keeps the surrounding repository's link to a missing companion", async () => {
    await withPlainFolder(async ({ working, oldCompanion, plain }) => {
      const docs = path.join(working, "docs");
      await fs.mkdir(docs);
      await fs.rename(oldCompanion, `${oldCompanion}-unmounted`);
      const registry = repoLocalRegistryPath(working);
      const before = await fs.readFile(registry, "utf8");
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        ...setupWith(async () => false),
        selectCompanionLinkInputs: typed(docs),
      });

      expect(error).toBeInstanceOf(CommandFailure);
      expect(await fs.readFile(registry, "utf8")).toBe(before);
    });
  });

  test("leaves a repository linked only in its companion's registry untouched", async () => {
    await withPlainFolder(async ({ working, oldCompanion, plain }) => {
      await fs.rm(path.join(working, ".mate"), { recursive: true });
      const globalConfig = new GlobalConfigStore();
      await globalConfig.register(oldCompanion);
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        selectCompanionLinkInputs: typed(working),
      });

      expect(String(error)).toContain(oldCompanion);
      expect(await filesIn(working)).toEqual([]);
    });
  });

  test.each(["hub", "working"])("refuses a %s folder", async (type) => {
    await withPlainFolder(async ({ plain, newCompanion }) => {
      const config = path.join(newCompanion, ".mate", "config", "framework.yaml");
      await fs.writeFile(config, `type: ${type}\n`);
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        selectCompanionLinkInputs: typed(newCompanion),
      });

      expect(String(error)).toContain("is not a companion repository.");
      expect(await filesIn(plain)).toEqual([]);
    });
  });

  test("refuses the folder being linked", async () => {
    await withPlainFolder(async ({ plain }) => {
      const { error } = await runLinkIn(plain, {
        ...realChecks,
        selectCompanionLinkInputs: typed(plain),
      });

      expect(String(error)).toContain("cannot be the folder you are linking");
      expect(await filesIn(plain)).toEqual([]);
    });
  });

  test("sets up every listed companion that lost its config before the first link", async () => {
    await withPlainFolder(async ({ working, newCompanion, plain }) => {
      const registerRepository = mock(async (repository: LinkedRepository) => repository);
      const { errors, error } = await runLinkIn(working, {
        ...quietLinkDeps,
        listCompanions: async () => [newCompanion, plain],
        registerRepository,
        runSetupFlowAtPath: async (companionPath) => {
          expect(companionPath).toBe(plain);
          throw new CommandFailure("Aborted.");
        },
        selectCompanionLinkInputs: async (options) => ({
          source: "existing",
          companionPaths: options.existingCompanions!.map((companion) => companion.path),
        }),
      });

      expect(error).toBeInstanceOf(CommandFailure);
      expect(errors.join("")).toContain(`${plain} has no companion settings`);
      expect(registerRepository).not.toHaveBeenCalled();
    });
  });
});

describe("mate companion link --companion <path> --yes", () => {
  let root: string;
  let umbrella: string;
  let companion: string;
  const originalCwd = process.cwd();

  async function makeCompanion(folder: string): Promise<string> {
    await fs.mkdir(path.join(folder, ".mate", "config"), { recursive: true });
    await fs.writeFile(path.join(folder, ".mate", "config", "framework.yaml"), "type: companion\n");
    return folder;
  }

  beforeEach(async () => {
    root = await fs.realpath(await makeTempDir("mate-link-flags-"));
    umbrella = path.join(root, "acme");
    await fs.mkdir(path.join(umbrella, "web"), { recursive: true });
    await fs.mkdir(path.join(umbrella, "api"), { recursive: true });
    companion = await makeCompanion(path.join(root, "acme-companion"));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function run(argv: string[], deps: LinkDeps = {}) {
    const originalIsTTY = process.stdin.isTTY;
    const originalWrite = process.stderr.write.bind(process.stderr);
    const stderr: string[] = [];
    const installCompanion = mock(
      async (_path: string, _argv?: string[]) => true as boolean | void,
    );
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    process.stderr.write = ((chunk: string) => {
      stderr.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    process.chdir(umbrella);
    const originalLog = console.log;
    console.log = () => {};
    const { error } = await settled(() =>
      runCompanionLinkCommandWithDeps(argv, {
        ownCompanionLinks: async () => [],
        detectCompanionFolders: async () => [],
        listCompanions: async () => [],
        registerCompanion: async () => {},
        installCompanion,
        ...deps,
      }),
    );
    console.log = originalLog;
    process.stderr.write = originalWrite;
    Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
    return {
      exited: error !== null,
      error: String(error),
      stderr: stderr.join(""),
      installCompanion,
    };
  }

  const linkFile = () => path.join(umbrella, ".mate", "config", "registry.yaml");
  const written = () =>
    fs.stat(linkFile()).then(
      () => true,
      () => false,
    );

  test("links an umbrella without a terminal and installs with --yes", async () => {
    const { exited, installCompanion } = await run(["--companion", companion, "--yes"]);

    expect(exited).toBe(false);
    expect(await fs.readFile(linkFile(), "utf8")).toContain(`path: ${companion}`);
    expect(
      await fs.readFile(path.join(companion, ".mate", "config", "registry.yaml"), "utf8"),
    ).toContain(`path: ${umbrella}`);
    expect(installCompanion).toHaveBeenCalledWith(companion, ["--yes"]);
  });

  test("--companion --yes replaces a link whose folder is missing without creating it", async () => {
    const gone = path.join(root, "old-companion");
    await fs.mkdir(path.dirname(linkFile()), { recursive: true });
    await fs.writeFile(linkFile(), `companions:\n  - path: ${gone}\n    repositoryId: umbrella\n`);
    const { exited, stderr } = await run(["--companion", companion, "--yes"], {
      ownCompanionLinks: undefined,
    });

    expect(exited).toBe(false);
    expect(await fs.readFile(linkFile(), "utf8")).not.toContain(gone);
    expect(await fs.stat(gone).catch(() => null)).toBeNull();
    expect(stderr).not.toContain(gone);
  });

  test("refuses --companion without --yes and writes nothing", async () => {
    const { error, stderr } = await run(["--companion", companion]);

    expect(error).toStartWith("CommandFailure: ");
    expect(stderr).toContain("--yes");
    expect(await written()).toBe(false);
  });

  test("refuses an unknown argument, alone or beside --companion", async () => {
    for (const argv of [["--force"], ["--companion", companion, "--yes", "--force"]]) {
      const { error } = await run(argv);
      expect(error).toContain("Unknown option: --force");
    }
    expect(await written()).toBe(false);
  });

  test("refuses a missing path, a file, the current folder and a non-companion", async () => {
    const file = path.join(root, "file.txt");
    await fs.writeFile(file, "x");
    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    for (const target of [path.join(root, "missing"), file, umbrella, plain]) {
      const { error } = await run(["--companion", target, "--yes"]);
      expect(error).toStartWith("CommandFailure: ");
    }
    expect(await written()).toBe(false);
  });

  test("refuses a symlinked spelling of the current folder", async () => {
    await makeCompanion(umbrella);
    const alias = path.join(root, "alias");
    await fs.symlink(umbrella, alias);
    const { error, stderr } = await run(["--companion", alias, "--yes"]);

    expect(error).toStartWith("CommandFailure: ");
    expect(stderr).toContain("cannot be the folder you are linking");
  });

  test("treats a following flag as a missing --companion path", async () => {
    const { error } = await run(["--companion", "--yes"]);

    expect(error).toContain("--companion needs a value");
  });

  test("accepts a companion inside the folder, by a relative path", async () => {
    const inside = await makeCompanion(path.join(umbrella, "companion"));
    const { exited } = await run(["--companion", "companion", "--yes"]);

    expect(exited).toBe(false);
    expect(await fs.readFile(linkFile(), "utf8")).toContain(`path: ${inside}`);
  });

  test("replaces an existing link to another companion", async () => {
    const other = await makeCompanion(path.join(root, "other-companion"));
    const removed: string[] = [];
    const { exited } = await run(["--companion", companion, "--yes"], {
      ownCompanionLinks: async () => [other],
      removeRepoLocalPointer: async (_repo, replaced) => void removed.push(replaced),
      removeCompanionRepository: async () => {},
    });

    expect(exited).toBe(false);
    expect(removed).toEqual([other]);
  });

  test("keeps the link and names `mate install --yes` when install fails", async () => {
    const { error, stderr } = await run(["--companion", companion, "--yes"], {
      installCompanion: async () => false,
    });

    expect(error).toStartWith("CommandFailure: ");
    expect(stderr).toContain("mate install --yes");
    expect(await written()).toBe(true);
  });
});
