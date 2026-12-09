/** The artifact-write refusal both runtimes print, so either guard can import it. */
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
