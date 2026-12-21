import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { shouldBlockArtifactWrite } from "../opencode/companion-policy";
import {
  companionFrameworkConfigPath,
  resolveCompanionSources,
  resolveWritePolicy,
} from "./policy";
import {
  defaultWritePolicy,
  evaluateCompanionWrite,
  isAllowedByWritePolicy,
  parseWritePolicy,
} from "./write-policy";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFrameworkYaml(companion: string, body: string): void {
  const file = companionFrameworkConfigPath(companion);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("writePolicy parsing and defaults", () => {
  test("returns strict defaults when writePolicy is absent", () => {
    const companion = makeTempDir("mate-wp-default-");
    const policy = resolveWritePolicy(companion);
    expect(policy).toEqual(defaultWritePolicy());
    expect(policy.allowSystemTemp).toBe(false);
    expect(policy.allowWorkingRepoPaths).toEqual([]);
    expect(policy.companion.binaryExportsDir).toBe("exports");
  });

  test("parses declared allowWorkingRepoPaths, allowSystemTemp, and binaryExportsDir", () => {
    const companion = makeTempDir("mate-wp-custom-");
    writeFrameworkYaml(
      companion,
      [
        "allowedAgents: [claude]",
        "writePolicy:",
        "  allowSystemTemp: true",
        "  allowWorkingRepoPaths:",
        "    - docs/**",
        "    - CHANGELOG.md",
        "    - ../escape.md",
        "  companion:",
        "    binaryExportsDir: deliverables/exports",
        "    textExtensions: [.md, yaml, .csv]",
        "",
      ].join("\n"),
    );

    const policy = resolveWritePolicy(companion);
    expect(policy.allowSystemTemp).toBe(true);
    expect(policy.allowWorkingRepoPaths).toEqual(["docs/**", "CHANGELOG.md"]);
    expect(policy.companion.binaryExportsDir).toBe("deliverables/exports");
    expect(policy.companion.textExtensions).toEqual([".md", ".yaml", ".csv"]);
  });

  test("sanitizes unsafe binaryExportsDir values back to default", () => {
    expect(
      parseWritePolicy({ companion: { binaryExportsDir: ".mate/out" } }).companion.binaryExportsDir,
    ).toBe("exports");
    expect(
      parseWritePolicy({ companion: { binaryExportsDir: "../outside" } }).companion
        .binaryExportsDir,
    ).toBe("exports");
  });
});

describe("isAllowedByWritePolicy and OpenCode guard integration", () => {
  test("allows explicitly declared working-repo globs while still blocking other markdown files", () => {
    const repo = makeTempDir("mate-wp-repo-");
    const companion = makeTempDir("mate-wp-comp-");
    writeFrameworkYaml(
      companion,
      [
        "allowedAgents: [claude]",
        "writePolicy:",
        "  allowWorkingRepoPaths:",
        "    - docs/**",
        "    - CHANGELOG.md",
        "",
      ].join("\n"),
    );

    const policy = resolveWritePolicy(companion);
    expect(
      isAllowedByWritePolicy({
        resolvedTarget: path.join(repo, "docs", "guide.md"),
        repoRoot: repo,
        policy,
      }),
    ).toBe(true);
    expect(
      isAllowedByWritePolicy({
        resolvedTarget: path.join(repo, "CHANGELOG.md"),
        repoRoot: repo,
        policy,
      }),
    ).toBe(true);
    expect(
      isAllowedByWritePolicy({
        resolvedTarget: path.join(repo, "notes.md"),
        repoRoot: repo,
        policy,
      }),
    ).toBe(false);

    const ctx = {
      companionPath: companion,
      repositoryPath: repo,
      agentsMd: "",
      stalenessLines: [],
    };
    expect(shouldBlockArtifactWrite(ctx, path.join(repo, "docs", "guide.md"))).toBe(false);
    expect(shouldBlockArtifactWrite(ctx, path.join(repo, "notes.md"))).toBe(true);
  });

  test("allowSystemTemp permits temp files outside the working repo without weakening working-repo checks", () => {
    const repo = makeTempDir("mate-wp-tmprepo-");
    const elsewhere = makeTempDir("mate-wp-elsewhere-");
    const policy = parseWritePolicy({ allowSystemTemp: true });

    // Even though `repo` itself lives under os.tmpdir() in tests, writes inside `repo` stay guarded!
    expect(
      isAllowedByWritePolicy({
        resolvedTarget: path.join(repo, "leak.md"),
        repoRoot: repo,
        policy,
      }),
    ).toBe(false);

    // Writes outside `repo` under os.tmpdir() are permitted when allowSystemTemp is true
    expect(
      isAllowedByWritePolicy({
        resolvedTarget: path.join(elsewhere, "scratch.md"),
        repoRoot: repo,
        policy,
      }),
    ).toBe(true);
  });
});

describe("evaluateCompanionWrite", () => {
  test("allows text artifacts anywhere in companion and routes binary exports to binaryExportsDir", () => {
    const companion = makeTempDir("mate-wp-eval-");
    const policy = defaultWritePolicy();

    const md = evaluateCompanionWrite({
      companionRoot: companion,
      relativePath: "cases/active/nda-1/analysis.md",
      policy,
    });
    expect(md.ok).toBe(true);
    if (md.ok) expect(md.kind).toBe("text");

    const binaryRoot = evaluateCompanionWrite({
      companionRoot: companion,
      relativePath: "cases/active/nda-1/redline.docx",
      policy,
    });
    expect(binaryRoot.ok).toBe(false);

    const binaryExport = evaluateCompanionWrite({
      companionRoot: companion,
      relativePath: "exports/cloudledger-nda-redline.docx",
      policy,
    });
    expect(binaryExport.ok).toBe(true);
    if (binaryExport.ok) expect(binaryExport.kind).toBe("binary-export");

    expect(
      evaluateCompanionWrite({
        companionRoot: companion,
        relativePath: ".mate/config/framework.yaml",
        policy,
      }).ok,
    ).toBe(false);
    expect(
      evaluateCompanionWrite({
        companionRoot: companion,
        relativePath: "../escape.md",
        policy,
      }).ok,
    ).toBe(false);
  });
});

describe("write policy hardening", () => {
  const refused = (companion: string, relativePath: string) =>
    evaluateCompanionWrite({ companionRoot: companion, relativePath, policy: defaultWritePolicy() })
      .ok === false;

  test("refuses reserved folders in any letter case", () => {
    const companion = makeTempDir("mate-wp-case-");
    fs.mkdirSync(path.join(companion, ".git"));
    fs.mkdirSync(path.join(companion, ".mate"));
    expect(refused(companion, ".GIT/config")).toBe(true);
    expect(refused(companion, ".Mate/config/framework.yaml")).toBe(true);
  });

  test("refuses .git at any depth and the names NTFS keeps for the reserved folders", () => {
    const companion = makeTempDir("mate-wp-nested-git-");
    expect(refused(companion, "cases/.git/config")).toBe(true);
    expect(refused(companion, "cases/.GIT")).toBe(true);
    expect(refused(companion, "GIT~1/config")).toBe(true);
    expect(refused(companion, "MATE~1/config/framework.yaml")).toBe(true);
    expect(refused(companion, ".git::$INDEX_ALLOCATION/config")).toBe(true);
    expect(refused(companion, "cases/.gitignore")).toBe(false);
  });

  test("refuses a link that leads into .mate", () => {
    const companion = makeTempDir("mate-wp-link-");
    fs.mkdirSync(path.join(companion, ".mate"));
    fs.symlinkSync(".mate", path.join(companion, "notes"));
    expect(refused(companion, "notes/framework.yaml")).toBe(true);
  });

  test("refuses NUL bytes, drive paths and segments ending in a dot or space", () => {
    const companion = makeTempDir("mate-wp-chars-");
    expect(refused(companion, "notes/a\0.md")).toBe(true);
    expect(refused(companion, "C:/Windows/notes.md")).toBe(true);
    expect(refused(companion, ".git./config")).toBe(true);
    expect(refused(companion, "notes /a.md")).toBe(true);
  });

  test("checks the export folder on the resolved path, so a link cannot smuggle binaries out", () => {
    const companion = makeTempDir("mate-wp-export-link-");
    fs.mkdirSync(path.join(companion, "exports"));
    fs.mkdirSync(path.join(companion, "cases"));
    fs.symlinkSync("../cases", path.join(companion, "exports", "cases"));
    expect(refused(companion, "exports/cases/redline.docx")).toBe(true);
    expect(refused(companion, "exports/redline.docx")).toBe(false);
  });

  test("a `**` grant never reaches .git or .mate in the working repository", () => {
    const repo = makeTempDir("mate-wp-git-");
    const policy = parseWritePolicy({ allowWorkingRepoPaths: ["**"] });
    const allowed = (relative: string) =>
      isAllowedByWritePolicy({ resolvedTarget: path.join(repo, relative), repoRoot: repo, policy });
    expect(allowed(".git/config")).toBe(false);
    expect(allowed(".GIT/hooks/pre-commit")).toBe(false);
    expect(allowed(".mate/config/framework.yaml")).toBe(false);
    expect(allowed("vendor/acme/.git/hooks/post-checkout")).toBe(false);
    expect(allowed("docs/guide.md")).toBe(true);
  });

  test("drops .git and .mate globs from allowWorkingRepoPaths", () => {
    const policy = parseWritePolicy({
      allowWorkingRepoPaths: [".git", ".git/**", ".GIT/config", ".mate/**", "docs/**"],
    });
    expect(policy.allowWorkingRepoPaths).toEqual(["docs/**"]);
  });
});

describe("resolveCompanionSources", () => {
  test("reads knowledge-folder, code-repo, and mcp sources with defaults", () => {
    const companion = makeTempDir("mate-wp-sources-");
    writeFrameworkYaml(
      companion,
      [
        "allowedAgents: [claude]",
        "sources:",
        "  - id: client-vault",
        "    label: Client Mandates",
        "    kind: knowledge-folder",
        "    path: ./vault",
        "    sensitivity: strictly-confidential",
        "  - id: backend-app",
        "    label: Backend Repository",
        "    kind: code-repo",
        "    path: ../backend-app",
        "    sensitivity: internal",
        "  - id: jira",
        "    label: Jira Cloud",
        "    kind: mcp",
        "    sensitivity: internal",
        "",
      ].join("\n"),
    );

    expect(resolveCompanionSources(companion)).toEqual([
      {
        id: "client-vault",
        label: "Client Mandates",
        kind: "knowledge-folder",
        path: "./vault",
        sensitivity: "strictly-confidential",
        access: "read-only",
      },
      {
        id: "backend-app",
        label: "Backend Repository",
        kind: "code-repo",
        path: "../backend-app",
        sensitivity: "internal",
        access: "code-delivery",
      },
      {
        id: "jira",
        label: "Jira Cloud",
        kind: "mcp",
        sensitivity: "internal",
        access: "read-only",
      },
    ]);
  });
});
