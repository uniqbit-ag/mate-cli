import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  describeSecretFindings,
  gitEnvironment,
  gitTracks,
  isSecretFile,
  LITERAL_PATHSPECS,
  resolveSecretPolicy,
  scanContent,
  type SecretPolicy,
} from "@uniqbit/mate-core/mcp-host";

/**
 * Guarded file access for `mate-mcp serve`: every path is confined to its
 * root, secret files are refused whatever the companion's opt-out says, and
 * content is scanned before it leaves. Nothing here writes.
 */

const execFileAsync = promisify(execFile);

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_READ_LINES = 500;
export const MAX_MATCHES = 200;
/** A listing longer than this is cut; narrow it with a folder. */
export const MAX_LISTED_FILES = 5000;
/** A longer matched line is shortened in the result, after it was scanned whole. */
const MAX_MATCH_TEXT = 1000;

/** A refusal the client sees as a tool error; its message names the path at fault. */
export class ToolRefusal extends Error {}

/**
 * The companion's secret policy with its `guardrails` flag ignored: a server
 * hands files to other clients, so the opt-out for one's own sessions does not
 * apply. The deny list stays the defaults plus the companion's patterns.
 */
export function secretPolicyOf(companionRoot: string): SecretPolicy {
  return resolveSecretPolicy(companionRoot);
}

/** A repository-relative `/`-separated path; refuses an absolute path, `..` and empty input. */
export function normalizeRelative(relPath: string): string {
  const raw = relPath.trim().replaceAll("\\", "/");
  if (raw === "" || raw.startsWith("/") || /^[a-z]:/i.test(raw)) {
    throw new ToolRefusal(`${relPath}: refused, the path must be relative to the root`);
  }
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) {
    throw new ToolRefusal(`${relPath}: refused, the path must not contain ..`);
  }
  if (segments.length === 0) {
    throw new ToolRefusal(`${relPath}: refused, the path names the root itself`);
  }
  return segments.join("/");
}

export interface Confined {
  /** The normalized path as asked. */
  relative: string;
  /** Where it really is, symlinks resolved. */
  real: string;
  /** `real`, relative to the root. */
  realRelative: string;
}

/** Resolves `relPath` inside `root` (a real path); refuses a path that leaves it, also through a symlink. */
export async function confine(root: string, relPath: string): Promise<Confined> {
  const relative = normalizeRelative(relPath);
  const joined = path.join(root, relative);
  let real: string;
  try {
    real = await fs.realpath(joined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ToolRefusal(`${relative}: not found`);
    }
    throw new ToolRefusal(`${relative}: cannot be read`);
  }
  const realRelative = path.relative(root, real);
  if (realRelative === "" || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new ToolRefusal(`${relative}: refused, the path resolves outside the root`);
  }
  return { relative, real, realRelative: realRelative.split(path.sep).join("/") };
}

/** True when `relative` lies under one of `areas`, or there are none. */
export function withinAreas(relative: string, areas: readonly string[] | undefined): boolean {
  if (!areas) return true;
  return areas.some((area) => relative === area || relative.startsWith(`${area}/`));
}

export function refuseSecretPath(relative: string, policy: SecretPolicy): void {
  if (isSecretFile(relative, policy, { windows: false })) {
    throw new ToolRefusal(`${relative}: refused, a secret file`);
  }
}

/** The scan's findings in `content`. A scan engine failure refuses: the check fails closed. */
async function findSecrets(relative: string, content: string) {
  try {
    return await scanContent(relative, content);
  } catch {
    throw new ToolRefusal(`${relative}: refused, the secret scan could not run`);
  }
}

/** Scans `content` and refuses it on a finding, naming the file, line and rule, never the value. */
export async function refuseSecretContent(relative: string, content: string): Promise<void> {
  const findings = await findSecrets(relative, content);
  if (findings.length > 0) {
    throw new ToolRefusal(
      `refused, the secret scan found a secret: ${describeSecretFindings(findings).join(", ")}`,
    );
  }
}

/** Reads a confined text file: secret paths, files over 1 MiB and binary files are refused. */
export async function readConfinedText(
  root: string,
  relPath: string,
  policy: SecretPolicy,
): Promise<{ relative: string; content: string }> {
  const confined = await confine(root, relPath);
  refuseSecretPath(confined.relative, policy);
  refuseSecretPath(confined.realRelative, policy);
  return { relative: confined.relative, content: await readConfined(root, confined) };
}

/**
 * Reads the file `confine` resolved. After opening, the path is resolved again
 * and must still name the opened file: a folder swapped for a symlink between
 * the check and the open is refused instead of read.
 */
async function readConfined(root: string, confined: Confined): Promise<string> {
  const { relative } = confined;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(confined.real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    throw new ToolRefusal(`${relative}: cannot be read`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ToolRefusal(`${relative}: not a file`);
    const again = await confine(root, relative);
    const current = await fs.stat(again.real).catch(() => null);
    if (again.real !== confined.real || current?.dev !== stat.dev || current?.ino !== stat.ino) {
      throw new ToolRefusal(`${relative}: refused, the file changed while it was read`);
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new ToolRefusal(`${relative}: refused, larger than the 1 MiB read limit`);
    }
    const buffer = await handle.readFile().catch(() => {
      throw new ToolRefusal(`${relative}: cannot be read`);
    });
    if (buffer.length > MAX_FILE_BYTES) {
      throw new ToolRefusal(`${relative}: refused, larger than the 1 MiB read limit`);
    }
    if (buffer.includes(0)) throw new ToolRefusal(`${relative}: refused, a binary file`);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

/** A Working Repository as the tools see it. */
export interface RepositoryScope {
  /** Real path of the checkout root, or of the bare repository. */
  root: string;
  areas?: string[];
  policy: SecretPolicy;
  /** Read the files of the bare repository's `HEAD` commit from Git's objects; no checkout exists. */
  bare?: boolean;
}

/** The commit a bare repository serves. */
const SERVED = "HEAD";
/** Tree modes of a regular file; a symlink (120000) or a submodule (160000) is none. */
const FILE_MODES = new Set(["100644", "100755"]);

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  /** `-` for a tree or a submodule. */
  size: string;
  path: string;
}

/** The entries of the served commit's tree under `pathspecs`, recursively, with sizes. */
async function servedTree(root: string, pathspecs: readonly string[]): Promise<TreeEntry[]> {
  const { stdout } = await execFileAsync(
    "git",
    [...LITERAL_PATHSPECS, "ls-tree", "-r", "-z", "-l", "--full-tree", SERVED, "--", ...pathspecs],
    { cwd: root, env: gitEnvironment(), maxBuffer: 256 * 1024 * 1024 },
  );
  return stdout
    .split("\0")
    .filter(Boolean)
    .flatMap((record) => {
      const tab = record.indexOf("\t");
      const [mode, type, oid, size] = record.slice(0, tab).split(/\s+/);
      return tab < 0 || !mode || !type || !oid || !size
        ? []
        : [{ mode, type, oid, size, path: record.slice(tab + 1) }];
    });
}

/** The served commit's file at `relative`; refuses a path it does not hold as a regular file. */
async function readServedText(scope: RepositoryScope, relative: string): Promise<string> {
  const entry = (await servedTree(scope.root, [relative])).find((found) => found.path === relative);
  if (!entry) throw new ToolRefusal(`${relative}: refused, the file is not tracked by Git`);
  if (entry.mode === "120000") throw new ToolRefusal(`${relative}: refused, a symlink`);
  if (entry.type !== "blob" || !FILE_MODES.has(entry.mode)) {
    throw new ToolRefusal(`${relative}: not a file`);
  }
  if (Number(entry.size) > MAX_FILE_BYTES) {
    throw new ToolRefusal(`${relative}: refused, larger than the 1 MiB read limit`);
  }
  const { stdout } = await execFileAsync("git", ["cat-file", "blob", entry.oid], {
    cwd: scope.root,
    env: gitEnvironment(),
    encoding: "buffer",
    maxBuffer: MAX_FILE_BYTES + 1,
  });
  if (stdout.includes(0)) throw new ToolRefusal(`${relative}: refused, a binary file`);
  return stdout.toString("utf8");
}

/** A tracked file's whole text, checked against the areas, the secret paths and Git. */
async function readTrackedText(scope: RepositoryScope, relative: string): Promise<string> {
  if (scope.bare) return readServedText(scope, relative);
  const confined = await confine(scope.root, relative);
  for (const candidate of new Set([confined.relative, confined.realRelative])) {
    refuseOutsideAreas(scope, candidate);
    refuseSecretPath(candidate, scope.policy);
    if (!(await gitTracks(scope.root, candidate))) {
      throw new ToolRefusal(`${relative}: refused, the file is not tracked by Git`);
    }
  }
  return readConfined(scope.root, confined);
}

function refuseOutsideAreas(scope: RepositoryScope, relative: string): void {
  if (!withinAreas(relative, scope.areas)) {
    throw new ToolRefusal(
      `${relative}: refused, outside the repository's areas (${scope.areas!.join(", ")})`,
    );
  }
}

/** The tracked files under `folder` (or the root), inside the areas, secret files left out. */
export async function listTrackedFiles(
  scope: RepositoryScope,
  folder?: string,
): Promise<{ files: string[]; cut: boolean }> {
  const prefix = folder === undefined ? undefined : normalizeRelative(folder);
  const pathspecs = prefix ? [prefix] : (scope.areas ?? []);
  const files = (await trackedPaths(scope, pathspecs)).filter(
    (file) =>
      withinAreas(file, scope.areas) &&
      (prefix === undefined || file === prefix || file.startsWith(`${prefix}/`)) &&
      !isSecretFile(file, scope.policy, { windows: false }),
  );
  return files.length > MAX_LISTED_FILES
    ? { files: files.slice(0, MAX_LISTED_FILES), cut: true }
    : { files, cut: false };
}

async function trackedPaths(
  scope: RepositoryScope,
  pathspecs: readonly string[],
): Promise<string[]> {
  if (scope.bare) {
    return (await servedTree(scope.root, pathspecs))
      .filter((entry) => FILE_MODES.has(entry.mode))
      .map((entry) => entry.path);
  }
  const { stdout } = await execFileAsync(
    "git",
    [...LITERAL_PATHSPECS, "ls-files", "-z", "--", ...pathspecs],
    { cwd: scope.root, env: gitEnvironment(), maxBuffer: 256 * 1024 * 1024 },
  );
  return stdout.split("\0").filter(Boolean);
}

export interface FileSlice {
  path: string;
  line: number;
  endLine: number;
  totalLines: number;
  content: string;
  /** True when lines after `endLine` were left out because no `endLine` was asked. */
  cut: boolean;
}

/** Splits text into lines; a final newline ends the last line instead of starting another. */
function linesOf(content: string): string[] {
  if (content === "") return [];
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Reads lines `line`..`endLine` of a tracked file, at most 500 of them; the whole file is scanned first. */
export async function readTrackedFile(
  scope: RepositoryScope,
  relPath: string,
  range: { line?: number; endLine?: number } = {},
): Promise<FileSlice> {
  const relative = normalizeRelative(relPath);
  refuseOutsideAreas(scope, relative);
  refuseSecretPath(relative, scope.policy);
  const start = range.line ?? 1;
  if (!Number.isInteger(start) || start < 1) {
    throw new ToolRefusal(`${relative}: line must be a whole number from 1`);
  }
  if (range.endLine !== undefined) {
    if (!Number.isInteger(range.endLine) || range.endLine < start) {
      throw new ToolRefusal(`${relative}: endLine must be a whole number from line on`);
    }
    if (range.endLine - start + 1 > MAX_READ_LINES) {
      throw new ToolRefusal(
        `${relative}: refused, a read returns at most ${MAX_READ_LINES} lines per call`,
      );
    }
  }
  const content = await readTrackedText(scope, relative);
  const lines = linesOf(content);
  if (start > Math.max(lines.length, 1)) {
    throw new ToolRefusal(`${relative}: line ${start} is past the end (${lines.length} lines)`);
  }
  // The whole file, not the slice: a slice can cut a secret's marker off,
  // such as the BEGIN line of a private key, and pass the scan.
  await refuseSecretContent(relative, content);
  const end = Math.min(range.endLine ?? start + MAX_READ_LINES - 1, lines.length);
  const slice = lines.slice(start - 1, end).join("\n");
  return {
    path: relative,
    line: start,
    endLine: end,
    totalLines: lines.length,
    content: slice,
    cut: range.endLine === undefined && end < lines.length,
  };
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  /** True when more than 200 matches were found and the rest left out. */
  cut: boolean;
}

/**
 * The matches of the files whose whole content passes the guards and the scan.
 * A file with a finding, or one that cannot be read under the guards, loses its
 * matches without a word: a refusal would tell the client that its query
 * matched a secret, so a query could guess the secret piece by piece.
 */
async function withoutSecretFiles(
  scope: RepositoryScope,
  matches: readonly SearchMatch[],
): Promise<SearchMatch[]> {
  const clean = new Set<string>();
  for (const file of new Set(matches.map((match) => match.path))) {
    let content: string;
    try {
      content = scope.bare
        ? await readServedText(scope, file)
        : (await readConfinedText(scope.root, file, scope.policy)).content;
    } catch (error) {
      if (error instanceof ToolRefusal) continue;
      throw error;
    }
    if ((await findSecrets(file, content)).length === 0) clean.add(file);
  }
  return matches.filter((match) => clean.has(match.path));
}

function shorten(match: SearchMatch): SearchMatch {
  return match.text.length > MAX_MATCH_TEXT
    ? { ...match, text: `${match.text.slice(0, MAX_MATCH_TEXT)}…` }
    : match;
}

/** Runs `git grep` and stops once one match past the cap is seen. */
function gitGrep(
  scope: RepositoryScope,
  query: string,
  accept: (match: SearchMatch) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [
        ...LITERAL_PATHSPECS,
        "grep",
        "-F",
        "-n",
        "-I",
        "-z",
        "--no-color",
        "--full-name",
        "-e",
        query,
        ...(scope.bare ? [SERVED] : []),
        "--",
        ...(scope.areas ?? []),
      ],
      { cwd: scope.root, env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let buffered = "";
    let stopped = false;
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stopped) return;
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const record = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        const first = record.indexOf("\0");
        const second = record.indexOf("\0", first + 1);
        if (first < 0 || second < 0) continue;
        const named = record.slice(0, first);
        const match = {
          path: scope.bare ? named.slice(`${SERVED}:`.length) : named,
          line: Number(record.slice(first + 1, second)),
          text: record.slice(second + 1),
        };
        if (!accept(match)) {
          stopped = true;
          child.kill();
          return;
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      // 1 means no match; a killed run was stopped on purpose.
      if (stopped || code === 0 || code === 1) resolve();
      else reject(new ToolRefusal(`git grep failed: ${stderr.trim().split("\n")[0] ?? code}`));
    });
  });
}

/** A literal, case-sensitive search of the tracked text files, at most 200 matches. */
export async function searchTrackedFiles(
  scope: RepositoryScope,
  query: string,
): Promise<SearchResult> {
  if (query === "") throw new ToolRefusal("the query must not be empty");
  const matches: SearchMatch[] = [];
  let cut = false;
  await gitGrep(scope, query, (match) => {
    if (!withinAreas(match.path, scope.areas)) return true;
    if (isSecretFile(match.path, scope.policy, { windows: false })) return true;
    if (matches.length === MAX_MATCHES) {
      cut = true;
      return false;
    }
    matches.push(match);
    return true;
  });
  const shown = await withoutSecretFiles(scope, matches);
  return { matches: shown.map(shorten), cut };
}

/**
 * A literal, case-sensitive search of the given files under `root`. A file
 * that cannot be read under the guards, or in which the scan finds a secret,
 * is skipped, not reported.
 */
export async function searchConfinedFiles(
  root: string,
  files: readonly string[],
  query: string,
  policy: SecretPolicy,
): Promise<SearchResult> {
  if (query === "") throw new ToolRefusal("the query must not be empty");
  const matches: SearchMatch[] = [];
  for (const file of files) {
    let content: string;
    try {
      ({ content } = await readConfinedText(root, file, policy));
    } catch (error) {
      if (error instanceof ToolRefusal) continue;
      throw error;
    }
    const found = linesOf(content).flatMap((text, index) =>
      text.includes(query) ? [{ path: file, line: index + 1, text }] : [],
    );
    if (found.length === 0 || (await findSecrets(file, content)).length > 0) continue;
    for (const match of found) {
      if (matches.length === MAX_MATCHES) return { matches: matches.map(shorten), cut: true };
      matches.push(match);
    }
  }
  return { matches: matches.map(shorten), cut: false };
}
