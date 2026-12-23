import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { isRecord } from "../../runtime/is-record";
import { foldCase, isStrictlyWithin, physicalPath } from "../../runtime/physical-path";
import { companionFrameworkConfigPath } from "../../runtime/policy";
import { slashPath } from "../../runtime/slash-path";

export interface CompanionWritePolicy {
  /** Lower-case extensions with their dot that count as text artifacts. */
  textExtensions: string[];
  /** Companion-relative folder, the only one that takes files with a binary extension. */
  binaryExportsDir: string;
  /** Lower-case extensions with their dot that belong below `binaryExportsDir`. */
  binaryExtensions: string[];
}

export interface WritePolicy {
  companion: CompanionWritePolicy;
}

export type CompanionWriteVerdict =
  | { ok: true; kind: "text" | "binary-export" | "other"; targetPath: string; relativePath: string }
  | { ok: false; reason: string };

const DEFAULT_TEXT_EXTENSIONS = [".md", ".yaml", ".yml", ".json", ".csv", ".txt"];
const DEFAULT_BINARY_EXTENSIONS = [".docx", ".xlsx", ".pdf", ".pptx"];
const DEFAULT_BINARY_EXPORTS_DIR = "exports";

const GIT_FOLDER = /^(?:\.git|git~\d+)$/;
const MATE_FOLDER = /^(?:\.mate|mate~\d+)$/;

/** NTFS ignores trailing dots and spaces and reads `name:stream` as `name`. */
const windowsName = (segment: string): string => segment.replace(/:.*$/s, "").replace(/[. ]+$/, "");

/** HFS+ ignores these code points when it compares names. */
const withoutHfsIgnorable = (segment: string): string =>
  segment.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "");

function reservedFolder(segments: readonly string[]): ".git" | ".mate" | undefined {
  for (const [index, segment] of segments.entries()) {
    const name = foldCase(windowsName(withoutHfsIgnorable(segment)));
    if (GIT_FOLDER.test(name)) return ".git";
    if (index === 0 && MATE_FOLDER.test(name)) return ".mate";
  }
  return undefined;
}

type ResolvedTarget = { ok: true; root: string; target: string } | { ok: false; reason: string };

const refuse = (reason: string): ResolvedTarget => ({ ok: false, reason });

/** Where a companion-relative path leads; refuses one that leaves the companion or enters `.git` or `.mate`. */
export function resolveInCompanion(companionRoot: string, relativePath: string): ResolvedTarget {
  const clean = relativePath.replaceAll("\\", "/");
  if (!clean) return refuse("Target path must not be empty.");
  if (clean.includes("\0")) return refuse("Target path must not contain NUL bytes.");
  if (clean.startsWith("/") || /^[a-z]:/i.test(clean)) {
    return refuse("Target path must be relative to the companion, not absolute.");
  }
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return refuse("Target path must not contain empty, `.` or `..` segments.");
  }
  if (segments.some((segment) => /[. ]$/.test(segment))) {
    return refuse("Target path segments must not end with a dot or a space.");
  }
  const reserved = reservedFolder(segments);
  if (reserved) return refuse(`Target path is inside \`${reserved}/\`, which is reserved.`);

  const root = physicalPath(path.resolve(companionRoot));
  const target = physicalPath(path.join(root, ...segments));
  if (physicalPath(target) !== target) {
    return refuse("Target path leads through too many links.");
  }
  if (!isStrictlyWithin(target, root)) {
    return refuse("Target path resolves outside the companion.");
  }
  const resolvedReserved = reservedFolder(slashPath(path.relative(root, target)).split("/"));
  if (resolvedReserved) {
    return refuse(`Target path resolves inside \`${resolvedReserved}/\`, which is reserved.`);
  }
  return { ok: true, root, target };
}

function extensionList(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) return [...fallback];
  const extensions = new Set<string>();
  for (const entry of value) {
    const match = typeof entry === "string" ? /^\.?([a-z0-9]+)$/i.exec(entry.trim()) : null;
    if (!match) return [...fallback];
    extensions.add(`.${match[1].toLowerCase()}`);
  }
  return [...extensions];
}

function exportsDir(value: unknown, companionPath: string): string {
  if (typeof value !== "string") return DEFAULT_BINARY_EXPORTS_DIR;
  const clean = value.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return resolveInCompanion(companionPath, clean).ok ? clean : DEFAULT_BINARY_EXPORTS_DIR;
}

function declaredCompanionPolicy(companionPath: string): Record<string, unknown> {
  let config: unknown;
  try {
    config = parse(fs.readFileSync(companionFrameworkConfigPath(companionPath), "utf8"));
  } catch {
    return {};
  }
  const writePolicy = isRecord(config) ? config.writePolicy : undefined;
  return isRecord(writePolicy) && isRecord(writePolicy.companion) ? writePolicy.companion : {};
}

/**
 * Reads `writePolicy.companion` from the companion's `framework.yaml` on every call. A missing
 * or malformed key, a list with one malformed entry included, takes its default. An export
 * folder that leaves the companion or enters `.git` or `.mate`, also through a link, becomes
 * `exports`.
 */
export function resolveWritePolicy(companionPath: string): WritePolicy {
  const declared = declaredCompanionPolicy(companionPath);
  return {
    companion: {
      textExtensions: extensionList(declared.textExtensions, DEFAULT_TEXT_EXTENSIONS),
      binaryExportsDir: exportsDir(declared.binaryExportsDir, companionPath),
      binaryExtensions: extensionList(declared.binaryExtensions, DEFAULT_BINARY_EXTENSIONS),
    },
  };
}

/**
 * Judges a write to a companion-relative path. It refuses a path that leaves the companion or
 * enters `.git` at any depth or `.mate` at the root, also through a link, and a file with a
 * binary extension outside `binaryExportsDir`. On success, write to `targetPath`, which has its
 * links resolved; the verdict holds for the links on disk at the time of the call.
 */
export function evaluateCompanionWrite(input: {
  companionRoot: string;
  relativePath: string;
  policy: WritePolicy;
}): CompanionWriteVerdict {
  const resolved = resolveInCompanion(input.companionRoot, input.relativePath);
  if (!resolved.ok) return resolved;

  const { root, target } = resolved;
  const { binaryExtensions, binaryExportsDir, textExtensions } = input.policy.companion;
  const accepted = {
    ok: true,
    targetPath: target,
    relativePath: slashPath(path.relative(root, target)),
  } as const;

  const name = path.basename(target);
  const extension = path.extname(name).toLowerCase();
  const binaryExtension = [extension, path.extname(windowsName(name)).toLowerCase()].find((entry) =>
    binaryExtensions.includes(entry),
  );
  if (binaryExtension) {
    const exportsFolder = resolveInCompanion(input.companionRoot, binaryExportsDir);
    if (!exportsFolder.ok || !isStrictlyWithin(foldCase(target), foldCase(exportsFolder.target))) {
      return {
        ok: false,
        reason: `Files with the extension \`${binaryExtension}\` must be written below \`${binaryExportsDir}/\`.`,
      };
    }
    return { ...accepted, kind: "binary-export" };
  }
  return { ...accepted, kind: textExtensions.includes(extension) ? "text" : "other" };
}
