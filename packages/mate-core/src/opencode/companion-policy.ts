import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { artifactRefusal, resolveArtifactTarget } from "../runtime/artifact-refusal";
import { persistedCompanionGitStalenessLines } from "../runtime/companion-sync";
import { resolveCompanionRuntime, type CompanionRuntimeContext } from "../runtime/env";
import { projectionFreshness, projectionStalenessLines } from "../runtime/freshness";
import { foldCase, isWithin, physicalPath } from "../runtime/physical-path";
import { readSessionNotes } from "./session-notes";

export type CompanionContext = CompanionRuntimeContext & {
  agentsMd: string;
  /**
   * Operator-facing session state: a stale projection, and an unfinished
   * companion Git synchronization. Never reaches a model payload — the TUI is
   * its only reader.
   */
  stalenessLines: string[];
};

const ARTIFACT_BASENAMES = new Set([
  "CLAUDE.md",
  "CONTEXT.md",
  "design.md",
  "explore-brief.md",
  "proposal.md",
  "spec.md",
  "tasks.md",
]);
const ARTIFACT_SEGMENTS = [
  "/changes/",
  "/openspec/",
  "/specs/",
  "/docs/adr/",
  "/docs/adrs/",
  "/docs/decisions/",
  "/docs/prd/",
];

/** Folded once: a case-insensitive filesystem resolves a written path to the on-disk spelling, so classification compares case-blind. */
const FOLDED_BASENAMES = new Set([...ARTIFACT_BASENAMES].map(foldCase));
const FOLDED_SEGMENTS = ARTIFACT_SEGMENTS.map(foldCase);
const FOLDED_README = foldCase("README.md");

function normalizedPolicyPath(filePath: string): string {
  return `/${filePath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

export function isArtifactPath(filePath: string): boolean {
  const basename = foldCase(path.basename(filePath));
  const ext = path.extname(basename);
  const normalized = foldCase(normalizedPolicyPath(filePath));

  if (FOLDED_BASENAMES.has(basename)) {
    return true;
  }

  if (FOLDED_SEGMENTS.some((segment) => normalized.includes(segment))) {
    return true;
  }

  if (ext === ".md" && basename !== FOLDED_README) {
    return true;
  }

  return false;
}

export function isProductDocumentationPath(context: CompanionContext, filePath: string): boolean {
  const normalized = resolveArtifactTarget(filePath, context.repositoryPath);
  const root = physicalRoot(context.repositoryPath);
  if (!isWithin(normalized, root)) {
    return false;
  }

  const relativePath = path.relative(root, normalized);
  if (!relativePath) {
    return false;
  }

  const parts = relativePath.split(path.sep);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === ".storybook" || part === "storybook") {
      return true;
    }

    if (part !== "docs") {
      continue;
    }

    const docsRoot = path.join(context.repositoryPath, ...parts.slice(0, index + 1));
    if (fs.existsSync(path.join(docsRoot, "package.json"))) {
      return true;
    }
  }

  return false;
}

/**
 * Whether `target` is `root` or lies under it. A bare string prefix would count
 * `/work/acme-app` as inside `/work/acme`, so the check goes by path segments.
 */
export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.normalize(root), path.normalize(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

/**
 * A root the guards compare a link-resolved target against, followed through
 * links first: a companion or repository reached through a link (macOS `/var`
 * → `/private/var`) would otherwise compare unequal to the target's real path
 * and misjudge every call that names it.
 */
export function physicalRoot(root: string): string {
  return root ? physicalPath(root) : root;
}

export function isCompanionTarget(context: CompanionContext, filePath: string): boolean {
  return isPathInside(
    physicalRoot(context.companionPath),
    resolveArtifactTarget(filePath, context.repositoryPath),
  );
}

export function isGitignored(context: CompanionContext, filePath: string): boolean {
  if (!context.repositoryPath) {
    return false;
  }

  const normalized = resolveArtifactTarget(filePath, context.repositoryPath);
  const root = physicalRoot(context.repositoryPath);
  if (!isWithin(normalized, root)) {
    return false;
  }

  const relativePath = path.relative(root, normalized);
  if (!relativePath) {
    return false;
  }

  const result = spawnSync(
    "git",
    ["-C", context.repositoryPath, "check-ignore", "--no-index", "-q", "--", relativePath],
    {
      encoding: "utf8",
      stdio: "ignore",
    },
  );

  return result.status === 0;
}

export function shouldBlockArtifactWrite(context: CompanionContext, filePath: string): boolean {
  if (!filePath) {
    return false;
  }

  if (isCompanionTarget(context, filePath)) {
    return false;
  }

  if (isProductDocumentationPath(context, filePath)) {
    return false;
  }

  /**
   * Judged by the resolved target, so a link out of the companion into the repository
   * counts as a repository write. Markers match only below the repository root: a
   * repository that itself sits under a marker-named folder is not a marker path.
   */
  const resolved = resolveArtifactTarget(filePath, context.repositoryPath);
  const root = physicalRoot(context.repositoryPath);
  const classified = isWithin(resolved, root) ? path.sep + path.relative(root, resolved) : resolved;
  if (!isArtifactPath(classified)) {
    return false;
  }

  return !isGitignored(context, filePath);
}

/** OpenCode expands a leading `~` to the home folder before it touches a path. */
export function expandHome(filePath: string): string {
  if (filePath === "~") return os.homedir();
  return filePath.startsWith("~/") ? path.join(os.homedir(), filePath.slice(2)) : filePath;
}

/** `*** Move to:` is OpenCode v2's move line; `*** Move to File:` is kept. */
const PATCH_FILE_MARKER = /\*\*\* (?:(?:Add|Update|Delete) File|Move to(?: File)?):\s*(.+)$/gm;

export function extractPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  let match;
  while ((match = PATCH_FILE_MARKER.exec(patchText)) !== null) {
    const raw = match[1].trim();
    if (raw) {
      paths.push(expandHome(raw));
    }
  }
  return paths;
}

/**
 * What a patch would add to each file it touches: the `+` lines of every
 * section, keyed by the section's target (a move's destination when present).
 */
export function extractPatchAdditions(patchText: string): { path: string; content: string }[] {
  const additions: { path: string; content: string[] }[] = [];
  let current: { path: string; content: string[] } | undefined;
  for (const line of patchText.split("\n")) {
    const marker = /^\*\*\* (Add File|Update File|Delete File|Move to(?: File)?):\s*(.+)$/.exec(
      line,
    );
    if (marker) {
      if (marker[1].startsWith("Move to") && current) {
        current.path = marker[2].trim();
      } else {
        current = { path: marker[2].trim(), content: [] };
        additions.push(current);
      }
      continue;
    }
    if (current && line.startsWith("+")) current.content.push(line.slice(1));
  }
  return additions.map((entry) => ({
    path: expandHome(entry.path),
    content: entry.content.join("\n"),
  }));
}

export function buildArtifactError(context: CompanionContext, filePath: string): string {
  return artifactRefusal({
    target: filePath,
    resolved: resolveArtifactTarget(filePath, context.repositoryPath),
    companion: context.companionPath,
    repoRoot: context.repositoryPath,
  });
}

/**
 * Resolves its own companion — launch environment first, Projection Root
 * second — rather than taking one from the caller. `AGENTS.md` follows the
 * resolved companion so the two cannot name different repositories.
 */
export function readContext(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): CompanionContext {
  const { context, projection } = resolveCompanionRuntime(env, cwd, { borrow: false });

  let agentsMd = "";
  if (context.companionPath) {
    const agentsMdPath = path.join(context.companionPath, "AGENTS.md");
    try {
      if (fs.existsSync(agentsMdPath)) {
        agentsMd = fs.readFileSync(agentsMdPath, "utf8");
      }
    } catch {
      // Ignore read errors; AGENTS.md is optional
    }
  }

  return { ...context, agentsMd, stalenessLines: stalenessLinesFor(context, projection) };
}

function stalenessLinesFor(
  context: CompanionRuntimeContext,
  projection: ReturnType<typeof resolveCompanionRuntime>["projection"],
): string[] {
  if (!projection) return [];
  /** A sync note repeats the persisted Git line it came from. */
  return [
    ...new Set([
      ...projectionStalenessLines(projection, projectionFreshness(projection)),
      ...persistedCompanionGitStalenessLines(context.companionPath, undefined, "opencode"),
      ...(context.repositoryPath ? readSessionNotes(context.repositoryPath) : []),
    ]),
  ];
}

/** The session state alone, cheap enough for the TUI to poll: no `AGENTS.md` read, no Git. */
export function readStalenessLines(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string[] {
  const { context, projection } = resolveCompanionRuntime(env, cwd, { borrow: false });
  return stalenessLinesFor(context, projection);
}
