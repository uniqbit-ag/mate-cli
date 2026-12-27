import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { initRepo } from "../../test/git-checkouts";
import { ARTIFACT_REFUSAL_HEADLINE } from "../runtime/artifact-refusal";
import { MATE_ENV } from "../runtime/env-names";
import { physicalPath } from "../runtime/physical-path";
import { companionFrameworkConfigPath } from "../runtime/policy";
import { writeProjectionPair, type MateProjection } from "../runtime/projection";
import { companionLinkPath, repoLocalRegistryPath } from "../runtime/repo-local";
import { artifactLikePath, evaluate } from "./validate-artifact-path";

const tempRoots: string[] = [];

const CASE_INSENSITIVE_FS = (() => {
  const probe = fsSync.mkdtempSync(path.join(os.tmpdir(), "mate-case-probe-"));
  try {
    return fsSync.existsSync(path.join(path.dirname(probe), path.basename(probe).toUpperCase()));
  } finally {
    fsSync.rmSync(probe, { recursive: true, force: true });
  }
})();

/** Bash reads an unquoted backslash as an escape, so an agent spells a Windows path with `/`. */
const inBash = (file: string) => file.replaceAll(path.sep, "/");

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function initGitRepo(root: string): Promise<void> {
  spawnSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
}

function withoutMateEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = { ...env };
  for (const name of Object.values(MATE_ENV)) delete clean[name];
  return clean;
}

async function wrapRepo(
  repoRoot: string,
  companionPath: string,
  stamp = "deadbeef",
): Promise<void> {
  const registryPath = repoLocalRegistryPath(repoRoot);
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  await fs.writeFile(registryPath, "companions: []\n", "utf8");
  const projection: MateProjection = {
    version: "0.0.0",
    companionPath,
    repositoryPath: repoRoot,
    repositoryId: "acme",
    wrapperBinPath: path.join(companionPath, "wrappers", "bin"),
    reactDoctorBinPath: path.join(companionPath, "react-doctor"),
  };
  writeProjectionPair(repoRoot, { stamp, projection });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("validate-artifact-path hook module", () => {
  test("fails open when neither the environment nor a projection resolves", async () => {
    const bare = await makeTempDir("mate-hook-unwrapped-");
    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: "/anywhere/design.md" } },
      {},
      bare,
    );
    expect(result.exitCode).toBe(0);
  });

  test("blocks an artifact write in a wrapped repository with an empty environment", async () => {
    const repo = await makeTempDir("mate-hook-wrapped-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "design.md") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(companion);
  });

  test("keeps guarding when the projection stamp does not match", async () => {
    const repo = await makeTempDir("mate-hook-stale-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion, "written-by-another-mate");

    expect(
      (
        await evaluate(
          { tool_name: "Write", tool_input: { file_path: path.join(repo, "design.md") } },
          {},
          repo,
        )
      ).exitCode,
    ).toBe(2);
  });

  test("blocks a commit with a model co-author trailer in a wrapped repository", async () => {
    const repo = await makeTempDir("mate-hook-attribution-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);

    const trailer = "Co-Authored-By: Claude <noreply@anthropic.com>";
    const bash = (command: string) =>
      evaluate({ tool_name: "Bash", tool_input: { command } }, {}, repo);

    const refused = await bash(`git commit -m "fix: x" -m "${trailer}"`);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("No commit was created");

    const redirected = await bash(`git commit -m "${trailer}" > design.md`);
    expect(redirected.stderr).toContain("No commit was created");

    const secret = await bash(`git commit -m "${trailer}" && cat .env`);
    expect(secret.stderr).toContain("secret files are off-limits");

    expect((await bash(`git commit -m "Co-Authored-By: Jane <jane@acme.example>"`)).exitCode).toBe(
      0,
    );
  });

  test("the launch environment outranks the projection", async () => {
    const repo = await makeTempDir("mate-hook-outranks-");
    const launched = path.join(repo, "launched");
    const projected = path.join(repo, "projected");
    await fs.mkdir(launched, { recursive: true });
    await fs.mkdir(projected, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, projected);

    const env = { MATE_ARTIFACT_PATH: launched, MATE_REPO_PATH: repo };
    expect(
      (
        await evaluate(
          { tool_name: "Write", tool_input: { file_path: path.join(launched, "design.md") } },
          env,
          repo,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await evaluate(
          { tool_name: "Write", tool_input: { file_path: path.join(projected, "design.md") } },
          env,
          repo,
        )
      ).exitCode,
    ).toBe(2);
  });

  test("allows writes under the companion path", async () => {
    const repo = await makeTempDir("mate-hook-companion-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(companion, "design.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test.skipIf(process.platform !== "win32")(
    "on Windows, judges a Git Bash `/c/...` path as the drive path it names",
    async () => {
      const repo = await makeTempDir("mate-hook-git-bash-");
      const companion = await makeTempDir("mate-hook-git-bash-companion-");
      await initGitRepo(repo);
      const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };
      const gitBash = (file: string) =>
        file
          .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
          .replaceAll("\\", "/");
      const inCompanion = gitBash(path.join(companion, "design.md"));

      const write = { tool_name: "Write", tool_input: { file_path: inCompanion } };
      expect((await evaluate(write, env, repo)).exitCode).toBe(0);
      const redirect = { tool_name: "Bash", tool_input: { command: `printf x > ${inCompanion}` } };
      expect((await evaluate(redirect, env, repo)).exitCode).toBe(0);
      const inRepo = gitBash(path.join(repo, "design.md"));
      const refused = await evaluate(
        { tool_name: "Write", tool_input: { file_path: inRepo } },
        env,
        repo,
      );
      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain(path.join(companion, "design.md"));
    },
  );

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "allows companion writes when the configured path spells the companion with another case than disk",
    async () => {
      const repo = await makeTempDir("mate-hook-case-");
      const companion = await makeTempDir("mate-hook-case-companion-");
      await initGitRepo(repo);
      // The launch environment names the companion as typed (say, from a
      // hand-edited config), while the on-disk spelling differs in case. The
      // real hook runs under node, whose non-native `fs.realpathSync` keeps
      // the typed case, so the shim is spawned the way hooks.json runs it.
      const configured = path.join(path.dirname(companion), path.basename(companion).toUpperCase());
      const shim = path.resolve(
        import.meta.dir,
        "../../claude-plugin/hooks/validate-artifact-path.mjs",
      );
      const runHook = (file_path: string) =>
        spawnSync("node", [shim], {
          input: JSON.stringify({ tool_name: "Write", tool_input: { file_path }, cwd: repo }),
          encoding: "utf8",
          cwd: repo,
          env: {
            ...withoutMateEnv(process.env),
            MATE_ARTIFACT_PATH: configured,
            MATE_REPO_PATH: repo,
          },
        });

      const allowed = runHook(path.join(companion, "design.md"));
      expect(allowed.status).toBe(0);
      expect(allowed.stderr).toBe("");
      const refused = runHook(path.join(repo, "design.md"));
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
    },
    20000,
  );

  test("refuses the same writes when the companion's writePolicy allows docs/**", async () => {
    const repo = await makeTempDir("mate-hook-write-policy-");
    const companion = await makeTempDir("mate-hook-write-policy-companion-");
    await initGitRepo(repo);
    const plan = path.join(repo, "docs", "plans", "acme.md");
    const calls = [
      { tool_name: "Write", tool_input: { file_path: plan } },
      { tool_name: "Write", tool_input: { file_path: "docs/specs/acme.ts" } },
      { tool_name: "Bash", tool_input: { command: `echo acme > "${plan}"` } },
    ];
    const judge = () =>
      Promise.all(
        calls.map((call) =>
          evaluate(call, { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo }, repo),
        ),
      );

    const without = await judge();
    const configPath = companionFrameworkConfigPath(companion);
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, 'writePolicy:\n  allowWorkingRepoPaths: ["docs/**"]\n', "utf8");

    expect(without.map((result) => result.exitCode)).toEqual([2, 2, 2]);
    expect(await judge()).toEqual(without);
  });

  test("allows non-artifact source writes to the working repo", async () => {
    const repo = await makeTempDir("mate-hook-source-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "src", "index.ts") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("repo under a marker folder: allows a plain source write", async () => {
    const root = await makeTempDir("mate-hook-marker-");
    const repo = path.join(root, "specs", "acme-app");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "src", "new.ts") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(0);
  });

  test("repo under a marker folder: still refuses artifact paths below the repo root", async () => {
    const root = await makeTempDir("mate-hook-marker-block-");
    const repo = path.join(root, "specs", "acme-app");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);

    for (const filePath of [
      path.join(repo, "openspec", "changes", "acme", "proposal.md"),
      path.join(repo, "specs", "notes.ts"),
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: filePath } },
        {},
        repo,
      );
      expect(result.exitCode).toBe(2);
    }
  });

  test("allows README.md writes to the working repo", async () => {
    const repo = await makeTempDir("mate-hook-readme-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "README.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("letter case: refuses a write that resolves into a differently-cased marker folder", async () => {
    const repo = await makeTempDir("mate-hook-case-marker-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "docs", "Specs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "Specs", "seed.ts"), "seed\n", "utf8");

    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: path.join(repo, "docs", "specs", "notes.ts") },
      },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
  });

  test("letter case: allows a README.md write over an on-disk readme.md", async () => {
    const repo = await makeTempDir("mate-hook-case-readme-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.writeFile(path.join(repo, "readme.md"), "existing\n", "utf8");

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "README.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("letter case: matches markers case-sensitively", () => {
    expect(artifactLikePath("/src/Changes/x.ts")).toBe(false);
    expect(artifactLikePath("/docs/Specs/x.ts")).toBe(false);
    expect(artifactLikePath("/src/OpenSpec/x.ts")).toBe(false);
    expect(artifactLikePath("/openspec/changes/x.ts")).toBe(true);
    expect(artifactLikePath("/docs/specs/x.ts")).toBe(true);
    expect(artifactLikePath("/acme/readme.md")).toBe(false);
    expect(artifactLikePath("/acme/Notes.MD")).toBe(true);
  });

  test("letter case: allows new files in ordinary PascalCase folders", async () => {
    const repo = await makeTempDir("mate-hook-case-pascal-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    for (const folder of ["Changes", "Specs", "OpenSpec"]) {
      const result = await evaluate(
        {
          tool_name: "Write",
          tool_input: { file_path: path.join(repo, "src", "features", folder, "ChangeList.tsx") },
        },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(0);
    }
  });

  test("letter case: refuses a lowercase marker folder", async () => {
    const repo = await makeTempDir("mate-hook-case-lower-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: path.join(repo, "openspec", "changes", "x.ts") },
      },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
  });

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "letter case: refuses a typed PascalCase spelling that resolves to a lowercase marker folder",
    async () => {
      const repo = await makeTempDir("mate-hook-case-resolved-");
      const companion = path.join(repo, "companion");
      await fs.mkdir(companion, { recursive: true });
      await initGitRepo(repo);
      await fs.mkdir(path.join(repo, "specs"), { recursive: true });
      await fs.writeFile(path.join(repo, "specs", "seed.ts"), "seed\n", "utf8");

      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: path.join(repo, "Specs", "notes.ts") } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(2);
    },
  );

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "letter case: the docs exemption does not cover a spelling that is itself a marker",
    async () => {
      const repo = await makeTempDir("mate-hook-case-docs-typed-");
      const companion = path.join(repo, "companion");
      await fs.mkdir(companion, { recursive: true });
      await initGitRepo(repo);
      await fs.mkdir(path.join(repo, "Docs"), { recursive: true });
      await fs.writeFile(path.join(repo, "Docs", "package.json"), "{}\n", "utf8");

      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: path.join(repo, "docs", "specs", "a.ts") } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(2);
    },
  );

  test("refuses a write through a link out of product documentation into a marker folder", async () => {
    const repo = await makeTempDir("mate-hook-docs-link-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "openspec", "changes"), { recursive: true });
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "package.json"), "{}\n", "utf8");
    await fs.symlink(path.join(repo, "openspec", "changes"), path.join(repo, "docs", "link"));
    await fs.symlink(path.join(repo, "openspec", "changes"), path.join(repo, "storybook"));

    for (const target of [
      path.join(repo, "docs", "link", "notes.ts"),
      path.join(repo, "storybook", "notes.ts"),
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: target } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(2);
    }
  });

  test("letter case: a `Docs` folder is not the docs exemption", async () => {
    const repo = await makeTempDir("mate-hook-case-docs-capital-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "Docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "Docs", "package.json"), "{}\n", "utf8");

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "Docs", "plan.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
  });

  test("refuses a marker folder above the cwd when the repository root is not configured", async () => {
    const repo = await makeTempDir("mate-hook-cwd-subfolder-");
    const companion = await makeTempDir("mate-hook-cwd-subfolder-companion-");
    await initGitRepo(repo);
    const specs = path.join(repo, "specs");
    await fs.mkdir(specs, { recursive: true });

    const refused = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(specs, "notes.ts") } },
      { MATE_ARTIFACT_PATH: companion },
      specs,
    );
    expect(refused.exitCode).toBe(2);

    const allowed = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "src", "notes.ts") } },
      { MATE_ARTIFACT_PATH: companion },
      specs,
    );
    expect(allowed.exitCode).toBe(0);
  });

  test("resolves relative targets against the cwd, not the git toplevel, when the root is not configured", async () => {
    const repo = await makeTempDir("mate-hook-cwd-relative-");
    const companion = await makeTempDir("mate-hook-cwd-relative-companion-");
    await initGitRepo(repo);
    const specs = path.join(repo, "specs");
    await fs.mkdir(specs, { recursive: true });
    const env = { MATE_ARTIFACT_PATH: companion };

    const bash = await evaluate(
      { tool_name: "Bash", tool_input: { command: "echo hi > README.md" } },
      env,
      specs,
    );
    expect(bash.exitCode).toBe(2);
    expect(bash.stderr).toContain(path.join(await fs.realpath(specs), "README.md"));

    const write = await evaluate(
      { tool_name: "Write", tool_input: { file_path: "notes.ts" } },
      env,
      specs,
    );
    expect(write.exitCode).toBe(2);
  });

  test("falls back to cwd as the root when cwd is not inside a git repository", async () => {
    const parent = await makeTempDir("mate-hook-cwd-nogit-");
    const companion = await makeTempDir("mate-hook-cwd-nogit-companion-");
    const cwd = path.join(parent, "specs");
    await fs.mkdir(cwd, { recursive: true });

    const allowed = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(cwd, "notes.ts") } },
      { MATE_ARTIFACT_PATH: companion },
      cwd,
    );
    expect(allowed.exitCode).toBe(0);

    const refused = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(cwd, "specs", "notes.ts") } },
      { MATE_ARTIFACT_PATH: companion },
      cwd,
    );
    expect(refused.exitCode).toBe(2);
  });

  test("allows gitignored working-repo artifact paths", async () => {
    const repo = await makeTempDir("mate-hook-ignored-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "scratch"), { recursive: true });
    await fs.writeFile(path.join(repo, ".gitignore"), "scratch/*.md\n", "utf8");

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "scratch", "note.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("allows a gitignored `..`-named artifact file directly under the repo root", async () => {
    const repo = await makeTempDir("mate-hook-ignored-dotdot-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.writeFile(path.join(repo, ".gitignore"), "..x.md\n", "utf8");

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "..x.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("blocks non-gitignored working-repo artifact paths", async () => {
    const repo = await makeTempDir("mate-hook-blocked-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "scratch", "note.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
  });

  test("notes the companion CLAUDE.md location when blocking CLAUDE.md", async () => {
    const repo = await makeTempDir("mate-hook-claudemd-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "CLAUDE.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`${companion}/CLAUDE.md`);
  });

  test("explains a relative redirect after cd into the companion", async () => {
    const repo = await makeTempDir("mate-hook-cd-");
    const companion = await makeTempDir("mate-hook-cd-companion-");
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Bash", tool_input: { command: `cd ${companion} && cat > notes/handoff.md` } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      ` resolved:  ${physicalPath(path.join(repo, "notes", "handoff.md"))}`,
    );
    expect(result.stderr).toContain("Relative paths resolve against the working repository");
    expect(result.stderr).toContain("`cd` is not followed");
    expect(result.stderr).toContain(` suggested: ${path.join(companion, "notes", "handoff.md")}`);
  });

  test("suggests a companion path for an absolute in-repo target", async () => {
    const repo = await makeTempDir("mate-hook-abs-");
    const companion = await makeTempDir("mate-hook-abs-companion-");
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "scratch", "plan.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(` suggested: ${path.join(companion, "scratch", "plan.md")}`);
    expect(result.stderr).not.toContain("resolved:");
    expect(result.stderr).not.toContain("Relative paths resolve");
  });

  test("suggests nothing for a target outside the working repo", async () => {
    const repo = await makeTempDir("mate-hook-out-");
    const companion = await makeTempDir("mate-hook-out-companion-");
    const elsewhere = await makeTempDir("mate-hook-out-elsewhere-");
    await initGitRepo(repo);

    const result = await evaluate(
      {
        tool_name: "Bash",
        tool_input: { command: `echo x > ${inBash(path.join(elsewhere, "notes.md"))}` },
      },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(` companion: ${companion}`);
    expect(result.stderr).not.toContain("suggested:");
  });

  async function bash(command: string) {
    const repo = await makeTempDir("mate-hook-vars-");
    const companion = await makeTempDir("mate-hook-vars-companion-");
    const elsewhere = await makeTempDir("mate-hook-vars-elsewhere-");
    initRepo(repo);
    const vars = (text: string) =>
      text
        .replaceAll("<companion>", inBash(companion))
        .replaceAll("<elsewhere>", inBash(elsewhere));
    const result = await evaluate(
      { tool_name: "Bash", tool_input: { command: vars(command) } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    return { ...result, repo, companion, elsewhere };
  }

  const bashVerdict = async (command: string) => (await bash(command)).exitCode;

  describe("heredoc bodies", () => {
    test("ignores redirect-like text in a heredoc body", async () => {
      const command = [
        "cat >> src/app.ts <<'EOF'",
        "const files = roots.flatMap((root) =>",
        '  ["CLAUDE.md", "AGENTS.md"].map((name) => path.join(root, name)),',
        ");",
        "echo notes > scratch/plan.md",
        "EOF",
      ].join("\n");
      expect(await bashVerdict(command)).toBe(0);
    });

    test("still judges a redirect after the heredoc marker", async () => {
      expect(await bashVerdict("cat <<'EOF' > notes/x.md\nbody\nEOF")).toBe(2);
    });

    test("still judges a redirect before the heredoc marker", async () => {
      expect(await bashVerdict("cat > notes/x.md <<EOF\nbody\nEOF")).toBe(2);
    });

    test("still judges a redirect after the heredoc ends", async () => {
      expect(await bashVerdict("cat <<EOF | sort\nbody\nEOF\necho x > notes/x.md")).toBe(2);
    });

    test("does not pair a line-end redirect with a later line", async () => {
      expect(await bashVerdict("node -e 'a =>\nnotes.md'")).toBe(0);
    });

    test("does not pair a line-end tee with a later line", async () => {
      expect(await bashVerdict("echo hi | tee\nnotes.md")).toBe(0);
    });

    test("ignores a body whose marker sits in a quoted substitution", async () => {
      const command = [
        `bun -e "$(cat <<'EOF'`,
        "writeFileSync(`${C}a.md`, x) // > ${C}a.md",
        "EOF",
        ')"',
      ].join("\n");
      expect(await bashVerdict(command)).toBe(0);
    });

    test("judges a redirect after a marker inside a string that spans lines", async () => {
      expect(await bashVerdict('echo "\n<<EOF"\ncat > notes/x.md')).toBe(2);
    });

    test("judges a heredoc body fed to a shell", async () => {
      expect(await bashVerdict("bash <<'EOF'\ncat > notes/x.md\nEOF")).toBe(2);
    });
  });

  describe("quoted text in Bash commands", () => {
    test("ignores a redirect named in quoted evidence", async () => {
      expect(
        await bashVerdict('mate friction report --evidence "printf > notes/x.md was refused"'),
      ).toBe(0);
    });

    test.each([
      'printf x > "notes/x.md"',
      'echo "$(cat > notes/x.md)"',
      "echo `cat > notes/x.md`",
      "# don't touch notes\ncat > notes/x.md",
      "echo `# it's`\ncat > notes/x.md",
      "(echo)#it's\ncat > notes/x.md",
      "echo $'it\\'s' > notes/x.md",
      "cat > notes/x.md\\\n",
      "sh -c 'cat > notes/x.md'",
      "sh -c 'cat' > notes/x.md",
      "dash -c 'cat > notes/x.md'",
      "ksh -c 'cat > notes/x.md'",
      "su -c 'cat > notes/x.md'",
      "bash --norc -c 'cat > notes/x.md'",
      "bash -O extglob -c 'cat > notes/x.md'",
      "sh -c -- 'cat > notes/x.md'",
      "sh -c $'cat > notes/x.md'",
      "eval 'cat > notes/x.md'",
      "find . -exec sh -c 'cat > notes/x.md' \\;",
      "eval cat \\> notes/x.md",
      "echo 'cat > notes/x.md' | sh",
      "sh <<< 'cat > notes/x.md'",
      `bash -c "$(printf 'cat > notes/x.md')"`,
    ])("judges the redirect in %j", async (command) => {
      expect(await bashVerdict(command)).toBe(2);
    });

    test.each(['git commit -m "fix: write > notes/x.md"', "grep -c '> notes/x.md' README.md"])(
      "ignores the quoted redirect in %j",
      async (command) => {
        expect(await bashVerdict(command)).toBe(0);
      },
    );
  });

  describe("comments and arithmetic in Bash commands", () => {
    test.each([
      ["echo $(date)#1 > notes/x.md", 2],
      ["echo `id`#1 > notes/x.md", 2],
      ["echo a\\ #b > notes/x.md", 2],
      ["echo $((1+2))#b > notes/x.md", 2],
      ["k=${l%% #*}; echo hi > notes/x.md", 2],
      ["echo a # > notes/x.md", 0],
      ["(echo a)#x > notes/x.md", 0],
    ])("starts a comment only at a word start in %j", async (command, exitCode) => {
      expect(await bashVerdict(command)).toBe(exitCode);
    });

    test.each([
      ["echo hi `# why` > notes/x.md", 2],
      ["echo hi `# > notes/x.md` ", 0],
    ])("ends a comment where the shell does in %j", async (command, exitCode) => {
      expect(await bashVerdict(command)).toBe(exitCode);
    });

    test.each([
      ['echo "$((cat > notes/x.md) </dev/null; true)"', 2],
      ["echo $((2 > 1)) notes/x.md", 0],
      ["echo $(( (2 > 1) + 1 )) notes/x.md", 0],
    ])("reads $(( as arithmetic only when )) closes it in %j", async (command, exitCode) => {
      expect(await bashVerdict(command)).toBe(exitCode);
    });
  });

  describe("redirect and tee forms", () => {
    test.each([
      "echo hi >| notes/x.md",
      'printf x > "openspec/specs/a b.md"',
      "echo x | tee -i notes/x.md",
      "echo x | tee out.txt notes/x.md",
    ])("judges the target in %j", async (command) => {
      expect(await bashVerdict(command)).toBe(2);
    });

    test.each(["tee out.txt < notes/x.md", 'tee out.txt <<< "see notes/x.md"'])(
      "ignores the input of %j",
      async (command) => {
        expect(await bashVerdict(command)).toBe(0);
      },
    );
  });

  describe("refusals of nested shells that main made", () => {
    test.each([
      "ash -c 'cat > notes/x.md'",
      "busybox ash -c 'cat > notes/x.md'",
      "mksh -c 'cat > notes/x.md'",
      "yash -c 'cat > notes/x.md'",
      "posh -c 'cat > notes/x.md'",
      "csh -c 'cat > notes/x.md'",
      "/bin/tcsh -c 'cat > notes/x.md'",
      "fish -c 'cat > notes/x.md'",
      "nice -n 5 bash -c 'cat > notes/x.md'",
      "timeout 5 sh -c 'cat > notes/x.md'",
      "sudo -u acme bash -c 'cat > notes/x.md'",
      "su - acme -c 'cat > notes/x.md'",
      "docker exec acme sh -c 'cat > notes/x.md'",
      "xargs -I{} sh -c 'cat > notes/x.md'",
    ])("judges the redirect in %j", async (command) => {
      expect(await bashVerdict(command)).toBe(2);
    });
  });

  describe("Markdown target word", () => {
    test("ignores a temporary file beside a Markdown file", async () => {
      expect(await bashVerdict("cat > notes/MEMORY.md.tmp")).toBe(0);
    });

    test("judges a Markdown tee target before a pipe", async () => {
      expect(await bashVerdict("echo x | tee notes/x.md| cat")).toBe(2);
    });
  });

  describe("shell variables in Bash targets", () => {
    test("judges a variable assigned in the command by the path it holds", async () => {
      const result = await bash('C=<companion>/openspec/changes/acme; printf x > "$C/proposal.md"');
      expect(result.exitCode).toBe(0);
    });

    test("names the expanded target when it lies outside both repositories", async () => {
      const { exitCode, stderr, elsewhere } = await bash("T=<elsewhere>; echo x > $T/a.md");
      expect(exitCode).toBe(2);
      expect(stderr).toContain(` target:    ${inBash(elsewhere)}/a.md`);
      expect(stderr).not.toContain("suggested:");
    });

    test("names an unassigned variable and suggests no path", async () => {
      const { exitCode, stderr, companion } = await bash('echo x > "$C/proposal.md"');
      expect(exitCode).toBe(2);
      expect(stderr).toContain(" target:    $C/proposal.md");
      expect(stderr).toContain("cannot expand $C");
      expect(stderr).toContain(`Use a literal absolute path under ${companion}.`);
      expect(stderr).not.toContain("resolved:");
      expect(stderr).not.toContain("suggested:");
    });

    test("keeps the verdict of an unresolved target as written", async () => {
      expect((await bash("echo x > $D/README.md")).exitCode).toBe(0);
    });

    test("does not let a prefix assignment reach the redirect", async () => {
      const { exitCode, stderr } = await bash("X=<companion> cat > $X/a.md");
      expect(exitCode).toBe(2);
      expect(stderr).toContain("cannot expand $X");
    });

    test("judges a single-quoted target as literal text", async () => {
      const { exitCode, stderr, repo } = await bash("C=<companion>; echo x > '$C/x.md'");
      expect(exitCode).toBe(2);
      expect(stderr).toContain(` resolved:  ${physicalPath(path.join(repo, "$C", "x.md"))}`);
    });

    test.each([
      ["a subshell", "C=\n(C=<companion>/)"],
      ["an || list", "C=\ntrue || C=<companion>/"],
      ["a pipeline stage", "C=\ntrue | C=<companion>/"],
      ["an && list", "C=\nfalse && C=<companion>/"],
      ["an && list across lines", "C=\nfalse &&\nC=<companion>/"],
      ["a background job", "C=\nC=<companion>/ &"],
      ["an if body", "C=\nif false\nthen\nC=<companion>/\nfi"],
      ["a while body", "C=\nwhile false\ndo\nC=<companion>/\ndone"],
      ["a group", "C=\nfalse && {\nC=<companion>/\n}"],
      ["a function body", "C=\nf() {\nC=<companion>/\n}"],
      ["a case branch", "C=\ncase x in y) C=<companion>/;; esac"],
      ["unset", "C=<companion>/\nunset C"],
      ["a for loop", "C=<companion>/\nfor C in ''; do :; done"],
      ["read", "C=<companion>/\nread C </dev/null"],
      ["a backtick span", "C=\nX=`true; C=<companion>/; true`"],
      ["a process substitution", "C=\ncat <(C=<companion>/) >/dev/null"],
      ["a heredoc the stripper misreads", "C=<companion>/ # <<EOF\nunset C\nEOF"],
    ])("refuses a target the shell writes in the repo after %s", async (_name, before) => {
      expect((await bash(`${before}\necho x > \${C}a.md`)).exitCode).toBe(2);
    });

    test("keeps the verdict as written when an unquoted value splits into words", async () => {
      expect((await bash("C='<companion>/ docs'\nprintf x | tee $C/a.md")).exitCode).toBe(2);
    });
  });

  test("allows gitignored bash tee targets in the working repo", async () => {
    const repo = await makeTempDir("mate-hook-bash-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "scratch"), { recursive: true });
    await fs.writeFile(path.join(repo, ".gitignore"), "scratch/*.md\n", "utf8");

    const result = await evaluate(
      { tool_name: "Bash", tool_input: { command: "printf hello | tee scratch/note.md" } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("blocks bash redirects that create working-repo artifacts", async () => {
    const repo = await makeTempDir("mate-hook-redirect-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const result = await evaluate(
      { tool_name: "Bash", tool_input: { command: "echo notes >> scratch/note.md" } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(2);
  });

  test("allows product documentation and storybook paths", async () => {
    const repo = await makeTempDir("mate-hook-docs-allow-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "apps", "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "apps", "docs", "package.json"), "{}\n", "utf8");
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "package.json"), "{}\n", "utf8");
    await initGitRepo(repo);

    for (const filePath of [
      path.join(repo, "apps", "docs", "content", "docs", "index.mdx"),
      path.join(repo, "docs", "content", "index.mdx"),
      path.join(repo, ".storybook", "preview.ts"),
      path.join(repo, "storybook", "intro.mdx"),
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: filePath } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(0);
    }
  });

  test("still blocks artifact folders under product docs", async () => {
    const repo = await makeTempDir("mate-hook-docs-block-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "apps", "docs-without-package"), { recursive: true });
    await initGitRepo(repo);

    for (const filePath of [
      path.join(repo, "apps", "docs-without-package", "guide.md"),
      path.join(repo, "docs", "usage.md"),
      path.join(repo, "docs", "decisions", "ADR-001.md"),
      path.join(repo, "docs", "prd", "new-feature.md"),
      path.join(repo, "docs", "usage", "tasks.md"),
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: filePath } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
    }
  });

  test("allows editing files already tracked in the working repo (product code)", async () => {
    const repo = await makeTempDir("mate-hook-tracked-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    const skillPath = path.join(repo, "src", "templates", "skills", "SKILL.md");
    await fs.mkdir(path.dirname(skillPath), { recursive: true });
    await fs.writeFile(skillPath, "packaged skill template\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    spawnSync(
      "git",
      ["-c", "user.name=Mate", "-c", "user.email=mate@example.test", "commit", "-qm", "initial"],
      { cwd: repo, stdio: "ignore" },
    );

    const result = await evaluate(
      { tool_name: "Edit", tool_input: { file_path: skillPath } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("allows a Write of a new SKILL.md a package ships", async () => {
    const repo = await makeTempDir("mate-hook-packaged-skill-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };

    for (const skillPath of [
      path.join(repo, "packages", "acme", "src", "templates", "skills", "acme-fix", "SKILL.md"),
      path.join(repo, "packages", "acme-plugin", "skills", "acme-fix", "SKILL.md"),
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: skillPath } },
        env,
      );
      expect(result.exitCode, skillPath).toBe(0);
    }
  });

  test("still blocks a new SKILL.md outside a package's skills, and other new files beside one", async () => {
    const repo = await makeTempDir("mate-hook-packaged-skill-block-");
    const companion = path.join(repo, "companion");
    const elsewhere = await makeTempDir("mate-hook-packaged-skill-other-");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await initGitRepo(elsewhere);
    const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };

    for (const filePath of [
      path.join(repo, "packages", "acme-plugin", "skills", "acme-fix", "references", "notes.md"),
      path.join(repo, "packages", "acme-plugin", "skills", "acme-fix", "skill.md"),
      path.join(repo, "packages", "acme-plugin", "skills", "SKILL.md"),
      path.join(repo, "packages", "acme-plugin", ".claude", "skills", "acme-fix", "SKILL.md"),
      path.join(repo, "packages", "acme-plugin", "skills", "changes", "acme-fix", "SKILL.md"),
      path.join(repo, "skills", "acme-fix", "SKILL.md"),
      path.join(repo, ".claude", "skills", "acme-fix", "SKILL.md"),
      path.join(elsewhere, "packages", "acme-plugin", "skills", "acme-fix", "SKILL.md"),
      "/packages/acme-plugin/skills/acme-fix/SKILL.md",
    ]) {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: filePath } },
        env,
      );
      expect(result.exitCode, filePath).toBe(2);
    }

    for (const command of [
      "echo x > packages/acme-plugin/skills/acme-fix/$D/SKILL.md",
      "echo x | tee packages/acme-plugin/skills/acme-fix/$D/SKILL.md",
    ]) {
      const result = await evaluate({ tool_name: "Bash", tool_input: { command } }, env, repo);
      expect(result.exitCode, command).toBe(2);
    }
  });

  test("allows a Write to a tracked `..`-named artifact file directly under the repo root", async () => {
    const repo = await makeTempDir("mate-hook-tracked-dotdot-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    const notePath = path.join(repo, "..x.md");
    await fs.writeFile(notePath, "tracked note\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    spawnSync(
      "git",
      ["-c", "user.name=Mate", "-c", "user.email=mate@example.test", "commit", "-qm", "initial"],
      { cwd: repo, stdio: "ignore" },
    );

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: notePath } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
    );
    expect(result.exitCode).toBe(0);
  });

  test("an inherited GIT_DIR does not change the tracked-path answer", async () => {
    const repo = await makeTempDir("mate-hook-git-dir-");
    const elsewhere = await makeTempDir("mate-hook-elsewhere-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await initGitRepo(elsewhere);
    const docPath = path.join(repo, "notes", "acme.md");
    await fs.mkdir(path.dirname(docPath), { recursive: true });
    await fs.writeFile(docPath, "tracked\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    spawnSync(
      "git",
      ["-c", "user.name=Mate", "-c", "user.email=mate@example.test", "commit", "-qm", "initial"],
      { cwd: repo, stdio: "ignore" },
    );

    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(elsewhere, ".git");
    try {
      const result = await evaluate(
        { tool_name: "Write", tool_input: { file_path: docPath } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(result.exitCode).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });

  test("allows editing existing working-repo artifact files, but still blocks Write", async () => {
    const repo = await makeTempDir("mate-hook-existing-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    const notePath = path.join(repo, "scratch", "note.md");
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    await fs.writeFile(notePath, "existing untracked artifact\n", "utf8");
    const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };

    expect(
      (await evaluate({ tool_name: "Edit", tool_input: { file_path: notePath } }, env)).exitCode,
    ).toBe(0);
    expect(
      (await evaluate({ tool_name: "Write", tool_input: { file_path: notePath } }, env)).exitCode,
    ).toBe(2);
    expect(
      (
        await evaluate(
          {
            tool_name: "Edit",
            tool_input: { file_path: path.join(repo, "scratch", "missing.md") },
          },
          env,
        )
      ).exitCode,
    ).toBe(2);
  });

  test("allows writes into Claude Code's own config directory (plan files)", async () => {
    const repo = await makeTempDir("mate-hook-config-dir-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    const home = await makeTempDir("mate-hook-home-");
    const configDir = await makeTempDir("mate-hook-config-");
    const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo, HOME: home };

    expect(
      (
        await evaluate(
          {
            tool_name: "Write",
            tool_input: { file_path: path.join(home, ".claude", "plans", "my-plan.md") },
          },
          env,
        )
      ).exitCode,
    ).toBe(0);

    expect(
      (
        await evaluate(
          {
            tool_name: "Write",
            tool_input: { file_path: path.join(configDir, "plans", "my-plan.md") },
          },
          { ...env, CLAUDE_CONFIG_DIR: configDir },
        )
      ).exitCode,
    ).toBe(0);

    expect(
      (
        await evaluate(
          {
            tool_name: "Write",
            tool_input: { file_path: path.join(home, ".claude", "plans", "my-plan.md") },
          },
          { ...env, CLAUDE_CONFIG_DIR: configDir },
        )
      ).exitCode,
    ).toBe(2);
  });

  test("a state root inside the repository named with a leading `..` still exempts nothing", async () => {
    const repo = await makeTempDir("mate-hook-state-root-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);

    const stateRoot = path.join(repo, "..notes");
    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: path.join(stateRoot, "specs", "spec.md") },
      },
      {},
      repo,
      { stateRoots: [stateRoot] },
    );
    expect(result.exitCode).toBe(2);
  });

  test("treats a write through the companion link as a companion write", async () => {
    const repo = await makeTempDir("mate-hook-link-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    await fs.symlink(companion, companionLinkPath(repo), "dir");

    const throughLink = path.join(
      companionLinkPath(repo),
      "openspec",
      "changes",
      "acme",
      "proposal.md",
    );
    expect(
      (await evaluate({ tool_name: "Write", tool_input: { file_path: throughLink } }, {}, repo))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await evaluate(
          { tool_name: "Write", tool_input: { file_path: path.join(repo, "proposal.md") } },
          {},
          repo,
        )
      ).exitCode,
    ).toBe(2);
  });

  test("a real directory named companion is judged as a Working Repository write", async () => {
    const repo = await makeTempDir("mate-hook-link-real-dir-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    await fs.mkdir(companionLinkPath(repo), { recursive: true });

    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: path.join(companionLinkPath(repo), "design.md") },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
  });

  test("a dangling companion link is judged by where it lands", async () => {
    const repo = await makeTempDir("mate-hook-link-dangling-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    await fs.symlink(path.join(repo, "missing"), companionLinkPath(repo), "dir");

    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: path.join(companionLinkPath(repo), "design.md") },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
  });

  test("judges an operator's own link by where it lands", async () => {
    const repo = await makeTempDir("mate-hook-operator-link-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.symlink(companion, path.join(repo, "artifacts"), "dir");

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(repo, "artifacts", "design.md") } },
      { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      repo,
    );
    expect(result.exitCode).toBe(0);
  });

  test("treats a write through a companion symlink into the repository as a repository write", async () => {
    const repo = await makeTempDir("mate-hook-companion-link-out-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    await fs.symlink(path.join(repo, "design.md"), path.join(companion, "notes.txt"));

    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: path.join(companion, "notes.txt") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);
    expect(result.stderr).toContain("design.md");

    expect(
      (
        await evaluate(
          { tool_name: "Write", tool_input: { file_path: path.join(companion, "real-notes.txt") } },
          {},
          repo,
        )
      ).exitCode,
    ).toBe(0);
  });

  test("refuses a Bash redirect whose `link/..` spells the companion but writes the repository", async () => {
    const repo = await makeTempDir("mate-hook-link-dotdot-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await initGitRepo(repo);
    await fs.symlink(path.join(repo, "docs"), path.join(companion, "lnk"), "dir");

    const env = { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo };
    const redirected = await evaluate(
      {
        tool_name: "Bash",
        // The path is spelled with `lnk/..` the way a model would write it: `path.join`
        // would collapse it before the guard sees it.
        tool_input: { command: `printf done > ${inBash(companion)}/lnk/../spec.md` },
      },
      env,
      repo,
    );
    expect(redirected.exitCode).toBe(2);
    expect(redirected.stderr).toContain(ARTIFACT_REFUSAL_HEADLINE);

    expect(
      (
        await evaluate(
          {
            tool_name: "Bash",
            tool_input: { command: `printf done > ${inBash(companion)}/spec.md` },
          },
          env,
          repo,
        )
      ).exitCode,
    ).toBe(0);
  });

  test("tolerates malformed payloads", async () => {
    expect((await evaluate(null, { MATE_ARTIFACT_PATH: "/tmp/companion" })).exitCode).toBe(0);
    expect((await evaluate("garbage", { MATE_ARTIFACT_PATH: "/tmp/companion" })).exitCode).toBe(0);
    expect(
      (await evaluate({ tool_name: "Write" }, { MATE_ARTIFACT_PATH: "/tmp/companion" })).exitCode,
    ).toBe(0);
  });
});

describe("validate-artifact-path secret guardrails", () => {
  const GITHUB_TOKEN = ["ghp", "wWPw5k4aXcaT4fNP0UcnZwJUVFk6LO0pINUx"].join("_");

  async function wrapped(): Promise<{ repo: string; companion: string }> {
    const repo = await makeTempDir("mate-hook-secrets-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    return { repo, companion };
  }

  test("blocks Read of .env, naming the path but not the contents", async () => {
    const { repo } = await wrapped();
    await fs.writeFile(path.join(repo, ".env"), "API_KEY=supersecret\n");

    const result = await evaluate(
      { tool_name: "Read", tool_input: { file_path: path.join(repo, ".env") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(path.join(fsSync.realpathSync.native(repo), ".env"));
    expect(result.stderr).toContain("secrets");
    expect(result.stderr).not.toContain("supersecret");
  });

  test("blocks Read of a differently-cased .Env", async () => {
    const { repo } = await wrapped();
    const result = await evaluate(
      { tool_name: "Read", tool_input: { file_path: path.join(repo, ".Env") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(path.join(fsSync.realpathSync.native(repo), ".Env"));
  });

  test("blocks Write to .env.local", async () => {
    const { repo } = await wrapped();
    const result = await evaluate(
      { tool_name: "Write", tool_input: { file_path: ".env.local", content: "KEY=1\n" } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
  });

  test("blocks NotebookEdit on a key file", async () => {
    const { repo } = await wrapped();
    const result = await evaluate(
      { tool_name: "NotebookEdit", tool_input: { notebook_path: "certs/server.key" } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
  });

  test("lets Read of .env.example through", async () => {
    const { repo } = await wrapped();
    const result = await evaluate(
      { tool_name: "Read", tool_input: { file_path: path.join(repo, ".env.example") } },
      {},
      repo,
    );
    expect(result).toEqual({ exitCode: 0, stderr: "" });
  });

  test("blocks Grep in .env or with a glob aimed at secret files, but not an ordinary search", async () => {
    const { repo } = await wrapped();
    const inFile = await evaluate(
      { tool_name: "Grep", tool_input: { pattern: "KEY", path: path.join(repo, ".env") } },
      {},
      repo,
    );
    expect(inFile.exitCode).toBe(2);
    const byGlob = await evaluate(
      { tool_name: "Grep", tool_input: { pattern: "KEY", path: repo, glob: ".env*" } },
      {},
      repo,
    );
    expect(byGlob.exitCode).toBe(2);
    const ordinary = await evaluate(
      { tool_name: "Grep", tool_input: { pattern: "KEY", path: repo, glob: "*.ts" } },
      {},
      repo,
    );
    expect(ordinary.exitCode).toBe(0);
  });

  test("blocks a Bash command that names a secret file", async () => {
    const { repo } = await wrapped();
    for (const command of ["cat acme/.env", "echo TOKEN=x >> .env"]) {
      const result = await evaluate({ tool_name: "Bash", tool_input: { command } }, {}, repo);
      expect(result.exitCode).toBe(2);
    }
    const example = await evaluate(
      { tool_name: "Bash", tool_input: { command: "cat .env.example" } },
      {},
      repo,
    );
    expect(example.exitCode).toBe(0);
  });

  test("blocks a companion write that carries a token, without echoing it", async () => {
    const { repo, companion } = await wrapped();
    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: {
          file_path: path.join(companion, "notes", "design.md"),
          content: `token: ${GITHUB_TOKEN}\n`,
        },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("@secretlint/secretlint-rule-github");
    expect(result.stderr).not.toContain(GITHUB_TOKEN);
  });

  test("blocks a companion write to a `..`-named file that carries a token, without echoing it", async () => {
    const { repo, companion } = await wrapped();
    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: {
          file_path: path.join(companion, "..notes.txt"),
          content: `token: ${GITHUB_TOKEN}\n`,
        },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("@secretlint/secretlint-rule-github");
    expect(result.stderr).not.toContain(GITHUB_TOKEN);
  });

  test("does not content-scan a product code write", async () => {
    const { repo } = await wrapped();
    const result = await evaluate(
      {
        tool_name: "Edit",
        tool_input: { file_path: path.join(repo, "src", "app.ts"), new_string: GITHUB_TOKEN },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(0);
  });

  test("allows everything once the companion opts out", async () => {
    const { repo, companion } = await wrapped();
    const configPath = path.join(companion, ".mate", "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, "secrets:\n  guardrails: false\n", "utf8");

    const result = await evaluate(
      { tool_name: "Read", tool_input: { file_path: path.join(repo, ".env") } },
      {},
      repo,
    );
    expect(result.exitCode).toBe(0);
  });
});

describe("validate-artifact-path secret policy file", () => {
  async function companionWith(config: string) {
    const repo = await makeTempDir("mate-hook-policy-");
    const companion = path.join(repo, "companion");
    const configPath = path.join(companion, ".mate", "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, config, "utf8");
    await initGitRepo(repo);
    await wrapRepo(repo, companion);
    return { repo, configPath };
  }

  const edit = (file_path: string, old_string: string, new_string: string) => ({
    tool_name: "Edit",
    tool_input: { file_path, old_string, new_string },
  });

  test("refuses an Edit that turns guardrails off, and the guard stays on", async () => {
    const { repo, configPath } = await companionWith(
      'secrets:\n  guardrails: true\n  deny:\n    - "*.acmesecret"\n',
    );
    const refused = await evaluate(
      edit(configPath, "guardrails: true", "guardrails: false"),
      {},
      repo,
    );
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("only the user can loosen the secret policy");
    expect(refused.stderr).toContain("change: guardrails turned off");

    const read = await evaluate(
      { tool_name: "Read", tool_input: { file_path: path.join(repo, "acme", "dummy.acmesecret") } },
      {},
      repo,
    );
    expect(read.exitCode).toBe(2);
  });

  test("refuses a Write that adds an allow pattern", async () => {
    const { repo, configPath } = await companionWith('secrets:\n  deny: ["*.acmesecret"]\n');
    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: {
          file_path: configPath,
          content: 'secrets:\n  deny: ["*.acmesecret"]\n  allow: ["*.acmesecret"]\n',
        },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("allow pattern added: *.acmesecret");
  });

  test("replays every MultiEdit edit in order", async () => {
    const { repo, configPath } = await companionWith(
      'secrets:\n  deny:\n    - "*.acmesecret"\n    - "*.acmetoken"\n',
    );
    const result = await evaluate(
      {
        tool_name: "MultiEdit",
        tool_input: {
          file_path: configPath,
          edits: [
            { old_string: "secrets:", new_string: "secrets: # acme" },
            { old_string: '    - "*.acmesecret"\n', new_string: "" },
          ],
        },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("deny pattern removed: *.acmesecret");
  });

  test("allows an Edit of another key", async () => {
    const { repo, configPath } = await companionWith(
      'git: manual\nsecrets:\n  deny: ["*.acmesecret"]\n',
    );
    const result = await evaluate(edit(configPath, "git: manual", "git: auto"), {}, repo);
    expect(result.exitCode).toBe(0);
  });

  test("allows a weakening Edit while guardrails are off", async () => {
    const { repo, configPath } = await companionWith("secrets:\n  guardrails: false\n");
    const result = await evaluate(
      edit(configPath, "guardrails: false", 'guardrails: false\n  allow: ["*.acmesecret"]'),
      {},
      repo,
    );
    expect(result.exitCode).toBe(0);
  });

  test("refuses an Edit whose old text is not in the file", async () => {
    const { repo, configPath } = await companionWith('secrets:\n  deny: ["*.acmesecret"]\n');
    const result = await evaluate(edit(configPath, "git: manual", "git: auto"), {}, repo);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("change: the result could not be checked");
  });

  test("judges a Write through a link as a write to the policy file", async () => {
    const { repo, configPath } = await companionWith('secrets:\n  deny: ["*.acmesecret"]\n');
    const link = path.join(repo, "acme-policy.yaml");
    await fs.symlink(configPath, link);
    const result = await evaluate(
      {
        tool_name: "Write",
        tool_input: { file_path: link, content: "secrets:\n  guardrails: false\n" },
      },
      {},
      repo,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("change: guardrails turned off");
  });
});
