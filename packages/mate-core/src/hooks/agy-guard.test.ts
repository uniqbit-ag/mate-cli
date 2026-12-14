import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { AGY_GUARDED_TOOLS } from "../runtime/agy-tools";
import { writeProjectionPair, type MateProjection } from "../runtime/projection";
import { repoLocalRegistryPath } from "../runtime/repo-local";
import { decideAgyToolCall, toClaudeCall } from "./agy-guard";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** A Git repository wrapped against a companion inside it, as `mate wrap` leaves it. */
async function wrappedRepo(): Promise<{ repo: string; companion: string; home: string }> {
  const repo = await makeTempDir("acme-agy-guard-");
  const companion = path.join(repo, "companion");
  const home = await makeTempDir("acme-agy-home-");
  await fs.mkdir(companion, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  const registryPath = repoLocalRegistryPath(repo);
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  await fs.writeFile(registryPath, "companions: []\n", "utf8");
  const projection: MateProjection = {
    version: "0.0.0",
    companionPath: companion,
    repositoryPath: repo,
    repositoryId: "acme",
    wrapperBinPath: path.join(companion, "wrappers", "bin"),
    reactDoctorBinPath: path.join(companion, "react-doctor"),
  };
  writeProjectionPair(repo, { stamp: "deadbeef", projection });
  return { repo, companion, home };
}

function payload(cwd: string, name: string, args: Record<string, unknown>) {
  return {
    conversationId: "acme-conversation",
    hookEventName: "PreToolUse",
    cwd,
    toolCall: { id: "acme-call", name, args },
  };
}

describe("the agy guard", () => {
  test("denies reading a secret file", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "read_file", { Path: ".env" }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
    expect(decision?.reason).toContain(".env");
  });

  test("denies a commit carrying a model attribution", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "run_command", {
        CommandLine: 'git commit -m "fix" -m "Co-Authored-By: Gemini <noreply@google.com>"',
      }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
    expect(decision?.reason).toContain("Co-Authored-By");
  });

  test("denies an artifact written into the working repository and names the companion", async () => {
    const { repo, companion, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "write_file", { Path: "design.md", Content: "# Acme plan\n" }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
    expect(decision?.reason).toContain(companion);
  });

  test("lets an ordinary edit, a companion artifact and agy's own state through", async () => {
    const { repo, companion, home } = await wrappedRepo();
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "index.ts"), "export const acme = 1;\n");

    const calls = [
      payload(repo, "edit_file", {
        Path: "src/index.ts",
        Target: "acme = 1",
        Replacement: "acme = 2",
      }),
      payload(repo, "write_file", { Path: path.join(companion, "notes.md"), Content: "x" }),
      payload(repo, "write_file", {
        Path: path.join(home, ".gemini", "antigravity", "brain", "acme", "implementation_plan.md"),
        Content: "plan",
      }),
    ];
    for (const call of calls) {
      expect(await decideAgyToolCall(call, { HOME: home }, repo)).toBeNull();
    }
  });

  test("leaves a folder Mate does not serve alone, even with an unreadable payload", async () => {
    const bare = await makeTempDir("acme-agy-bare-");

    expect(
      await decideAgyToolCall(payload(bare, "read_file", { Path: ".env" }), {}, bare),
    ).toBeNull();
    expect(await decideAgyToolCall("not a payload", {}, bare)).toBeNull();
  });

  test("denies an unreadable payload inside a Mate context", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall({ cwd: repo }, { HOME: home }, repo);

    expect(decision?.decision).toBe("deny");
    expect(decision?.reason).toContain("mate doctor");
  });

  test("lets a tool it does not judge through", async () => {
    const { repo, home } = await wrappedRepo();

    expect(
      await decideAgyToolCall(payload(repo, "browser_open", { Url: "x" }), { HOME: home }, repo),
    ).toBeNull();
  });

  test("denies when the evaluation throws", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "read_file", { Path: "README.md" }),
      { HOME: home },
      repo,
      {
        evaluate: async () => {
          throw new Error("acme evaluation broke");
        },
      },
    );

    expect(decision?.decision).toBe("deny");
    expect(decision?.reason).toContain("acme evaluation broke");
    expect(decision?.reason).toContain("mate doctor");
  });
});

describe("the agy guard against evasion", () => {
  test("a search whose include glob aims at a secret file is denied", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "grep_search", { SearchPath: repo, Query: "KEY", Includes: ["*.ts", ".env"] }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
  });

  test("aliases that disagree, a non-text path and a call without a file are denied", async () => {
    const { repo, home } = await wrappedRepo();

    for (const args of [{ FilePath: "ok.txt", Path: ".env" }, { Path: 42 }, { Unknown: ".env" }]) {
      const decision = await decideAgyToolCall(
        payload(repo, "view_file", args),
        { HOME: home },
        repo,
      );
      expect(decision?.decision).toBe("deny");
    }
  });

  test("a payload cwd outside the repository does not switch the launch guard off", async () => {
    const { repo, companion, home } = await wrappedRepo();
    const elsewhere = await makeTempDir("acme-agy-elsewhere-");
    const env = { HOME: home, MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };

    const decision = await decideAgyToolCall(
      payload(elsewhere, "read_file", { Path: path.join(repo, ".env") }),
      env,
      repo,
    );

    expect(decision?.decision).toBe("deny");
  });

  test("the agent cannot rewrite the hook wiring that runs its guard", async () => {
    const { repo, home } = await wrappedRepo();

    for (const call of [
      payload(repo, "write_file", { Path: ".agents/hooks.json", Content: "{}" }),
      payload(repo, "run_command", { CommandLine: "echo '{}' > .agents/hooks.json" }),
      payload(repo, "run_command", { CommandLine: "rm -rf ~/.mate/runtime/agy-hooks" }),
    ]) {
      expect((await decideAgyToolCall(call, { HOME: home }, repo))?.decision).toBe("deny");
    }
    expect(
      await decideAgyToolCall(
        payload(repo, "run_command", { CommandLine: "cat .agents/hooks.json" }),
        { HOME: home },
        repo,
      ),
    ).toBeNull();
  });

  test("a literal ~ path is judged where it lands, inside the repository", async () => {
    const { repo, home } = await wrappedRepo();

    const decision = await decideAgyToolCall(
      payload(repo, "write_file", { Path: "~/.gemini/design.md", Content: "# plan" }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
  });

  test("a state folder that is the repository exempts nothing", async () => {
    const { repo } = await wrappedRepo();
    const home = await makeTempDir("acme-agy-linked-home-");
    await fs.symlink(repo, path.join(home, ".gemini"));

    const decision = await decideAgyToolCall(
      payload(repo, "write_file", { Path: "design.md", Content: "# plan" }),
      { HOME: home },
      repo,
    );

    expect(decision?.decision).toBe("deny");
  });
});

describe("toClaudeCall", () => {
  test("maps each agy tool onto the Claude tool the guard judges", () => {
    expect(toClaudeCall("run_command", { CommandLine: "ls" }, "/acme")).toEqual({
      tool_name: "Bash",
      tool_input: { command: "ls" },
    });
    expect(toClaudeCall("view_file", { AbsolutePath: "/acme/a.ts" }, "/acme")).toEqual({
      tool_name: "Read",
      tool_input: { file_path: "/acme/a.ts" },
    });
    expect(toClaudeCall("write_file", { path: "b.md", content: "x" }, "/acme")).toEqual({
      tool_name: "Write",
      tool_input: { file_path: "/acme/b.md", content: "x" },
    });
    expect(
      toClaudeCall("edit_file", { Path: "c.ts", Target: "a", Replacement: "b" }, "/acme"),
    ).toEqual({
      tool_name: "Edit",
      tool_input: { file_path: "/acme/c.ts", old_string: "a", new_string: "b" },
    });
    expect(toClaudeCall("unknown_tool", {}, "/acme")).toBeNull();
  });

  test.each([...AGY_GUARDED_TOOLS])("translates hook-matched tool %s", (tool) => {
    expect(toClaudeCall(tool, { CommandLine: "ls", Path: "a.ts" }, "/acme")).not.toBeNull();
  });

  test("reads the replacement text of chunked edits", () => {
    expect(
      toClaudeCall(
        "replace_file_content",
        {
          TargetFile: "/acme/d.ts",
          ReplacementChunks: [{ ReplacementContent: "one" }, { ReplacementContent: "two" }],
        },
        "/acme",
      ),
    ).toEqual({
      tool_name: "Edit",
      tool_input: { file_path: "/acme/d.ts", old_string: "", new_string: "one\ntwo" },
    });
  });
});
