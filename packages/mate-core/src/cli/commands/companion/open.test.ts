import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import { writeRepoLocalRegistryEntry } from "../../../lib/orchestrator/repository-link";
import { WorkingRepoRequiredError } from "../../../lib/orchestrator/types";
import * as projection from "../../../lib/orchestrator/working-repo-projection";
import * as jsonOutput from "../../write-json-stdout";
import { launchAmbiguityDeps } from "../shared/companion-selection";
import { runCompanionCommand } from "./companion";
import { runWorkspaceOpenCommand, workspaceOpenCommandDeps } from "./open";
import { channels } from "../../print";

const originalDeps = { ...workspaceOpenCommandDeps };
const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
const tempRoots: string[] = [];

function match(companionPath: string) {
  return { companionPath, repositoryId: "repo-a" };
}

let openEditorWorkspace: ReturnType<typeof mock>;

beforeEach(() => {
  openEditorWorkspace = mock(async () => true);
  workspaceOpenCommandDeps.cwd = () => path.resolve("/tmp/repo-a");
  workspaceOpenCommandDeps.findRepoRoot = async () => path.resolve("/tmp/repo-a");
  workspaceOpenCommandDeps.resolveProjection = () => null;
  workspaceOpenCommandDeps.getPreferredEditorCli = () => "cursor";
  workspaceOpenCommandDeps.openEditorWorkspace = openEditorWorkspace as never;
  spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  mock.restore();
  Object.assign(workspaceOpenCommandDeps, originalDeps);
  if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
  else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("runWorkspaceOpenCommand", () => {
  test("injects the working repo and its single companion into the preferred editor", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion")),
    ];

    await runWorkspaceOpenCommand();

    expect(openEditorWorkspace).toHaveBeenCalledWith(
      [path.resolve("/tmp/companion")],
      path.resolve("/tmp/repo-a"),
      "cursor",
    );
  });

  test("names the opened document after the repository", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion")),
    ];
    const log = spyOn(console, "log").mockImplementation(() => {});

    await runWorkspaceOpenCommand();

    expect(log).toHaveBeenCalledWith(
      `✓ Workspace: opened ${path.join(`.${FRAMEWORK_NAME}`, "repo-a.mate.code-workspace")} in the editor`,
    );
  });

  test("passes every Linked Companion, sorted by resolved path", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion-c")),
      match(path.resolve("/tmp/companion-a")),
      match(path.resolve("/tmp/companion-b")),
    ];

    await runWorkspaceOpenCommand();

    expect(openEditorWorkspace).toHaveBeenCalledWith(
      [
        path.resolve("/tmp/companion-a"),
        path.resolve("/tmp/companion-b"),
        path.resolve("/tmp/companion-c"),
      ],
      path.resolve("/tmp/repo-a"),
      "cursor",
    );
  });

  test("lists the projected companion right after the repository", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion-a")),
      match(path.resolve("/tmp/companion-b")),
      match(path.resolve("/tmp/companion-c")),
    ];
    workspaceOpenCommandDeps.resolveProjection = () =>
      ({ companionPath: path.resolve("/tmp/companion-b") }) as never;

    await runWorkspaceOpenCommand();

    expect(openEditorWorkspace).toHaveBeenCalledWith(
      [
        path.resolve("/tmp/companion-b"),
        path.resolve("/tmp/companion-a"),
        path.resolve("/tmp/companion-c"),
      ],
      path.resolve("/tmp/repo-a"),
      "cursor",
    );
  });

  test("ignores a projected companion that no longer links the repository", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion-b")),
      match(path.resolve("/tmp/companion-a")),
    ];
    workspaceOpenCommandDeps.resolveProjection = () =>
      ({ companionPath: path.resolve("/tmp/companion-gone") }) as never;

    await runWorkspaceOpenCommand();

    expect(openEditorWorkspace).toHaveBeenCalledWith(
      [path.resolve("/tmp/companion-a"), path.resolve("/tmp/companion-b")],
      path.resolve("/tmp/repo-a"),
      "cursor",
    );
  });

  test("MATE_ARTIFACT_PATH does not narrow the folder set", async () => {
    process.env.MATE_ARTIFACT_PATH = path.resolve("/tmp/companion-a");
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion-a")),
      match(path.resolve("/tmp/companion-b")),
    ];

    await runWorkspaceOpenCommand();

    expect(openEditorWorkspace).toHaveBeenCalledWith(
      [path.resolve("/tmp/companion-a"), path.resolve("/tmp/companion-b")],
      path.resolve("/tmp/repo-a"),
      "cursor",
    );
  });

  test("never records a companion at the Projection Root", async () => {
    const projectWorkingRepository = spyOn(projection, "projectWorkingRepository");
    const projectBestEffort = spyOn(launchAmbiguityDeps, "projectWorkingRepository");
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion-a")),
      match(path.resolve("/tmp/companion-b")),
    ];

    await runWorkspaceOpenCommand();

    expect(projectWorkingRepository).not.toHaveBeenCalled();
    expect(projectBestEffort).not.toHaveBeenCalled();
  });

  test("sets exitCode 1 when the editor CLI is unavailable or the workspace file is broken", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [
      match(path.resolve("/tmp/companion")),
    ];
    workspaceOpenCommandDeps.openEditorWorkspace = async () => false;

    await runWorkspaceOpenCommand();

    expect(process.exitCode).toBe(1);
  });

  test("fails with the working-repo-required error when no companion links the repo", async () => {
    workspaceOpenCommandDeps.resolveCompanions = async () => [];

    await expect(runWorkspaceOpenCommand()).rejects.toThrow(WorkingRepoRequiredError);
    expect(openEditorWorkspace).not.toHaveBeenCalled();
  });

  describe("preparation flags", () => {
    test("dispatches flags and returns the absolute path without choosing an editor", async () => {
      workspaceOpenCommandDeps.resolveCompanions = async () => [
        match(path.resolve("/work/acme-notes-b")),
        match(path.resolve("/work/acme-notes-a")),
      ];
      workspaceOpenCommandDeps.resolveProjection = () =>
        ({ companionPath: path.resolve("/work/acme-notes-b") }) as never;
      workspaceOpenCommandDeps.findRepoRoot = async () => path.resolve("/work/acme");
      const prepare = mock(async () => ({
        workspacePath: path.resolve("/work/acme/.mate/acme.mate.code-workspace"),
      }));
      workspaceOpenCommandDeps.prepareEditorWorkspace = prepare;
      const preferred = mock(() => "code" as const);
      workspaceOpenCommandDeps.getPreferredEditorCli = preferred;
      const output = spyOn(jsonOutput, "writeJsonStdout").mockResolvedValue();

      await runCompanionCommand("open", ["--no-open", "--json"]);

      expect(prepare).toHaveBeenCalledWith(
        [path.resolve("/work/acme-notes-b"), path.resolve("/work/acme-notes-a")],
        path.resolve("/work/acme"),
      );
      expect(output).toHaveBeenCalledWith({
        workspacePath: path.resolve("/work/acme/.mate/acme.mate.code-workspace"),
      });
      expect(preferred).not.toHaveBeenCalled();
      expect(openEditorWorkspace).not.toHaveBeenCalled();
      expect(console.log).not.toHaveBeenCalled();
    });

    test("reports preparation failure on stderr without success JSON", async () => {
      workspaceOpenCommandDeps.resolveCompanions = async () => [
        match(path.resolve("/work/acme-notes")),
      ];
      workspaceOpenCommandDeps.prepareEditorWorkspace = async () => ({
        workspacePath: path.resolve("/work/acme/.mate/acme.mate.code-workspace"),
        error: new Error("invalid JSONC"),
      });
      const output = spyOn(jsonOutput, "writeJsonStdout").mockResolvedValue();
      const error = spyOn(channels, "err").mockImplementation(() => {});

      await runWorkspaceOpenCommand(["--no-open", "--json"]);

      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("invalid JSONC"));
      expect(output).not.toHaveBeenCalled();
      expect(openEditorWorkspace).not.toHaveBeenCalled();
    });

    test("missing links fail without preparing or opening", async () => {
      workspaceOpenCommandDeps.resolveCompanions = async () => [];
      const prepare = mock(async () => ({ workspacePath: path.resolve("/work/acme") }));
      workspaceOpenCommandDeps.prepareEditorWorkspace = prepare;
      await expect(runWorkspaceOpenCommand(["--no-open", "--json"])).rejects.toThrow(
        WorkingRepoRequiredError,
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(openEditorWorkspace).not.toHaveBeenCalled();
    });

    test("supports human preparation and JSON editor-open output", async () => {
      workspaceOpenCommandDeps.resolveCompanions = async () => [
        match(path.resolve("/work/acme-notes")),
      ];
      workspaceOpenCommandDeps.findRepoRoot = async () => path.resolve("/work/acme");
      workspaceOpenCommandDeps.prepareEditorWorkspace = async () => ({
        workspacePath: path.resolve("/work/acme/.mate/acme.mate.code-workspace"),
      });
      await runWorkspaceOpenCommand(["--no-open"]);
      expect(console.log).toHaveBeenCalledWith(
        `✓ Workspace: prepared ${path.join(".mate", "acme.mate.code-workspace")}`,
      );
      const output = spyOn(jsonOutput, "writeJsonStdout").mockResolvedValue();
      await runWorkspaceOpenCommand(["--json"]);
      expect(openEditorWorkspace).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith({
        workspacePath: path.resolve("/work/acme/.mate/acme.mate.code-workspace"),
      });
    });
  });

  describe("with the real resolver", () => {
    async function makeLinkedRepo(companionNames: string[]) {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "open-stale-")));
      tempRoots.push(root);
      const repoPath = path.join(root, "working");
      const companionPaths = companionNames.map((name) => path.join(root, name));
      await Promise.all(
        [repoPath, ...companionPaths].map((dir) => fs.mkdir(dir, { recursive: true })),
      );
      for (const companionPath of companionPaths) {
        await writeRepoLocalRegistryEntry(
          repoPath,
          companionPath,
          { id: "app", path: repoPath },
          "git",
        );
      }
      return { repoPath, companionPaths };
    }

    function useRealResolver(repoPath: string) {
      Object.assign(workspaceOpenCommandDeps, {
        cwd: () => repoPath,
        findRepoRoot: originalDeps.findRepoRoot,
        resolveCompanions: originalDeps.resolveCompanions,
        resolveProjection: originalDeps.resolveProjection,
      });
    }

    function captureErrors(): string[] {
      const errors: string[] = [];
      spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errors.push(args.join(" "));
      });
      return errors;
    }

    const workspaceFile = (repoPath: string) =>
      path.join(repoPath, `.${FRAMEWORK_NAME}`, "working.mate.code-workspace");

    test("skips a missing companion with a warning and still opens the rest", async () => {
      const { repoPath, companionPaths } = await makeLinkedRepo(["companion-a", "companion-b"]);
      const [live, stale] = companionPaths as [string, string];
      await fs.rm(stale, { recursive: true });
      useRealResolver(repoPath);
      const errors = captureErrors();

      await runWorkspaceOpenCommand();

      expect(errors.join("\n")).toContain(stale);
      expect(openEditorWorkspace).toHaveBeenCalledWith([live], repoPath, "cursor");
    });

    test("names every folder when all linked companions are missing, writing and spawning nothing", async () => {
      const { repoPath, companionPaths } = await makeLinkedRepo(["companion-a", "companion-b"]);
      await Promise.all(companionPaths.map((dir) => fs.rm(dir, { recursive: true })));
      useRealResolver(repoPath);
      captureErrors();

      const error = await runWorkspaceOpenCommand().catch((thrown: unknown) => thrown);

      expect(error).not.toBeInstanceOf(WorkingRepoRequiredError);
      for (const companionPath of companionPaths) {
        expect(String(error)).toContain(companionPath);
      }
      expect(openEditorWorkspace).not.toHaveBeenCalled();
      expect(await fs.stat(workspaceFile(repoPath)).catch(() => null)).toBeNull();
    });
  });
});
