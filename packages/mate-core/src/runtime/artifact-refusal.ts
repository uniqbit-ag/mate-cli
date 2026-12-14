/** The artifact-write refusal both runtimes print, so either guard can import it. */
import fs from "node:fs";
import path from "node:path";

import { FRAMEWORK_NAME } from "./framework";
import { absoluteAsWritten, isWithin, physicalPath } from "./physical-path";

/** Matched by consumers and tests; keep byte-identical. */
export const ARTIFACT_REFUSAL_HEADLINE = "artifact writes must go to the companion framework path.";

export interface ArtifactRefusalInput {
  /** As the tool supplied it, relative or absolute. */
  target: string;
  /** The absolute path the guard judged. */
  resolved: string;
  companion: string;
  /** The Working Repository root relative targets resolve against. */
  repoRoot: string;
  /** A shell expansion in the target, as written, that the command text does not settle. */
  unresolved?: string;
}

/**
 * The absolute path both guards judge: a relative target resolves against the repo root, never a `cd`.
 * Links are followed before the verdict: the secret and containment checks judge the file
 * the kernel would open, not the spelling the model chose, so a benign-named link into a
 * secret is judged as the secret — and a `..` after a link applies to the link target's
 * parent, the way the kernel resolves it, not to the spelled parent. A target that does
 * not exist yet keeps its missing tail as written, so a new file is still judged where
 * it would land.
 */
export function resolveArtifactTarget(target: string, repoRoot: string): string {
  return physicalPath(repoRoot ? absoluteAsWritten(target, repoRoot) : target);
}

/**
 * The part of `target` below `root`, spelled as typed and as resolved on disk, each as
 * `/relative/path` (typed first; one entry when they agree; none when the resolved target is
 * outside `root`). Markers match case-sensitively, so a guard checks both: a case-insensitive
 * filesystem resolves a typed `docs/specs` to an on-disk `docs/Specs` and a typed `Specs` to
 * an on-disk `specs`, and either spelling may name an artifact folder. `root` is the physical
 * root; `repoRoot` is what relative targets resolve against.
 */
export function spellingsBelowRoot(target: string, repoRoot: string, root: string): string[] {
  const resolved = resolveArtifactTarget(target, repoRoot);
  if (!isWithin(resolved, root)) return [];

  const spellings = [path.sep + path.relative(root, resolved)];
  const typed = path.normalize(repoRoot ? absoluteAsWritten(target, repoRoot) : target);
  if (!path.isAbsolute(typed)) return spellings;

  // The typed spelling is lexical: a root reached through a link or in another letter case
  // still anchors it, found as the nearest ancestor that resolves to `root`.
  for (let anchor = typed; ; anchor = path.dirname(anchor)) {
    if (anchor === root || physicalPath(anchor) === root) {
      const spelling = path.sep + path.relative(anchor, typed);
      if (!spellings.includes(spelling)) spellings.unshift(spelling);
      break;
    }
    if (path.dirname(anchor) === anchor) break;
  }
  return spellings;
}

/**
 * Product documentation: a `storybook`/`.storybook` folder, or a `docs` folder holding a
 * `package.json` (a docs site, not agent notes). The segment match is case-sensitive like
 * the markers; the `package.json` is looked up on disk under `root`.
 */
function isProductDocumentation(root: string, spelling: string): boolean {
  const parts = spelling.split(path.sep).filter(Boolean);
  return parts.some((part, index) => {
    if (part === ".storybook" || part === "storybook") return true;
    return (
      part === "docs" &&
      fs.existsSync(path.join(root, ...parts.slice(0, index + 1), "package.json"))
    );
  });
}

const SKILL_CONTAINERS = new Set(["skills", "templates"]);

function isPackagedSkill(spelling: string, markers: readonly string[]): boolean {
  const normalized = spelling.replaceAll("\\", "/");
  if (markers.some((marker) => normalized.includes(marker))) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment.startsWith("."))) return false;
  const [top, , ...inPackage] = segments;
  const skillFolderParents = inPackage.slice(0, -2);
  return (
    top === "packages" &&
    segments.at(-1) === "SKILL.md" &&
    skillFolderParents.some((folder) => SKILL_CONTAINERS.has(folder))
  );
}

/**
 * Whether a write to `target` is an artifact write in the repository at `root`: some
 * spelling from {@link spellingsBelowRoot} is artifact-like and is neither product
 * documentation nor, when `skillMarkers` is given, a packaged skill outside those markers.
 * Each spelling is judged alone, so a link from `docs/` or `storybook/` into a marker folder
 * is still refused. A target outside `root` is judged as the resolved path, with no exemption.
 */
export function isRepositoryArtifact(
  target: string,
  base: string,
  root: string,
  isArtifact: (filePath: string) => boolean,
  skillMarkers?: readonly string[],
): boolean {
  const spellings = spellingsBelowRoot(target, base, root);
  if (!spellings.length) return isArtifact(resolveArtifactTarget(target, base));
  return spellings.some(
    (spelling) =>
      isArtifact(spelling) &&
      !isProductDocumentation(root, spelling) &&
      !(skillMarkers && isPackagedSkill(spelling, skillMarkers)),
  );
}

function relativeInside(target: string, root: string): string | null {
  // The target arrives followed through links; the root is followed the same way, or a
  // repository reached through a link (macOS `/var` → `/private/var`) would read as outside.
  const physicalRoot = physicalPath(path.normalize(root));
  // Only a whole `..` segment leaves the root; a `..`-named file under it stays inside.
  if (!isWithin(target, physicalRoot)) return null;
  return path.relative(physicalRoot, path.normalize(target));
}

/** The refusal text, without a trailing newline. */
export function artifactRefusal({
  target,
  resolved,
  companion,
  repoRoot,
  unresolved,
}: ArtifactRefusalInput): string {
  const isRelative = !unresolved && !path.isAbsolute(target);
  const inside = unresolved ? null : relativeInside(resolved, repoRoot);
  const suggested = inside ? path.join(companion, inside) : null;

  const lines = [
    `${FRAMEWORK_NAME} guardrail: ${ARTIFACT_REFUSAL_HEADLINE}`,
    ` target:    ${target}`,
  ];
  if (isRelative) lines.push(` resolved:  ${resolved}`);
  lines.push(` companion: ${companion}`);
  if (suggested) lines.push(` suggested: ${suggested}`);
  if (isRelative) {
    lines.push(
      "Relative paths resolve against the working repository; a preceding `cd` is not followed.",
    );
  }
  if (unresolved) {
    lines.push(
      `The guardrail cannot expand ${unresolved}: it follows only a variable assigned a literal value earlier in the same straight-line command, quoted where the value holds a space or glob character.`,
      `Use a literal absolute path under ${companion}.`,
    );
  } else {
    lines.push(
      suggested
        ? "Rewrite to the suggested absolute path and retry."
        : `Use an absolute path under ${companion}.`,
    );
  }
  if (path.basename(target) === "CLAUDE.md") {
    lines.push(`Note: CLAUDE.md already lives in the companion repo at ${companion}/CLAUDE.md.`);
  }
  return lines.join("\n");
}
