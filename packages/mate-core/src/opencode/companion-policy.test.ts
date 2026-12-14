import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { addWorktree, initRepo } from "../../test/git-checkouts";
import { evaluate } from "../hooks/validate-artifact-path";
import { ARTIFACT_REFUSAL_HEADLINE } from "../runtime/artifact-refusal";
import { writeProjectionPair } from "../runtime/projection";
import { repoLocalRegistryPath } from "../runtime/repo-local";
import {
  buildArtifactError,
  isArtifactPath,
  isCompanionTarget,
  readContext,
  shouldBlockArtifactWrite,
  type CompanionContext,
} from "./companion-policy";

const tempRoots: string[] = [];

/** A differently-cased spelling names the same folder on macOS, not on Linux. */
const CASE_INSENSITIVE_FS = (() => {
  const probe = fsSync.mkdtempSync(path.join(os.tmpdir(), "mate-case-probe-"));
  try {
    return fsSync.existsSync(path.join(path.dirname(probe), path.basename(probe).toUpperCase()));
  } finally {
    fsSync.rmSync(probe, { recursive: true, force: true });
  }
})();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function initGitRepo(root: string): Promise<void> {
  spawnSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
}

async function wrapRepo(repoRoot: string, companionPath: string): Promise<void> {
  const registryPath = repoLocalRegistryPath(repoRoot);
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  await fs.writeFile(registryPath, "companions: []\n", "utf8");
  writeProjectionPair(repoRoot, {
    stamp: "deadbeef",
    projection: {
      version: "0.0.0",
      companionPath,
      repositoryPath: repoRoot,
      repositoryId: "acme",
      wrapperBinPath: path.join(companionPath, "wrappers", "bin"),
      reactDoctorBinPath: path.join(companionPath, "react-doctor"),
    },
  });
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("readContext", () => {
  test("reports the companion a projection resolves when the environment is empty", async () => {
    const repo = await makeTempDir("mate-readcontext-wrapped-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.writeFile(path.join(companion, "AGENTS.md"), "projected agents\n", "utf8");
    await wrapRepo(repo, companion);

    const context = readContext({}, repo);

    expect(context.companionPath).toBe(companion);
    expect(context.repositoryPath).toBe(repo);
    expect(context.agentsMd).toBe("projected agents\n");
  });

  test("is a no-op under a launch: the resolved companion is the environment value", async () => {
    const repo = await makeTempDir("mate-readcontext-launched-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.writeFile(path.join(companion, "AGENTS.md"), "launched agents\n", "utf8");
    const projected = path.join(repo, "projected");
    await fs.mkdir(projected, { recursive: true });
    await wrapRepo(repo, projected);

    const context = readContext({ MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo }, repo);

    expect(context.companionPath).toBe(companion);
    expect(context.agentsMd).toBe("launched agents\n");
  });

  test("reports a stale projection, naming mate wrap", async () => {
    const repo = await makeTempDir("mate-readcontext-stale-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await wrapRepo(repo, companion);

    const context = readContext({}, repo);

    expect(context.companionPath).toBe(companion);
    expect(context.stalenessLines.join("\n")).toContain("mate wrap");
  });

  test("a managed session carries no staleness", async () => {
    const repo = await makeTempDir("mate-readcontext-managed-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await wrapRepo(repo, companion);

    expect(
      readContext({ MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo }, repo).stalenessLines,
    ).toEqual([]);
  });

  test("resolves nothing in an unwrapped repository with an empty environment", async () => {
    const repo = await makeTempDir("mate-readcontext-unwrapped-");

    const context = readContext({}, repo);

    expect(context.companionPath).toBe("");
    expect(context.repositoryPath).toBe("");
    expect(context.agentsMd).toBe("");
  });
});

function makeContext(repo: string, companion: string): CompanionContext {
  return {
    frameworkName: "mate",
    companionPath: companion,
    gitAutoModeEnabled: false,
    reactDoctorEnabled: false,
    repositoryPath: repo,
    repositoryId: "app",
    policyJson: "{}",
    agentsMd: "",
    stalenessLines: [],
  };
}

describe("OpenCode companion policy", () => {
  test("blocks an artifact write into a repository whose path extends the companion's name", async () => {
    const root = await makeTempDir("mate-opencode-sibling-");
    const companion = path.join(root, "acme");
    const repo = path.join(root, "acme-app");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "plan.md"))).toBe(true);
    expect(shouldBlockArtifactWrite(context, path.join(companion, "plan.md"))).toBe(false);
  });

  test("repo under a marker folder: allows a plain source write in the working repository", async () => {
    // The repository sits under a marker-named folder; the marker check must
    // not reach above the repository root.
    const root = await makeTempDir("mate-oc-marker-");
    const companion = path.join(root, "specs", "acme");
    const repo = path.join(root, "specs", "acme-app");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "src", "index.ts"))).toBe(false);
    // OpenCode passes relative targets too; they resolve against the repository.
    expect(shouldBlockArtifactWrite(context, "src/index.ts")).toBe(false);
    // Companion writes under the same marker folder stay allowed.
    expect(shouldBlockArtifactWrite(context, path.join(companion, "plan.md"))).toBe(false);
  });

  test("repo under a marker folder: still blocks artifact paths below the repository root", async () => {
    const root = await makeTempDir("mate-oc-marker-block-");
    const companion = path.join(root, "specs", "acme");
    const repo = path.join(root, "specs", "acme-app");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    for (const target of [
      path.join(repo, "openspec", "changes", "acme", "proposal.md"),
      path.join(repo, "specs", "notes.ts"),
    ]) {
      expect(shouldBlockArtifactWrite(context, target)).toBe(true);
    }
  });

  test("allows gitignored artifact writes in the working repository", async () => {
    const repo = await makeTempDir("mate-opencode-ignored-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "scratch"), { recursive: true });
    await fs.writeFile(path.join(repo, ".gitignore"), "scratch/*.md\n", "utf8");

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "scratch", "note.md"))).toBe(false);
  });

  test("allows a gitignored `..`-named artifact write directly under the repository", async () => {
    const repo = await makeTempDir("mate-opencode-ignored-dotdot-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.writeFile(path.join(repo, ".gitignore"), "..x.md\n", "utf8");

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "..x.md"))).toBe(false);
  });

  test("blocks non-gitignored artifact writes in the working repository", async () => {
    const repo = await makeTempDir("mate-opencode-blocked-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "scratch", "note.md"))).toBe(true);
    expect(buildArtifactError(context, path.join(repo, "scratch", "note.md"))).toContain(
      ARTIFACT_REFUSAL_HEADLINE,
    );
  });

  test("letter case: blocks a write that resolves into a differently-cased marker folder", async () => {
    // On a case-insensitive filesystem the target resolves to the on-disk
    // `docs/Specs`; the typed `specs` spelling must still match the marker.
    const repo = await makeTempDir("mate-oc-case-marker-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "docs", "Specs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "Specs", "seed.ts"), "seed\n", "utf8");

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "specs", "notes.ts"))).toBe(
      true,
    );
  });

  test("letter case: allows a README.md write over an on-disk readme.md", async () => {
    // The resolved target takes the on-disk spelling `readme.md`; the README
    // exemption must not depend on letter case.
    const repo = await makeTempDir("mate-oc-case-readme-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.writeFile(path.join(repo, "readme.md"), "existing\n", "utf8");

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "README.md"))).toBe(false);
  });

  test("letter case: matches markers case-sensitively", () => {
    // Ordinary PascalCase folders (`Changes`, `Specs`, `OpenSpec`) are product code;
    // only the exact marker spelling names an artifact folder.
    expect(isArtifactPath("/src/Changes/x.ts")).toBe(false);
    expect(isArtifactPath("/acme/docs/Specs/x.ts")).toBe(false);
    expect(isArtifactPath("/src/OpenSpec/x.ts")).toBe(false);
    expect(isArtifactPath("/openspec/changes/x.ts")).toBe(true);
    expect(isArtifactPath("/acme/docs/specs/x.ts")).toBe(true);
    // Basename checks may fold case.
    expect(isArtifactPath("/acme/readme.md")).toBe(false);
    expect(isArtifactPath("/acme/Notes.MD")).toBe(true);
  });

  test("letter case: allows new files and edits to existing files in ordinary PascalCase folders", async () => {
    // No git-tracked exemption here, so an existing untracked file is judged like a new one.
    const repo = await makeTempDir("mate-oc-case-pascal-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "src", "features", "Changes"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "src", "features", "Changes", "Existing.tsx"),
      "seed\n",
      "utf8",
    );

    const context = makeContext(repo, companion);
    for (const folder of ["Changes", "Specs", "OpenSpec"]) {
      expect(
        shouldBlockArtifactWrite(
          context,
          path.join(repo, "src", "features", folder, "ChangeList.tsx"),
        ),
      ).toBe(false);
    }
    expect(
      shouldBlockArtifactWrite(
        context,
        path.join(repo, "src", "features", "Changes", "Existing.tsx"),
      ),
    ).toBe(false);
  });

  test("letter case: blocks a lowercase marker folder", async () => {
    const repo = await makeTempDir("mate-oc-case-lower-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "openspec", "changes", "x.ts"))).toBe(
      true,
    );
  });

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "letter case: blocks a typed PascalCase spelling that resolves to a lowercase marker folder",
    async () => {
      // The target resolves to the on-disk `specs`; the resolved spelling matches.
      const repo = await makeTempDir("mate-oc-case-resolved-");
      const companion = path.join(repo, "companion");
      await fs.mkdir(companion, { recursive: true });
      await initGitRepo(repo);
      await fs.mkdir(path.join(repo, "specs"), { recursive: true });
      await fs.writeFile(path.join(repo, "specs", "seed.ts"), "seed\n", "utf8");

      const context = makeContext(repo, companion);
      expect(shouldBlockArtifactWrite(context, path.join(repo, "Specs", "notes.ts"))).toBe(true);
    },
  );

  test.skipIf(!CASE_INSENSITIVE_FS)(
    "letter case: the docs exemption does not cover a spelling that is itself a marker",
    async () => {
      // Typed `docs` is exempt, but the on-disk `Docs/specs` spelling is a marker with no
      // exemption of its own (`Docs` is not `docs`), so the write is blocked.
      const repo = await makeTempDir("mate-oc-case-docs-typed-");
      const companion = path.join(repo, "companion");
      await fs.mkdir(companion, { recursive: true });
      await initGitRepo(repo);
      await fs.mkdir(path.join(repo, "Docs"), { recursive: true });
      await fs.writeFile(path.join(repo, "Docs", "package.json"), "{}\n", "utf8");

      const context = makeContext(repo, companion);
      expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "specs", "a.ts"))).toBe(
        true,
      );
    },
  );

  test("blocks a write through a link out of product documentation into a marker folder", async () => {
    // Both spellings are judged on their own: `docs/link/…` is exempt, but it lands in
    // `openspec/changes`, which is not.
    const repo = await makeTempDir("mate-oc-docs-link-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "openspec", "changes"), { recursive: true });
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "package.json"), "{}\n", "utf8");
    await fs.symlink(path.join(repo, "openspec", "changes"), path.join(repo, "docs", "link"));
    await fs.symlink(path.join(repo, "openspec", "changes"), path.join(repo, "storybook"));

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "link", "notes.ts"))).toBe(
      true,
    );
    expect(shouldBlockArtifactWrite(context, path.join(repo, "storybook", "notes.ts"))).toBe(true);
  });

  test("letter case: a `Docs` folder is not the docs exemption", async () => {
    // Case-sensitive like the markers: capital `Docs` with a package.json exempts nothing.
    const repo = await makeTempDir("mate-oc-case-docs-capital-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.mkdir(path.join(repo, "Docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "Docs", "package.json"), "{}\n", "utf8");

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "Docs", "plan.md"))).toBe(true);
  });

  test("treats a write through a companion symlink into the repository as a repository write", async () => {
    const repo = await makeTempDir("mate-opencode-link-out-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);
    await fs.symlink(path.join(repo, "design.md"), path.join(companion, "notes.txt"));

    const context = makeContext(repo, companion);
    expect(shouldBlockArtifactWrite(context, path.join(companion, "notes.txt"))).toBe(true);
    expect(buildArtifactError(context, path.join(companion, "notes.txt"))).toContain(
      ARTIFACT_REFUSAL_HEADLINE,
    );
    // A benign-named file that is no link stays a companion write.
    expect(shouldBlockArtifactWrite(context, path.join(companion, "real-notes.txt"))).toBe(false);
  });

  test("refuses with the same message as the Claude hook", async () => {
    const repo = await makeTempDir("mate-opencode-parity-");
    const companion = await makeTempDir("mate-opencode-parity-companion-");
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    for (const target of ["notes/handoff.md", path.join(repo, "scratch", "plan.md"), "CLAUDE.md"]) {
      const claude = await evaluate(
        { tool_name: "Write", tool_input: { file_path: target } },
        { MATE_ARTIFACT_PATH: companion, MATE_REPO_PATH: repo },
      );
      expect(claude.exitCode).toBe(2);
      expect(buildArtifactError(context, target)).toBe(claude.stderr.replace(/\n$/, ""));
    }
  });

  test("suggests no path for a target outside the working repository", async () => {
    const repo = await makeTempDir("mate-opencode-outside-");
    const companion = await makeTempDir("mate-opencode-outside-companion-");
    const elsewhere = await makeTempDir("mate-opencode-outside-elsewhere-");
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    const target = path.join(elsewhere, "notes.md");
    expect(shouldBlockArtifactWrite(context, target)).toBe(true);
    const message = buildArtifactError(context, target);
    expect(message).toContain(companion);
    expect(message).not.toContain("suggested:");
  });

  test("allows product documentation and storybook paths in the working repository", async () => {
    const repo = await makeTempDir("mate-opencode-docs-allow-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "apps", "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "apps", "docs", "package.json"), "{}\n", "utf8");
    await fs.mkdir(path.join(repo, "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "docs", "package.json"), "{}\n", "utf8");
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(
      shouldBlockArtifactWrite(
        context,
        path.join(repo, "apps", "docs", "content", "docs", "index.mdx"),
      ),
    ).toBe(false);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "content", "index.mdx"))).toBe(
      false,
    );
    expect(shouldBlockArtifactWrite(context, path.join(repo, ".storybook", "preview.ts"))).toBe(
      false,
    );
    expect(shouldBlockArtifactWrite(context, path.join(repo, "storybook", "intro.mdx"))).toBe(
      false,
    );
  });

  test("allows a new SKILL.md a package ships, as the Claude hook does", async () => {
    const repo = await makeTempDir("mate-opencode-packaged-skill-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    const verdict = (...parts: string[]) =>
      shouldBlockArtifactWrite(context, path.join(repo, "packages", "acme-plugin", ...parts));
    expect(verdict("skills", "acme-fix", "SKILL.md")).toBe(false);
    expect(verdict("skills", "changes", "acme-fix", "SKILL.md")).toBe(true);
    expect(verdict(".claude", "skills", "acme-fix", "SKILL.md")).toBe(true);
  });

  test("allows product documentation under a `..`-named folder directly under the repository", async () => {
    const repo = await makeTempDir("mate-opencode-docs-dotdot-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "..scratch", "docs"), { recursive: true });
    await fs.writeFile(path.join(repo, "..scratch", "docs", "package.json"), "{}\n", "utf8");
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(
      shouldBlockArtifactWrite(context, path.join(repo, "..scratch", "docs", "guide.md")),
    ).toBe(false);
  });

  test("still blocks artifact folders under product docs", async () => {
    const repo = await makeTempDir("mate-opencode-docs-block-");
    const companion = path.join(repo, "companion");
    await fs.mkdir(companion, { recursive: true });
    await fs.mkdir(path.join(repo, "apps", "docs-without-package"), { recursive: true });
    await initGitRepo(repo);

    const context = makeContext(repo, companion);
    expect(
      shouldBlockArtifactWrite(
        context,
        path.join(repo, "apps", "docs-without-package", "guide.md"),
      ),
    ).toBe(true);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "usage.md"))).toBe(true);
    expect(
      shouldBlockArtifactWrite(context, path.join(repo, "docs", "decisions", "ADR-001.md")),
    ).toBe(true);
    expect(
      shouldBlockArtifactWrite(context, path.join(repo, "docs", "prd", "new-feature.md")),
    ).toBe(true);
    expect(shouldBlockArtifactWrite(context, path.join(repo, "docs", "usage", "tasks.md"))).toBe(
      true,
    );
  });
});

describe("readContext in a linked worktree", () => {
  test("a managed session moved into a wrapped worktree guards that worktree", async () => {
    const root = await fs.realpath(await makeTempDir("mate-oc-worktree-"));
    const companionPath = path.join(root, "companion");
    await fs.mkdir(companionPath);
    const web = initRepo(path.join(root, "web"));
    const worktree = addWorktree(web, path.join(root, "web.worktrees", "acme-fix"));
    await wrapRepo(worktree, companionPath);
    const env = {
      MATE_ARTIFACT_PATH: companionPath,
      MATE_REPO_PATH: web,
      MATE_REPO_ID: "acme",
    };
    const context = readContext(env, worktree);
    expect(context.repositoryPath).toBe(worktree);
    expect(shouldBlockArtifactWrite(context, path.join(worktree, "design.md"))).toBe(true);
  });
});

describe("isCompanionTarget", () => {
  test("a file named like a parent segment inside the companion still counts as inside", () => {
    const context = {
      companionPath: "/work/companion",
      repositoryPath: "/work/repo",
    } as CompanionContext;

    expect(isCompanionTarget(context, "/work/companion/..env")).toBe(true);
    expect(isCompanionTarget(context, "/work/companion/../other")).toBe(false);
  });
});
