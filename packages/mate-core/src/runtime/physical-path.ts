import fs from "node:fs";
import path from "node:path";

const MAX_SYMLINKS = 40;
export const PATH_SEPARATORS = path.sep === "\\" ? /[\\/]/ : /\//;

/**
 * Where the kernel would land `target`: a link is followed before a later `..`
 * applies, so `link/..` is the link target's parent (unlike `path.normalize`
 * and `fs.realpathSync`). Missing segments stay as written; the existing part
 * is spelled as on disk, so case-insensitive filesystems compare equal.
 */
export function physicalPath(target: string): string {
  return onDiskSpelling(walkSegments(target));
}

/**
 * `target` made absolute against `base` without normalising it: `link/..`
 * must stay for the kernel, and for {@link physicalPath}, to resolve.
 */
export function absoluteAsWritten(target: string, base: string): string {
  return path.isAbsolute(target) ? target : `${base}${path.sep}${target}`;
}

/**
 * Absolute and normalised, unless a link before a `..` makes the normalised
 * spelling name another folder; then {@link physicalPath}. Only a path with
 * `..` touches the filesystem; a missing one stays as written.
 */
export function canonicalPath(target: string): string {
  if (!target) return target;
  const normalised = path.resolve(target);
  if (!target.split(PATH_SEPARATORS).includes("..")) return normalised;
  if (!fs.existsSync(target)) return target;
  const physical = physicalPath(target);
  return physicalPath(normalised) === physical ? normalised : physical;
}

const GIT_BASH_DRIVE = /^\/([A-Za-z])(?=\/|$)/;

/**
 * On Windows, a Git Bash drive path (`/c/acme`) spelled as Windows does (`C:\acme`);
 * any other path, and any path elsewhere, stays as written.
 */
export function fromGitBashPath(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const drive = platform === "win32" ? GIT_BASH_DRIVE.exec(target) : null;
  if (!drive) return target;
  const rest = target.slice(drive[0].length).replaceAll("/", "\\");
  return `${drive[1]!.toUpperCase()}:${rest || "\\"}`;
}

export const foldCase = (filePath: string) => filePath.normalize("NFC").toLowerCase();

/** Lexical containment; only a whole `..` segment leaves `root` (`root/..notes` is inside). */
export function isWithin(target: string, root: string): boolean {
  const relative = path.relative(path.normalize(root), path.normalize(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** {@link isWithin}, except that `root` itself is not inside. */
export function isStrictlyWithin(target: string, root: string): boolean {
  return isWithin(target, root) && path.relative(root, target) !== "";
}

/** Windows also spells a folder by its 8.3 short name, which no letter-case comparison matches. */
function isSpellingOf(real: string, walked: string): boolean {
  return process.platform === "win32" || foldCase(real) === foldCase(walked);
}

function onDiskSpelling(walked: string): string {
  const missing: string[] = [];
  for (let existing = walked; ; existing = path.dirname(existing)) {
    const real = realPathOrNull(existing);
    if (real !== null && isSpellingOf(real, existing)) {
      return path.join(real, ...missing);
    }
    if (path.dirname(existing) === existing) return walked;
    missing.unshift(path.basename(existing));
  }
}

export function realPathOrNull(filePath: string): string | null {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return null;
  }
}

function walkSegments(target: string): string {
  const absolute = path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`;
  const { root } = path.parse(absolute);
  const pending = absolute.slice(root.length).split(PATH_SEPARATORS);
  let current = root;
  let links = 0;
  while (pending.length > 0) {
    const segment = pending.shift() as string;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      current = path.dirname(current);
      continue;
    }
    const candidate = path.join(current, segment);
    const link = links < MAX_SYMLINKS ? readLink(candidate) : null;
    if (link === null) {
      current = candidate;
      continue;
    }
    links++;
    const linkRoot = path.parse(link).root;
    if (linkRoot) current = linkRoot;
    pending.unshift(...link.slice(linkRoot.length).split(PATH_SEPARATORS));
  }
  return current;
}

function readLink(candidate: string): string | null {
  try {
    return fs.lstatSync(candidate).isSymbolicLink() ? fs.readlinkSync(candidate) : null;
  } catch {
    return null;
  }
}
