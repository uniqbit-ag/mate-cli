import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { copies, readManifest } from "../../runtime/runtime-document-manifest";
import { AGY_RULE_BYTE_LIMIT, renderAgyCompanionRule } from "./agy-companion-rule";
import { runtimeDocumentDeps } from "./projection-runtime-documents";
import { firstFailure } from "./projection-types";
import type { LinkedRepository } from "./types";
import { renderAgyWorkingDocuments } from "../../tools/setup/providers/agy-format";
import { project, unproject } from "./working-repo-projection";

const RULE_PATH = ".agents/rules/mate-companion.md";
const SKILL_PATH = ".agents/skills/acme-skill/SKILL.md";
const tempRoots: string[] = [];
const originalHomeDir = runtimeDocumentDeps.homeDir;

beforeEach(async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acme-agy-home-"));
  tempRoots.push(home);
  runtimeDocumentDeps.homeDir = () => home;
});

afterEach(async () => {
  runtimeDocumentDeps.homeDir = originalHomeDir;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-agy-projection-"));
  tempRoots.push(root);
  const repoPath = path.join(root, "working");
  const companionPath = path.join(root, "companion");
  await fs.mkdir(repoPath, { recursive: true });
  await fs.mkdir(path.join(companionPath, ".agents", "skills", "acme-skill"), { recursive: true });
  await fs.writeFile(
    path.join(companionPath, ".agents", "skills", "acme-skill", "SKILL.md"),
    "---\nname: acme-skill\ndescription: Acme skill\n---\nDo acme things.\n",
  );
  await fs.writeFile(path.join(companionPath, "AGENTS.md"), "# Acme team rules\n\nUse tabs.\n");
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const repository: LinkedRepository = { id: "acme", path: repoPath };
  return { repoPath, companionPath, repository };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function wrap(f: Fixture, allowedAgents: string[]) {
  return project("wrap", {
    repoPath: f.repoPath,
    companionPath: f.companionPath,
    repository: f.repository,
    config: { allowedAgents, capabilities: [] } as never,
  });
}

async function exists(candidate: string): Promise<boolean> {
  return fs.lstat(candidate).then(
    () => true,
    () => false,
  );
}

async function exclude(f: Fixture): Promise<string> {
  return fs.readFile(path.join(f.repoPath, ".git", "info", "exclude"), "utf8").catch(() => "");
}

function gitStatus(f: Fixture): string {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: f.repoPath,
    encoding: "utf8",
  });
}

const at = (f: Fixture, rel: string) => path.join(f.repoPath, ...rel.split("/"));

function warningsOf(outcomes: Awaited<ReturnType<typeof wrap>>["outcomes"]): string[] {
  return outcomes.flatMap((outcome) =>
    "warnings" in outcome && Array.isArray(outcome.warnings) ? outcome.warnings : [],
  );
}

describe("the agy companion copies entry", () => {
  test("a wrap writes the always-on rule and the skill copies, hidden from Git", async () => {
    const f = await fixture();

    const result = await wrap(f, ["agy"]);

    expect(firstFailure(result.outcomes)).toBeNull();
    const rule = await fs.readFile(at(f, RULE_PATH), "utf8");
    expect(rule.startsWith("---\ntrigger: always_on\n")).toBe(true);
    expect(rule).toContain(f.companionPath);
    expect(rule).toContain("Use tabs.");
    expect(await fs.readFile(at(f, SKILL_PATH), "utf8")).toContain("Do acme things.");
    const excludes = await exclude(f);
    expect(excludes).toContain(`/${RULE_PATH}`);
    expect(excludes).toContain(`/${SKILL_PATH}`);
    expect(gitStatus(f)).not.toContain(".agents");
    expect(Object.keys(copies(await readManifest(f.repoPath), "agy")).sort()).toEqual([
      RULE_PATH,
      SKILL_PATH,
    ]);
  });

  test("a repository rule is never overwritten and is reported as shadowing", async () => {
    const f = await fixture();
    await fs.mkdir(path.dirname(at(f, RULE_PATH)), { recursive: true });
    await fs.writeFile(at(f, RULE_PATH), "acme own rule\n");

    const result = await wrap(f, ["agy"]);

    expect(await fs.readFile(at(f, RULE_PATH), "utf8")).toBe("acme own rule\n");
    expect(
      warningsOf(result.outcomes).some((line) =>
        line.includes(`${RULE_PATH} in the working repository shadows`),
      ),
    ).toBe(true);
  });

  test("a local edit to a skill copy survives until its companion source changes", async () => {
    const f = await fixture();
    await wrap(f, ["agy"]);
    await fs.writeFile(at(f, SKILL_PATH), "acme local edit\n");

    await wrap(f, ["agy"]);
    expect(await fs.readFile(at(f, SKILL_PATH), "utf8")).toBe("acme local edit\n");

    await fs.writeFile(
      path.join(f.companionPath, ".agents", "skills", "acme-skill", "SKILL.md"),
      "acme updated\n",
    );
    await wrap(f, ["agy"]);
    expect(await fs.readFile(at(f, SKILL_PATH), "utf8")).toBe("acme updated\n");
  });

  test("a skill removed from the companion is deleted and its folder pruned", async () => {
    const f = await fixture();
    await wrap(f, ["agy"]);
    await fs.rm(path.join(f.companionPath, ".agents", "skills", "acme-skill"), { recursive: true });

    await wrap(f, ["agy"]);

    expect(await exists(at(f, ".agents/skills/acme-skill"))).toBe(false);
    expect(await exists(at(f, RULE_PATH))).toBe(true);
  });

  test("deselecting agy withdraws the copies and their exclude lines", async () => {
    const f = await fixture();
    await wrap(f, ["agy"]);

    await wrap(f, ["claude"]);

    expect(await exists(at(f, RULE_PATH))).toBe(false);
    expect(await exists(at(f, SKILL_PATH))).toBe(false);
    // The core block hides `/.agents/` itself; the copies block names no agy copy any more.
    expect(await exclude(f)).not.toContain(`/${SKILL_PATH}`);
    expect(await exclude(f)).not.toContain(`/${RULE_PATH}`);
  });

  test("agy and OpenCode copies keep each other's exclude lines", async () => {
    const f = await fixture();
    await fs.mkdir(path.join(f.companionPath, ".opencode", "command"), { recursive: true });
    await fs.writeFile(path.join(f.companionPath, ".opencode", "command", "acme.md"), "acme\n");

    await wrap(f, ["opencode", "agy"]);
    await wrap(f, ["opencode", "agy"]);

    const excludes = await exclude(f);
    expect(excludes).toContain("/.opencode/command/acme.md");
    expect(excludes).toContain(`/${SKILL_PATH}`);
    expect(gitStatus(f)).toBe("");
  });

  test("dropping one copy runtime keeps the other's exclude lines, in both directions", async () => {
    const f = await fixture();
    await fs.mkdir(path.join(f.companionPath, ".opencode", "command"), { recursive: true });
    await fs.writeFile(path.join(f.companionPath, ".opencode", "command", "acme.md"), "acme\n");

    await wrap(f, ["opencode", "agy"]);
    await wrap(f, ["opencode"]);
    let excludes = await exclude(f);
    expect(excludes).toContain("/.opencode/command/acme.md");
    expect(excludes).not.toContain(`/${SKILL_PATH}`);

    await wrap(f, ["opencode", "agy"]);
    await wrap(f, ["agy"]);
    excludes = await exclude(f);
    expect(excludes).toContain(`/${SKILL_PATH}`);
    expect(excludes).not.toContain("/.opencode/command/acme.md");
  });

  test("a file loose in the companion's skills folder is neither copied nor warned about", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.companionPath, ".agents", "skills", "README.md"), "acme\n");

    const result = await wrap(f, ["agy"]);

    expect(await exists(at(f, ".agents/skills/README.md"))).toBe(false);
    expect(warningsOf(result.outcomes)).toEqual([]);
  });

  test("unwrap removes every owned copy and leaves the repository's own files", async () => {
    const f = await fixture();
    await wrap(f, ["agy"]);
    await fs.mkdir(path.dirname(at(f, ".agents/skills/acme-own/SKILL.md")), { recursive: true });
    await fs.writeFile(at(f, ".agents/skills/acme-own/SKILL.md"), "acme own\n");

    await unproject({ repoPath: f.repoPath });

    expect(await exists(at(f, RULE_PATH))).toBe(false);
    expect(await exists(at(f, SKILL_PATH))).toBe(false);
    expect(await fs.readFile(at(f, ".agents/skills/acme-own/SKILL.md"), "utf8")).toBe("acme own\n");
    expect(await exclude(f)).not.toContain(SKILL_PATH);
  });
});

describe("renderAgyCompanionRule", () => {
  const repository: LinkedRepository = { id: "acme", path: "/tmp/acme" };

  test("keeps the rule within agy's size limit and names the full instructions", () => {
    const rule = renderAgyCompanionRule({
      companionPath: "/tmp/acme-companion",
      repository,
      capabilities: [],
      allowedAgents: ["agy"],
      wrapperBinPath: "/tmp/acme-bin",
      agentsMd: `# Acme\n\n${"Use the acme tools. ".repeat(3_000)}`,
    });

    expect(Buffer.byteLength(rule)).toBeLessThanOrEqual(AGY_RULE_BYTE_LIMIT);
    expect(rule).toContain("Truncated to fit Antigravity CLI's rule limit");
    expect(rule).toContain(path.join("/tmp/acme-companion", "AGENTS.md"));
  });

  test("never splits a multi-byte character at the cut", () => {
    const rule = renderAgyCompanionRule({
      companionPath: "/tmp/acme-companion",
      repository,
      capabilities: [],
      allowedAgents: ["agy"],
      wrapperBinPath: "/tmp/acme-bin",
      agentsMd: "ü".repeat(20_000),
    });

    expect(rule).not.toContain("�");
    expect(Buffer.byteLength(rule)).toBeLessThanOrEqual(AGY_RULE_BYTE_LIMIT);
  });

  test("materializes the companion paths in the instructions", () => {
    const rule = renderAgyCompanionRule({
      companionPath: "/tmp/acme-companion",
      repository,
      capabilities: [],
      allowedAgents: ["agy"],
      wrapperBinPath: "/tmp/acme-bin",
      agentsMd: "Write artifacts to $MATE_ARTIFACT_PATH.",
    });

    expect(rule).toContain("Write artifacts to /tmp/acme-companion.");
    expect(rule).not.toContain("$MATE_ARTIFACT_PATH");
  });
});

describe("the agy runtime documents", () => {
  async function wrapWithDocuments(f: Fixture) {
    const rendered = await renderAgyWorkingDocuments(
      {
        companionPath: f.companionPath,
        config: { allowedAgents: ["agy"], capabilities: [] },
        mode: "sync",
        activeProviders: ["agy"],
        repoPath: f.repoPath,
        target: "working",
      },
      [
        {
          pluginId: "acme-search",
          enabled: true,
          contributions: {
            mcpServers: [{ name: "acme-search", command: "acme-search", args: ["serve"] }],
          },
        },
      ],
    );
    return project("wrap", {
      repoPath: f.repoPath,
      companionPath: f.companionPath,
      repository: f.repository,
      config: { allowedAgents: ["agy"], capabilities: [] } as never,
      runtimeDocuments: rendered.documents,
    });
  }

  test("a wrap adds the guard and the servers beside the repository's own entries", async () => {
    const f = await fixture();
    await fs.mkdir(at(f, ".agents"), { recursive: true });
    await fs.writeFile(
      at(f, ".agents/hooks.json"),
      JSON.stringify({ "acme-lint": { enabled: true } }),
    );
    await fs.writeFile(
      at(f, ".agents/mcp_config.json"),
      JSON.stringify({ mcpServers: { "acme-local": { command: "acme" } } }),
    );

    const result = await wrapWithDocuments(f);

    expect(firstFailure(result.outcomes)).toBeNull();
    const hooks = JSON.parse(await fs.readFile(at(f, ".agents/hooks.json"), "utf8"));
    expect(hooks["acme-lint"]).toEqual({ enabled: true });
    expect(hooks.mate.PreToolUse[0].hooks[0].command).toContain("guard.mjs");
    const mcp = JSON.parse(await fs.readFile(at(f, ".agents/mcp_config.json"), "utf8"));
    expect(mcp.mcpServers).toEqual({
      "acme-local": { command: "acme" },
      "acme-search": { command: "acme-search", args: ["serve"] },
    });
  });

  test("unwrap withdraws exactly what the wrap added", async () => {
    const f = await fixture();
    await fs.mkdir(at(f, ".agents"), { recursive: true });
    await fs.writeFile(
      at(f, ".agents/hooks.json"),
      JSON.stringify({ "acme-lint": { enabled: true } }),
    );
    await wrapWithDocuments(f);

    await unproject({ repoPath: f.repoPath });

    expect(JSON.parse(await fs.readFile(at(f, ".agents/hooks.json"), "utf8"))).toEqual({
      "acme-lint": { enabled: true },
    });
    expect(await exists(at(f, ".agents/mcp_config.json"))).toBe(false);
  });
});
