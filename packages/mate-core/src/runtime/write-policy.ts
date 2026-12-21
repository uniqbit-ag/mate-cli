import os from "node:os";
import path from "node:path";

import { isWithin, physicalPath } from "./physical-path";
import { matchesPattern } from "./workflow/globs";

export interface CompanionWritePolicy {
  /** File extensions allowed as Git-versioned text artifacts inside the companion. */
  textExtensions: string[];
  /** Companion-relative directory where generated binary exports (.docx, .xlsx, .pdf) belong. */
  binaryExportsDir: string;
  /** File extensions treated as binary exports (kept inside `binaryExportsDir`, never scattered in Git). */
  binaryExtensions: string[];
}

export interface WritePolicy {
  companion: CompanionWritePolicy;
  /** Working-repository-relative path globs where artifact writes are allowed (e.g. `docs/**`). */
  allowWorkingRepoPaths: string[];
  /**
   * Whether artifact-like writes outside the working repository inside the OS temp directory are
   * permitted. Defaults to `false` to preserve the strict CLI guardrail unless opted in.
   */
  allowSystemTemp: boolean;
}

export type SourceKind = "knowledge-folder" | "code-repo" | "mcp";
export type SourceSensitivity = "public" | "internal" | "confidential" | "strictly-confidential";
export type SourceAccess = "read-only" | "write-exports" | "code-delivery";

export interface CompanionSourceConfig {
  id: string;
  label: string;
  kind: SourceKind;
  path?: string;
  sensitivity: SourceSensitivity;
  access: SourceAccess;
}

export const DEFAULT_TEXT_EXTENSIONS = [".md", ".yaml", ".yml", ".json", ".csv", ".txt"] as const;
export const DEFAULT_BINARY_EXTENSIONS = [".docx", ".xlsx", ".pdf", ".pptx"] as const;
export const DEFAULT_BINARY_EXPORTS_DIR = "exports";

export function defaultWritePolicy(): WritePolicy {
  return {
    companion: {
      textExtensions: [...DEFAULT_TEXT_EXTENSIONS],
      binaryExportsDir: DEFAULT_BINARY_EXPORTS_DIR,
      binaryExtensions: [...DEFAULT_BINARY_EXTENSIONS],
    },
    allowWorkingRepoPaths: [],
    allowSystemTemp: false,
  };
}

/** With the 8.3 short names NTFS gives them. */
const GIT_FOLDER_NAMES = new Set([".git", "git~1"]);
const MATE_FOLDER_NAMES = new Set([".mate", "mate~1"]);

/** NTFS ignores letter case and trailing dots and spaces, and reads `name:stream` as `name`. */
const folderName = (segment: string): string =>
  segment
    .replace(/:.*$/s, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();

/** The reserved segment `segments` enters: `.git` at any depth, `.mate` at the root. */
function reservedSegment(segments: readonly string[]): string | undefined {
  return segments.find(
    (segment, index) =>
      GIT_FOLDER_NAMES.has(folderName(segment)) ||
      (index === 0 && MATE_FOLDER_NAMES.has(folderName(segment))),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeExtensions(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (/^\.[a-z0-9]+$/.test(ext) && !out.includes(ext)) out.push(ext);
  }
  return out.length > 0 ? out : [...fallback];
}

function sanitizeRelativeDir(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const clean = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  if (!clean) return fallback;
  const segments = clean.split("/");
  if (
    segments.some((seg) => seg === "" || seg === "." || seg === "..") ||
    reservedSegment(segments) !== undefined
  ) {
    return fallback;
  }
  return clean;
}

function sanitizeGlobs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const clean = entry.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!clean) continue;
    const segments = clean.split("/");
    if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) continue;
    if (reservedSegment(segments) !== undefined) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Parses an optional `writePolicy` block from `.mate/config/framework.yaml`, falling back safely. */
export function parseWritePolicy(value: unknown): WritePolicy {
  const defaults = defaultWritePolicy();
  if (!isRecord(value)) return defaults;

  const companion = isRecord(value.companion) ? value.companion : undefined;
  return {
    companion: {
      textExtensions: normalizeExtensions(companion?.textExtensions, DEFAULT_TEXT_EXTENSIONS),
      binaryExportsDir: sanitizeRelativeDir(
        companion?.binaryExportsDir,
        DEFAULT_BINARY_EXPORTS_DIR,
      ),
      binaryExtensions: normalizeExtensions(companion?.binaryExtensions, DEFAULT_BINARY_EXTENSIONS),
    },
    allowWorkingRepoPaths: sanitizeGlobs(value.allowWorkingRepoPaths),
    allowSystemTemp: value.allowSystemTemp === true,
  };
}

const VALID_KINDS = new Set<SourceKind>(["knowledge-folder", "code-repo", "mcp"]);
const VALID_SENSITIVITIES = new Set<SourceSensitivity>([
  "public",
  "internal",
  "confidential",
  "strictly-confidential",
]);
const VALID_ACCESS = new Set<SourceAccess>(["read-only", "write-exports", "code-delivery"]);

/** Parses optional `sources` entries declared in `.mate/config/framework.yaml`. */
export function parseCompanionSources(value: unknown): CompanionSourceConfig[] {
  if (!Array.isArray(value)) return [];
  const out: CompanionSourceConfig[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id)) continue;
    const kind = entry.kind as SourceKind;
    if (!VALID_KINDS.has(kind)) continue;
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;
    const sensitivity = VALID_SENSITIVITIES.has(entry.sensitivity as SourceSensitivity)
      ? (entry.sensitivity as SourceSensitivity)
      : "internal";
    const defaultAccess: SourceAccess = kind === "code-repo" ? "code-delivery" : "read-only";
    const access = VALID_ACCESS.has(entry.access as SourceAccess)
      ? (entry.access as SourceAccess)
      : defaultAccess;
    const sourcePath =
      typeof entry.path === "string" && entry.path.trim() ? entry.path.trim() : undefined;
    seen.add(id);
    out.push({
      id,
      label,
      kind,
      ...(sourcePath !== undefined ? { path: sourcePath } : {}),
      sensitivity,
      access,
    });
  }
  return out;
}

function isSystemTempPath(resolvedTarget: string): boolean {
  const roots = new Set<string>([physicalPath(os.tmpdir())]);
  if (process.platform !== "win32") {
    roots.add(physicalPath("/tmp"));
  }
  for (const root of roots) {
    if (isWithin(resolvedTarget, root)) return true;
  }
  return false;
}

/**
 * Whether `resolvedTarget` (already resolved through symlinks via `resolveArtifactTarget`) is
 * explicitly permitted by `policy` outside the companion repository.
 */
export function isAllowedByWritePolicy(input: {
  resolvedTarget: string;
  repoRoot: string;
  policy: WritePolicy;
}): boolean {
  const { resolvedTarget, policy } = input;
  const repoReal = physicalPath(path.normalize(input.repoRoot));

  if (isWithin(resolvedTarget, repoReal)) {
    if (policy.allowWorkingRepoPaths.length === 0) return false;
    const rel = path.relative(repoReal, resolvedTarget).split(path.sep).join("/");
    // Even a `**` grant never reaches Git internals or Mate's own state.
    if (reservedSegment(rel.split("/")) !== undefined) return false;
    return policy.allowWorkingRepoPaths.some((pattern) => matchesPattern(pattern, rel));
  }

  if (policy.allowSystemTemp && isSystemTempPath(resolvedTarget)) {
    return true;
  }

  return false;
}

export type CompanionWriteVerdict =
  | { ok: true; kind: "text" | "binary-export" | "other"; targetPath: string; relativePath: string }
  | { ok: false; reason: string };

/**
 * Evaluates a write inside a companion repository (used by programmatic / headless write guards):
 * - Prevents traversal outside the companion and writes into `.mate/` or `.git/`.
 * - Routes binary export formats (`.docx`, `.xlsx`, `.pdf`, `.pptx`) into `binaryExportsDir` so
 *   binary files do not bloat Git-tracked knowledge folders.
 */
export function evaluateCompanionWrite(input: {
  companionRoot: string;
  relativePath: string;
  policy: WritePolicy;
}): CompanionWriteVerdict {
  const clean = input.relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!clean) {
    return { ok: false, reason: "Target path must not be empty." };
  }
  if (clean.includes("\0")) {
    return { ok: false, reason: "Target path must not contain NUL bytes." };
  }
  if (/^[a-zA-Z]:/.test(clean)) {
    return { ok: false, reason: "Target path must be companion-relative, not a drive path." };
  }
  const segments = clean.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return {
      ok: false,
      reason: "Target path must stay inside the companion without `..` segments.",
    };
  }
  // Windows drops a trailing dot or space, so `.git.` would land in `.git`.
  if (segments.some((seg) => seg.endsWith(".") || seg.endsWith(" "))) {
    return { ok: false, reason: "Target path segments must not end with a dot or a space." };
  }
  const reserved = reservedSegment(segments);
  if (reserved !== undefined) {
    return { ok: false, reason: `Writes inside \`${reserved}/\` are reserved for Mate.` };
  }

  const companionReal = physicalPath(path.resolve(input.companionRoot));
  const targetPath = path.join(companionReal, ...segments);
  const resolved = physicalPath(targetPath);
  const resolvedRel = path.relative(companionReal, resolved).split(path.sep).join("/");
  if (!isWithin(resolved, companionReal) || resolvedRel === "") {
    return { ok: false, reason: "Target path resolves outside the companion repository." };
  }
  const resolvedSegments = resolvedRel.split("/");
  const resolvedReserved = reservedSegment(resolvedSegments);
  if (resolvedReserved !== undefined) {
    return {
      ok: false,
      reason: `Target path resolves inside \`${resolvedReserved}/\`, which is reserved for Mate.`,
    };
  }

  const ext = path.extname(resolved).toLowerCase();
  const { binaryExtensions, binaryExportsDir, textExtensions } = input.policy.companion;

  if (ext && binaryExtensions.includes(ext)) {
    const exportsSegments = binaryExportsDir.split("/");
    const insideExports =
      resolvedSegments.length > exportsSegments.length &&
      exportsSegments.every(
        (seg, index) => seg.toLowerCase() === resolvedSegments[index]!.toLowerCase(),
      );
    if (!insideExports) {
      return {
        ok: false,
        reason: `Binary export \`${ext}\` files must be written under \`${binaryExportsDir}/\` (not scattered in Git-tracked companion folders).`,
      };
    }
    return { ok: true, kind: "binary-export", targetPath: resolved, relativePath: resolvedRel };
  }

  const kind = ext && textExtensions.includes(ext) ? "text" : "other";
  return { ok: true, kind, targetPath: resolved, relativePath: resolvedRel };
}
