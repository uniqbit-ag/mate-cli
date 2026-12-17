import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import {
  gitEnvironment,
  isSecretFile,
  LITERAL_PATHSPECS,
  type SecretPolicy,
} from "@uniqbit/mate-core/mcp-host";

import {
  confine,
  MAX_FILE_BYTES,
  normalizeRelative,
  readConfined,
  refuseSecretContent,
  refuseSecretPath,
  ToolRefusal,
  withinAreas,
  linesOf,
} from "./guards";
import { searchContents, type FileContent, type SearchResult } from "./search";

const execFileAsync = promisify(execFile);

export const MAX_READ_LINES = 500;
/** A listing longer than this is cut; narrow it with a folder. */
export const MAX_LISTED_FILES = 5000;
const MAX_LISTING_BYTES = 256 * 1024 * 1024;
const SEARCH_BATCH = 50;

const SERVED_REV = "HEAD";
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";

/** A Working Repository as the tools see it. */
export interface RepositoryScope {
  /** Real path of the checkout root, or of the bare repository. */
  root: string;
  areas?: string[];
  policy: SecretPolicy;
  /** Read the files of the bare repository's `HEAD` commit from Git's objects; no checkout exists. */
  bare?: boolean;
  /** The commit a bare repository serves, read instead of `HEAD`, which another server may move. */
  commit?: string;
}

interface TrackedEntry {
  path: string;
  mode: string;
  oid: string;
  size: number | null;
}

/** Where a repository's tracked files come from: a checkout's index and disk, or a bare repository's `HEAD`. */
interface Backend {
  /** The tracked entries under `pathspecs`, one per path. */
  entries(pathspecs: readonly string[]): Promise<TrackedEntry[]>;
  /** The text of each regular-file entry, or the refusal that keeps it back. */
  read(entries: readonly TrackedEntry[]): Promise<Array<string | ToolRefusal>>;
  /** The commit `git grep` searches; none for the checkout, which it searches as checked out. */
  grepTree(): Promise<string[]>;
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...LITERAL_PATHSPECS, ...args], {
    cwd: root,
    env: gitEnvironment(),
    maxBuffer: MAX_LISTING_BYTES,
  });
  return stdout;
}

/** Parses `<meta>\t<path>` records; `fields` reads mode, oid and size from the meta part. */
function parseEntries(
  stdout: string,
  fields: (meta: string[]) => Omit<TrackedEntry, "path"> | null,
): TrackedEntry[] {
  const byPath = new Map<string, TrackedEntry>();
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const entry = fields(record.slice(0, tab).split(/\s+/));
    const entryPath = record.slice(tab + 1);
    if (entry && !byPath.has(entryPath)) byPath.set(entryPath, { ...entry, path: entryPath });
  }
  return [...byPath.values()];
}

function settle(read: Promise<string>): Promise<string | ToolRefusal> {
  return read.catch((error: unknown) => {
    if (error instanceof ToolRefusal) return error;
    throw error;
  });
}

function checkoutBackend(root: string): Backend {
  return {
    grepTree: async () => [],
    entries: async (pathspecs) =>
      parseEntries(await git(root, ["ls-files", "-s", "-z", "--", ...pathspecs]), ([mode, oid]) =>
        mode && oid ? { mode, oid, size: null } : null,
      ),
    read: (entries) =>
      Promise.all(
        entries.map((entry) =>
          settle(
            (async () => {
              const confined = await confine(root, entry.path);
              if (confined.realRelative !== entry.path) {
                throw new ToolRefusal(`${entry.path}: refused, the path goes through a symlink`);
              }
              return readConfined(root, confined);
            })(),
          ),
        ),
      ),
  };
}

/** The blobs of `oids`, in order, through one `git cat-file --batch`. */
async function catBlobs(root: string, oids: readonly string[]): Promise<Buffer[]> {
  if (oids.length === 0) return [];
  const child = spawn("git", ["cat-file", "--batch"], {
    cwd: root,
    env: gitEnvironment(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  // A git that exits before reading stdin fails the write; its exit code reports that.
  child.stdin.on("error", () => {});
  child.stdin.end(`${oids.join("\n")}\n`);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error(`git cat-file --batch exited with ${code}`);
  const output = Buffer.concat(chunks);
  const blobs: Buffer[] = [];
  let at = 0;
  for (const oid of oids) {
    const eol = output.indexOf(10, at);
    const [, type, size] = output.subarray(at, eol).toString("utf8").split(" ");
    const length = Number(size);
    if (eol < 0 || type !== "blob" || !Number.isInteger(length)) {
      throw new Error(`git cat-file --batch: no blob ${oid}`);
    }
    blobs.push(output.subarray(eol + 1, eol + 1 + length));
    at = eol + 1 + length + 1;
  }
  return blobs;
}

/** Reads one commit for the whole tool call, so a refresh moving `HEAD` meanwhile does not mix two. */
function bareBackend(root: string, pinned?: string): Backend {
  let served: Promise<string> | undefined = pinned ? Promise.resolve(pinned) : undefined;
  const commit = () =>
    (served ??= git(root, ["rev-parse", "--verify", `${SERVED_REV}^{commit}`]).then((out) =>
      out.trim(),
    ));
  return {
    grepTree: async () => [await commit()],
    entries: async (pathspecs) =>
      parseEntries(
        await git(root, [
          "ls-tree",
          "-r",
          "-z",
          "-l",
          "--full-tree",
          await commit(),
          "--",
          ...pathspecs,
        ]),
        ([mode, , oid, size]) =>
          mode && oid && size ? { mode, oid, size: size === "-" ? null : Number(size) } : null,
      ),
    read: async (entries) => {
      const fitting = entries.filter(
        (entry) => entry.size === null || entry.size <= MAX_FILE_BYTES,
      );
      const blobs = await catBlobs(
        root,
        fitting.map((entry) => entry.oid),
      );
      const byEntry = new Map(fitting.map((entry, index) => [entry, blobs[index]!]));
      return entries.map((entry) => {
        const blob = byEntry.get(entry);
        if (!blob || blob.length > MAX_FILE_BYTES) {
          return new ToolRefusal(`${entry.path}: refused, larger than the 1 MiB read limit`);
        }
        if (blob.includes(0)) return new ToolRefusal(`${entry.path}: refused, a binary file`);
        return blob.toString("utf8");
      });
    },
  };
}

function backendOf(scope: RepositoryScope): Backend {
  return scope.bare ? bareBackend(scope.root, scope.commit) : checkoutBackend(scope.root);
}

function refuseIrregular(entry: TrackedEntry): void {
  if (entry.mode === SYMLINK_MODE) throw new ToolRefusal(`${entry.path}: refused, a symlink`);
  if (!REGULAR_FILE_MODES.has(entry.mode)) throw new ToolRefusal(`${entry.path}: not a file`);
}

async function readTrackedText(backend: Backend, relative: string): Promise<string> {
  const entry = (await backend.entries([relative])).find((found) => found.path === relative);
  if (!entry) throw new ToolRefusal(`${relative}: refused, the file is not tracked by Git`);
  refuseIrregular(entry);
  const [content] = await backend.read([entry]);
  if (content instanceof ToolRefusal) throw content;
  return content!;
}

function refuseOutsideAreas(scope: RepositoryScope, relative: string): void {
  if (!withinAreas(relative, scope.areas)) {
    throw new ToolRefusal(
      `${relative}: refused, outside the repository's areas (${scope.areas!.join(", ")})`,
    );
  }
}

const isServable = (scope: RepositoryScope, file: string) =>
  withinAreas(file, scope.areas) && !isSecretFile(file, scope.policy, { windows: false });

/** The tracked files under `folder` (or the root), inside the areas, secret files and symlinks left out. */
export async function listTrackedFiles(
  scope: RepositoryScope,
  folder?: string,
): Promise<{ files: string[]; cut: boolean }> {
  const whole = folder === undefined || ["", ".", "./", "/"].includes(folder.trim());
  const prefix = whole ? undefined : normalizeRelative(folder);
  const entries = await backendOf(scope).entries(prefix ? [prefix] : (scope.areas ?? []));
  const files = entries
    .filter((entry) => REGULAR_FILE_MODES.has(entry.mode))
    .map((entry) => entry.path)
    .filter(
      (file) =>
        isServable(scope, file) &&
        (prefix === undefined || file === prefix || file.startsWith(`${prefix}/`)),
    );
  return files.length > MAX_LISTED_FILES
    ? { files: files.slice(0, MAX_LISTED_FILES), cut: true }
    : { files, cut: false };
}

export interface FileSlice {
  path: string;
  /** 0 with `endLine` 0 for an empty file. */
  line: number;
  endLine: number;
  totalLines: number;
  content: string;
  /** True when lines after `endLine` were left out because no `endLine` was asked. */
  cut: boolean;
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
  const content = await readTrackedText(backendOf(scope), relative);
  // The whole file, not the slice: a slice can cut a secret's marker off,
  // such as the BEGIN line of a private key, and pass the scan.
  await refuseSecretContent(relative, content);
  const lines = linesOf(content);
  if (start > Math.max(lines.length, 1)) {
    throw new ToolRefusal(`${relative}: line ${start} is past the end (${lines.length} lines)`);
  }
  const end = Math.min(range.endLine ?? start + MAX_READ_LINES - 1, lines.length);
  const slice = lines.slice(start - 1, end).join("\n");
  return {
    path: relative,
    line: lines.length === 0 ? 0 : start,
    endLine: end,
    totalLines: lines.length,
    content: slice,
    cut: range.endLine === undefined && end < lines.length,
  };
}

/** The tracked text files `git grep` finds `query` in, in its order; the child is killed when the caller stops early. */
async function* grepFiles(
  scope: RepositoryScope,
  backend: Backend,
  query: string,
): AsyncGenerator<string> {
  const tree = await backend.grepTree();
  const child = spawn(
    "git",
    [
      ...LITERAL_PATHSPECS,
      "grep",
      "--no-color",
      "-l",
      "-z",
      "-F",
      "-I",
      "--full-name",
      "-e",
      query,
      ...tree,
      "--",
      ...(scope.areas ?? []),
    ],
    { cwd: scope.root, env: gitEnvironment(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  closed.catch(() => {});
  const prefix = tree.length > 0 ? `${tree[0]}:` : "";
  let finished = false;
  try {
    let buffered = "";
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout as AsyncIterable<string>) {
      const records = (buffered + chunk).split("\0");
      buffered = records.pop() ?? "";
      for (const record of records) yield record.slice(prefix.length);
    }
    finished = true;
  } finally {
    if (!finished) child.kill();
  }
  // 1 means no match.
  const code = await closed;
  if (code !== 0 && code !== 1) {
    throw new Error(`git grep failed: ${stderr.trim().split("\n")[0] || code}`);
  }
}

async function* inBatches<T>(items: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  let batch: T[] = [];
  for await (const item of items) {
    batch.push(item);
    if (batch.length === size) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

/** The files with a match that pass the guards, read a batch at a time. */
async function* matchedContents(
  scope: RepositoryScope,
  backend: Backend,
  query: string,
): AsyncGenerator<FileContent> {
  for await (const batch of inBatches(grepFiles(scope, backend, query), SEARCH_BATCH)) {
    const wanted = batch.filter((file) => isServable(scope, file));
    if (wanted.length === 0) continue;
    const byPath = new Map((await backend.entries(wanted)).map((entry) => [entry.path, entry]));
    const regular = wanted.flatMap((file) => {
      const entry = byPath.get(file);
      return entry && REGULAR_FILE_MODES.has(entry.mode) ? [entry] : [];
    });
    const contents = await backend.read(regular);
    for (const [index, entry] of regular.entries()) {
      const content = contents[index];
      if (typeof content === "string") yield { path: entry.path, content };
    }
  }
}

/** A literal, case-sensitive search of the tracked text files, at most 200 matches. */
export function searchTrackedFiles(scope: RepositoryScope, query: string): Promise<SearchResult> {
  const backend = backendOf(scope);
  return searchContents(matchedContents(scope, backend, query), query);
}
