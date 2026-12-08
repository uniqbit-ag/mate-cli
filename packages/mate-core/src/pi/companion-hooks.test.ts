import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createTempDir, withEnv } from "../../../../test/fixtures";
import { guardToolInput } from "../opencode/companion-hooks";
import { readContext, type CompanionContext } from "../opencode/companion-policy";
import { MATE_ENV } from "../runtime/env-names";
import { guardPiToolCall } from "./companion-hooks";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Every launch variable cleared: `hasLaunchEnvironment` counts any of them as a launch. */
function noLaunchEnvironment(): Record<string, string | undefined> {
  return Object.fromEntries(Object.values(MATE_ENV).map((name) => [name, undefined]));
}

async function fixture() {
  const root = await createTempDir("pi-hooks-");
  tempRoots.push(root);
  const repo = path.join(root, "repo");
  const companion = path.join(root, "companion");
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(companion, { recursive: true });
  spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  const context: CompanionContext = await withEnv(
    {
      ...noLaunchEnvironment(),
      MATE_ARTIFACT_PATH: companion,
      MATE_REPO_PATH: repo,
      MATE_REPO_ID: "acme",
      MATE_POLICY_JSON: "{}",
      MATE_GIT_AUTO_MODE: "0",
    },
    async () => readContext(process.env, repo),
  );
  return { root, repo, companion, context };
}

/** The text OpenCode's middleware throws for the equivalent call. */
async function openCodeRefusal(
  context: CompanionContext,
  tool: string,
  input: Record<string, unknown>,
): Promise<string> {
  return guardToolInput(context, tool, input).then(
    () => "",
    (error: Error) => error.message,
  );
}

describe("guardPiToolCall secrets", () => {
  test("blocks a read of the repository .env with the refusal OpenCode gives", async () => {
    const { repo, context } = await fixture();
    const target = path.join(repo, ".env");

    const refusal = await guardPiToolCall(context, "read", { path: target }, { cwd: repo });

    expect(refusal).toContain("secret files are off-limits");
    expect(refusal).toBe(await openCodeRefusal(context, "read", { filePath: target }));
  });

  test("matches case-insensitively, so .ENV is blocked too", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "read", { path: path.join(repo, ".ENV") }, { cwd: repo }),
    ).toContain("secret files are off-limits");
  });

  test("lets the example file through", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "read",
        { path: path.join(repo, ".env.example") },
        { cwd: repo },
      ),
    ).toBeNull();
  });

  test("resolves a relative path against pi's working directory", async () => {
    const { repo, context } = await fixture();
    await fs.mkdir(path.join(repo, "packages", "app"), { recursive: true });

    expect(
      await guardPiToolCall(
        context,
        "read",
        { path: ".env" },
        { cwd: path.join(repo, "packages", "app") },
      ),
    ).toContain("secret files are off-limits");
  });

  test("blocks writes that put a secret file or secret text on disk", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: path.join(repo, ".env.local"), content: "A=1" },
        { cwd: repo },
      ),
    ).toContain("secret files are off-limits");
    expect(
      await guardPiToolCall(
        context,
        "edit",
        { path: path.join(repo, ".env"), edits: [{ oldText: "A", newText: "B" }] },
        { cwd: repo },
      ),
    ).toContain("secret files are off-limits");
  });

  test("lets ordinary edits of source files through", async () => {
    const { repo, context } = await fixture();

    const refusal = await guardPiToolCall(
      context,
      "edit",
      {
        path: path.join(repo, "src", "main.ts"),
        edits: [
          { oldText: "a", newText: "b" },
          { oldText: "c", newText: "d" },
        ],
      },
      { cwd: repo },
    );

    expect(refusal).toBeNull();
  });

  test("blocks a shell command that reads a secret file", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "bash", { command: "cat .env" }, { cwd: repo }),
    ).toContain("secret files are off-limits");
  });

  test("blocks a search aimed at secret files", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "grep",
        { pattern: "KEY", path: repo, glob: ".env*" },
        { cwd: repo },
      ),
    ).toContain("secret files are off-limits");
    expect(
      await guardPiToolCall(
        context,
        "grep",
        { pattern: "KEY", path: repo, glob: "*.ts" },
        { cwd: repo },
      ),
    ).toBeNull();
  });
});

describe("guardPiToolCall follows symlinks", () => {
  test("refuses a read of a benign-named symlink that points at a secret file", async () => {
    const { repo, context } = await fixture();
    await fs.writeFile(path.join(repo, ".env"), "A=1\n", "utf8");
    await fs.symlink(path.join(repo, ".env"), path.join(repo, "notes"));

    const refusal = await guardPiToolCall(
      context,
      "read",
      { path: path.join(repo, "notes") },
      { cwd: repo },
    );

    expect(refusal).toContain("secret files are off-limits");
  });

  test("treats a write through a companion symlink into the repository as a repository write", async () => {
    const { repo, companion, context } = await fixture();
    await fs.symlink(path.join(repo, "docs", "plan.md"), path.join(companion, "plan.md"));

    const refusal = await guardPiToolCall(
      context,
      "write",
      { path: path.join(companion, "plan.md"), content: "# plan" },
      { cwd: repo },
    );

    expect(refusal).toContain("guardrail");
  });

  test("a target that does not exist yet is still judged as written", async () => {
    const { companion, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: path.join(companion, "notes.md"), content: "clean notes" },
        { cwd: companion },
      ),
    ).toBeNull();
  });
});

describe("guardPiToolCall secret policy file", () => {
  async function policyFixture(config: string) {
    const guard = await fixture();
    const configPath = path.join(guard.companion, ".mate", "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, config, "utf8");
    return { ...guard, configPath };
  }

  test("refuses an edit that turns guardrails off, as OpenCode does", async () => {
    const { repo, context, configPath } = await policyFixture(
      "git: manual\nsecrets:\n  guardrails: true\n",
    );

    const refusal = await guardPiToolCall(
      context,
      "edit",
      { path: configPath, edits: [{ oldText: "guardrails: true", newText: "guardrails: false" }] },
      { cwd: repo },
    );

    expect(refusal).toContain("change: guardrails turned off");
    expect(refusal).toBe(
      await openCodeRefusal(context, "edit", {
        filePath: configPath,
        oldString: "guardrails: true",
        newString: "guardrails: false",
      }),
    );
  });

  test("refuses a weakening split across the edits of one call", async () => {
    const { repo, context, configPath } = await policyFixture(
      "git: manual\nsecrets:\n  guardrails: true\n  deny:\n    - 'acme-vault/**'\n",
    );

    const refusal = await guardPiToolCall(
      context,
      "edit",
      {
        path: configPath,
        edits: [
          { oldText: "git: manual", newText: "git: auto" },
          { oldText: "  deny:\n    - 'acme-vault/**'\n", newText: "" },
        ],
      },
      { cwd: repo },
    );

    expect(refusal).toContain("change: deny pattern removed: acme-vault/**");
  });

  test("lets an edit of another key through", async () => {
    const { repo, context, configPath } = await policyFixture(
      "git: manual\nsecrets:\n  guardrails: true\n",
    );

    expect(
      await guardPiToolCall(
        context,
        "edit",
        { path: configPath, edits: [{ oldText: "git: manual", newText: "git: auto" }] },
        { cwd: repo },
      ),
    ).toBeNull();
  });
});

describe("guardPiToolCall commit attribution", () => {
  test("blocks a commit with a model co-author trailer", async () => {
    const { repo, context } = await fixture();
    const command = 'git commit -m "fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>"';

    const refusal = await guardPiToolCall(context, "bash", { command }, { cwd: repo });

    expect(refusal).not.toBeNull();
    expect(refusal).toBe(await openCodeRefusal(context, "bash", { command }));
  });

  test("lets an ordinary commit through", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "bash", { command: 'git commit -m "fix"' }, { cwd: repo }),
    ).toBeNull();
  });
});

describe("guardPiToolCall artifact writes", () => {
  test("a repository whose path extends the companion's name is not the companion", async () => {
    const root = await createTempDir("pi-hooks-sibling-");
    tempRoots.push(root);
    const companion = path.join(root, "acme");
    const repo = path.join(root, "acme-app");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    const context = await withEnv(
      {
        ...noLaunchEnvironment(),
        MATE_ARTIFACT_PATH: companion,
        MATE_REPO_PATH: repo,
        MATE_REPO_ID: "acme",
        MATE_POLICY_JSON: "{}",
        MATE_GIT_AUTO_MODE: "0",
      },
      async () => readContext(process.env, repo),
    );

    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: path.join(repo, "docs", "plan.md"), content: "# plan" },
        { cwd: repo },
      ),
    ).toContain("guardrail");
  });

  test("blocks a write of a plan document into the repository", async () => {
    const { repo, context } = await fixture();
    const target = path.join(repo, "docs", "plan.md");

    const refusal = await guardPiToolCall(
      context,
      "write",
      { path: target, content: "# plan" },
      { cwd: repo },
    );

    expect(refusal).toContain("guardrail");
    expect(refusal).toBe(await openCodeRefusal(context, "write", { filePath: target }));
  });

  test("blocks an edit of one too", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "edit",
        { path: path.join(repo, "spec.md"), edits: [{ oldText: "a", newText: "b" }] },
        { cwd: repo },
      ),
    ).toContain("guardrail");
  });

  test("allows source writes and gitignored notes", async () => {
    const { repo, context } = await fixture();
    await fs.writeFile(path.join(repo, ".gitignore"), "local-notes.md\n", "utf8");

    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: path.join(repo, "src", "main.ts"), content: "x" },
        { cwd: repo },
      ),
    ).toBeNull();
    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: path.join(repo, "local-notes.md"), content: "x" },
        { cwd: repo },
      ),
    ).toBeNull();
  });

  test("a relative path resolves against pi's working directory, not the repository root", async () => {
    const { repo, companion, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "write",
        { path: "notes.md", content: "x" },
        { cwd: companion },
      ),
    ).toBeNull();
    expect(
      await guardPiToolCall(context, "write", { path: "notes.md", content: "x" }, { cwd: repo }),
    ).toContain("guardrail");
  });

  test("a companion-scope session has no repository to protect", async () => {
    const { companion, context } = await fixture();

    expect(
      await guardPiToolCall(
        { ...context, repositoryPath: "", repositoryId: "" },
        "write",
        { path: path.join(companion, "spec.md"), content: "x" },
        { cwd: companion },
      ),
    ).toBeNull();
  });
});

describe("guardPiToolCall scope", () => {
  test("does not check tools it has no mapping for", async () => {
    const { repo, context } = await fixture();

    for (const tool of ["mcp__docs__fetch", "web_fetch", "find", "ls"]) {
      expect(
        await guardPiToolCall(context, tool, { path: path.join(repo, ".env") }, { cwd: repo }),
      ).toBeNull();
    }
  });

  test("tolerates a call without input", async () => {
    const { repo, context } = await fixture();

    expect(await guardPiToolCall(context, "read", undefined, { cwd: repo })).toBeNull();
  });
});

const GITHUB_TOKEN = ["ghp", "wWPw5k4aXcaT4fNP0UcnZwJUVFk6LO0pINUx"].join("_");
const SECRET_REFUSAL = "secret files are off-limits";

describe("guardPiToolCall normalizes paths the way pi does", () => {
  const secretCalls = (target: string) =>
    [
      ["read", { path: target }],
      ["write", { path: target, content: "A=1" }],
      ["edit", { path: target, edits: [{ oldText: "A", newText: "B" }] }],
      ["grep", { pattern: "KEY", path: target }],
    ] as const;

  test("a leading @ names the same file: read, write, edit and grep all stay blocked", async () => {
    const { repo, context } = await fixture();

    for (const target of ["@.env", `@${path.join(repo, ".env")}`, "@.ENV"]) {
      for (const [tool, input] of secretCalls(target)) {
        const refusal = await guardPiToolCall(context, tool, input, { cwd: repo });
        expect([tool, target, refusal]).toEqual([
          tool,
          target,
          expect.stringContaining(SECRET_REFUSAL),
        ]);
      }
    }
  });

  test("only one @ is stripped, as pi does: @@.env is a different file than .env", async () => {
    const { repo, context } = await fixture();

    expect(await guardPiToolCall(context, "read", { path: "@@.env" }, { cwd: repo })).toBeNull();
    expect(
      await guardPiToolCall(context, "read", { path: "@notes.txt" }, { cwd: repo }),
    ).toBeNull();
    expect(
      await guardPiToolCall(context, "read", { path: "@.env.example" }, { cwd: repo }),
    ).toBeNull();
  });

  test("a Unicode space is read as the ordinary space pi opens", async () => {
    const { root, companion, context } = await fixture();
    const spaced = path.join(root, "my companion");
    await fs.mkdir(spaced, { recursive: true });
    const spacedContext = { ...context, companionPath: spaced };
    const nbsp = path.join(root, "my\u00A0companion", "notes.md");
    const narrow = path.join(root, "my\u202Fcompanion", "notes.md");

    for (const target of [nbsp, narrow, `@${nbsp}`]) {
      const clean = await guardPiToolCall(
        spacedContext,
        "write",
        { path: target, content: "clean notes" },
        { cwd: companion },
      );
      const leaking = await guardPiToolCall(
        spacedContext,
        "write",
        { path: target, content: `token: ${GITHUB_TOKEN}` },
        { cwd: companion },
      );
      expect(clean).toBeNull();
      expect(leaking).toContain("@secretlint/secretlint-rule-github");
    }
  });

  test("~ and ~/ expand to the home folder", async () => {
    const { root, repo, companion, context } = await fixture();

    await withEnv("HOME", root, async () => {
      expect(
        await guardPiToolCall(context, "read", { path: "~/repo/.env" }, { cwd: companion }),
      ).toContain(SECRET_REFUSAL);
      expect(
        await guardPiToolCall(context, "read", { path: "@~/repo/.env" }, { cwd: companion }),
      ).toContain(SECRET_REFUSAL);
      expect(
        await guardPiToolCall(
          context,
          "write",
          { path: "~/companion/notes.md", content: "clean notes" },
          { cwd: repo },
        ),
      ).toBeNull();
      expect(
        await guardPiToolCall(
          context,
          "write",
          { path: "~/companion/notes.md", content: `token: ${GITHUB_TOKEN}` },
          { cwd: repo },
        ),
      ).toContain("@secretlint/secretlint-rule-github");
      expect(
        await guardPiToolCall(
          context,
          "grep",
          { pattern: "KEY", path: "~", glob: ".env*" },
          { cwd: repo },
        ),
      ).toContain(SECRET_REFUSAL);
    });
  });

  test("a file: URL names the file it points at", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(
        context,
        "read",
        { path: `file://${path.join(repo, ".env")}` },
        { cwd: repo },
      ),
    ).toContain(SECRET_REFUSAL);
  });

  test("an ordinary relative path still resolves against the working directory", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "read", { path: "src/main.ts" }, { cwd: repo }),
    ).toBeNull();
    expect(await guardPiToolCall(context, "read", { path: "./.env" }, { cwd: repo })).toContain(
      SECRET_REFUSAL,
    );
  });
});

describe("guardPiToolCall covers pi's powershell tool like bash", () => {
  test("blocks a shell command that reads a secret file", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "powershell", { command: "Get-Content .env" }, { cwd: repo }),
    ).toContain(SECRET_REFUSAL);
  });

  test("blocks a commit with a model co-author trailer, with the refusal the bash tool gives", async () => {
    const { repo, context } = await fixture();
    const command = 'git commit -m "fix\n\nCo-Authored-By: Claude <noreply@anthropic.com>"';

    const refusal = await guardPiToolCall(context, "powershell", { command }, { cwd: repo });

    expect(refusal).not.toBeNull();
    expect(refusal).toBe(await guardPiToolCall(context, "bash", { command }, { cwd: repo }));
  });

  test("lets an ordinary command through", async () => {
    const { repo, context } = await fixture();

    expect(
      await guardPiToolCall(context, "powershell", { command: "Get-ChildItem src" }, { cwd: repo }),
    ).toBeNull();
  });

  test("find and ls stay unchecked: they reveal names, as OpenCode's glob and list do", async () => {
    const { repo, context } = await fixture();

    for (const tool of ["find", "ls"]) {
      expect(await guardPiToolCall(context, tool, { path: repo }, { cwd: repo })).toBeNull();
    }
  });
});

describe("guardPiToolCall reads powershell commands with PowerShell's syntax", () => {
  test("a backslash path names the same file as the slash path", async () => {
    const { repo, context } = await fixture();

    for (const command of [
      "Get-Content .\\.env",
      "gc C:\\repo\\.env",
      `Get-Content ${repo.split("/").join("\\")}\\.env`,
      'Get-Content ".\\config\\.env"',
    ]) {
      const refusal = await guardPiToolCall(context, "powershell", { command }, { cwd: repo });
      expect([command, refusal]).toEqual([command, expect.stringContaining(SECRET_REFUSAL)]);
    }
  });

  test("a backtick-n or backtick-r newline starts a real line, so a trailer after it is seen", async () => {
    const { repo, context } = await fixture();
    for (const escape of ["`n", "`r", "`r`n"]) {
      const command = `git commit -m "fix${escape}${escape}Co-Authored-By: Claude <noreply@anthropic.com>"`;

      const refusal = await guardPiToolCall(context, "powershell", { command }, { cwd: repo });

      expect([escape, refusal === null]).toEqual([escape, false]);
    }
  });

  test("ordinary PowerShell with backslashes and escapes is not blocked", async () => {
    const { repo, context } = await fixture();

    for (const command of [
      "Get-ChildItem .\\src\\components",
      'git commit -m "fix`n`nbody text"',
      "Get-Content .\\README.md",
    ]) {
      expect(await guardPiToolCall(context, "powershell", { command }, { cwd: repo })).toBeNull();
    }
  });

  test("bash keeps its own parsing: a backslash there is an escape, not a separator", async () => {
    const { repo, context } = await fixture();
    const command = 'git commit -m "fix`n`nCo-Authored-By: Claude <noreply@anthropic.com>"';

    expect(await guardPiToolCall(context, "bash", { command }, { cwd: repo })).toBeNull();
  });
});
