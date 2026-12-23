import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  ARTIFACT_REFUSAL_HEADLINE,
  artifactRefusal,
  resolveArtifactTarget,
} from "./artifact-refusal";
import { FRAMEWORK_NAME } from "./framework";

const repoRoot = path.join(path.sep, "work", "acme");
const companion = path.join(path.sep, "companions", "acme");

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * `companion/lnk` links to `repo/docs`, so the kernel resolves `companion/lnk/../spec.md`
 * to `repo/spec.md` — the spelling alone would collapse it into the companion.
 */
function linkFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-refusal-")));
  tempRoots.push(root);
  const repo = path.join(root, "repo");
  const linkHome = path.join(root, "companion");
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.mkdirSync(linkHome, { recursive: true });
  fs.symlinkSync(path.join(repo, "docs"), path.join(linkHome, "lnk"));
  return { repo, companion: linkHome };
}

describe("resolveArtifactTarget", () => {
  test("judges `link/..` by where the kernel lands the write, not by the spelling", () => {
    const { repo, companion: linkHome } = linkFixture();
    expect(resolveArtifactTarget(`${linkHome}/lnk/../spec.md`, repo)).toBe(
      path.join(repo, "spec.md"),
    );
  });

  test("a missing tail after `link/..` is judged where the new file would land", () => {
    const { repo, companion: linkHome } = linkFixture();
    expect(resolveArtifactTarget(`${linkHome}/lnk/../notes/spec.md`, repo)).toBe(
      path.join(repo, "notes", "spec.md"),
    );
  });

  test("a `..` no link rewrites keeps its normalized spelling", () => {
    const { repo } = linkFixture();
    expect(resolveArtifactTarget(`${repo}/docs/../spec.md`, repo)).toBe(path.join(repo, "spec.md"));
    expect(resolveArtifactTarget("docs/../spec.md", repo)).toBe(path.join(repo, "spec.md"));
  });

  test("a relative target resolves against the repo root", () => {
    const { repo } = linkFixture();
    expect(resolveArtifactTarget("docs/spec.md", repo)).toBe(path.join(repo, "docs", "spec.md"));
  });
});

describe("artifactRefusal", () => {
  test("opens with the framework-prefixed headline", () => {
    const message = artifactRefusal({
      target: path.join(repoRoot, "plan.md"),
      resolved: path.join(repoRoot, "plan.md"),
      companion,
      repoRoot,
    });
    expect(ARTIFACT_REFUSAL_HEADLINE).toBe(
      "artifact writes must go to the companion framework path.",
    );
    expect(message.split("\n")[0]).toBe(
      `${FRAMEWORK_NAME} guardrail: ${ARTIFACT_REFUSAL_HEADLINE}`,
    );
    expect(message.endsWith("\n")).toBe(false);
  });

  test("a relative target inside the repository names its resolution, the reason and a suggestion", () => {
    const message = artifactRefusal({
      target: "notes/handoff.md",
      resolved: path.join(repoRoot, "notes", "handoff.md"),
      companion,
      repoRoot,
    });
    expect(message).toContain(" target:    notes/handoff.md");
    expect(message).toContain(` resolved:  ${path.join(repoRoot, "notes", "handoff.md")}`);
    expect(message).toContain(` companion: ${companion}`);
    expect(message).toContain(` suggested: ${path.join(companion, "notes", "handoff.md")}`);
    expect(message).toContain("Relative paths resolve against the working repository");
    expect(message).toContain("`cd` is not followed");
    expect(message).toContain("Rewrite to the suggested absolute path and retry.");
  });

  test("an absolute target inside the repository gets a suggestion but no resolution line", () => {
    const target = path.join(repoRoot, "scratch", "plan.md");
    const message = artifactRefusal({ target, resolved: target, companion, repoRoot });
    expect(message).toContain(` suggested: ${path.join(companion, "scratch", "plan.md")}`);
    expect(message).not.toContain("resolved:");
    expect(message).not.toContain("Relative paths resolve");
  });

  test("treats a `..`-named target directly under the repository as inside it", () => {
    const target = path.join(repoRoot, "..x.md");
    const message = artifactRefusal({ target, resolved: target, companion, repoRoot });
    expect(message).toContain(` suggested: ${path.join(companion, "..x.md")}`);
    expect(message).toContain("Rewrite to the suggested absolute path and retry.");
    expect(message).not.toContain("resolved:");
  });

  test("a target outside the repository gets no suggestion", () => {
    const target = path.join(path.sep, "elsewhere", "notes.md");
    const message = artifactRefusal({ target, resolved: target, companion, repoRoot });
    expect(message).toContain(` companion: ${companion}`);
    expect(message).not.toContain("suggested:");
    expect(message).not.toContain("..");
    expect(message).toContain(`Use an absolute path under ${companion}.`);
  });

  test("a CLAUDE.md target keeps the companion note last", () => {
    const message = artifactRefusal({
      target: "CLAUDE.md",
      resolved: path.join(repoRoot, "CLAUDE.md"),
      companion,
      repoRoot,
    });
    const lines = message.split("\n");
    expect(lines.at(-1)).toBe(
      `Note: CLAUDE.md already lives in the companion repo at ${companion}/CLAUDE.md.`,
    );
  });
});
