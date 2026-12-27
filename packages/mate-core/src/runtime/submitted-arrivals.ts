import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { trailerRecordsAt } from "./artifact-trailers";
import { LITERAL_PATHSPECS, nulPaths, type CompanionGit } from "./companion-git";
import { readSubmittedFolders, updateSubmittedFolders } from "./companion-git-state";
import { errorMessage } from "./error-message";

export interface SubmittedLayout {
  /** Directory holding one folder per change, relative to the companion. */
  source: string;
  /**
   * Directory holding one folder per archived record, relative to the companion; absent for a
   * type that keeps no archive, whose records are read from {@link trailer}.
   */
  archiveRoot?: string;
  /** The type's name in `Mate-Artifact: <type>/<id>` trailers, read when it keeps no archive. */
  trailer?: string;
  /** The change name archived record `id` was made from, or null for no record. */
  recordName: (id: string) => string | null;
}

export const OPENSPEC_LAYOUT: SubmittedLayout = {
  source: "openspec/changes",
  archiveRoot: "openspec/changes/archive",
  recordName: (id) => /^\d{4}-\d{2}-\d{2}-(.+)$/.exec(id)?.[1] ?? null,
};

async function walk(current: string, relative: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return walk(path.join(current, entry.name), entryRelative);
      return entry.isFile() ? [entryRelative] : [];
    }),
  );
  return nested.flat();
}

async function filesBelow(dir: string): Promise<string[]> {
  return (await walk(dir, "")).toSorted();
}

/**
 * The regular files of companion folder `relative` its Git would add, tracked or untracked but
 * not ignored, as sorted POSIX paths relative to the folder: what submit copies. Null when Git
 * cannot list them.
 */
export async function ownFiles(
  git: CompanionGit,
  companionPath: string,
  relative: string,
): Promise<string[] | null> {
  const listed = await lines(git, [
    ...LITERAL_PATHSPECS,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    `${relative}/`,
  ]);
  if (listed === null) return null;
  const files: string[] = [];
  for (const file of new Set(listed)) {
    if (file.endsWith("/")) continue;
    const stat = await fs.lstat(path.join(companionPath, ...file.split("/"))).catch(() => null);
    if (stat?.isFile()) files.push(path.posix.relative(relative, file));
  }
  return files.toSorted();
}

/** Git checks a text file out with CRLF under `core.autocrlf`, the default of Git for Windows. */
function withoutCarriageReturns(content: Uint8Array | string): Uint8Array | string {
  if (typeof content === "string") return content.replaceAll("\r\n", "\n");
  if (content.includes(0) || !content.includes(13)) return content;
  return Buffer.from(Buffer.from(content).toString("latin1").replaceAll("\r\n", "\n"), "latin1");
}

/**
 * SHA-256 over relative file paths and contents, in path order; what submit records. A text file
 * counts the same with CRLF and LF line endings.
 */
export function contentDigest(files: Iterable<readonly [string, Uint8Array | string]>): string {
  return digestOf(files, withoutCarriageReturns);
}

/** {@link contentDigest} as Mate recorded it before CRLF and LF counted the same. */
function rawContentDigest(files: Iterable<readonly [string, Uint8Array | string]>): string {
  return digestOf(files, (content) => content);
}

function digestOf(
  files: Iterable<readonly [string, Uint8Array | string]>,
  contentOf: (content: Uint8Array | string) => Uint8Array | string,
): string {
  const hash = createHash("sha256");
  const sorted = [...files].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [file, content] of sorted) {
    hash.update(file).update("\0").update(contentOf(content)).update("\0");
  }
  return hash.digest("hex");
}

export const OWNER_FILE = "owner.yaml";

export function sharedDigest(files: Iterable<readonly [string, string]>): string {
  return contentDigest([...files].filter(([file]) => file !== OWNER_FILE));
}

export async function emptyFolderKeepingClaim(dir: string): Promise<void> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((name) => name !== OWNER_FILE)
      .map((name) => fs.rm(path.join(dir, name), { recursive: true, force: true })),
  );
}

export async function sharedDigestAt(
  git: CompanionGit,
  ref: string,
  folder: string,
): Promise<string> {
  return sharedDigest(await blobsAt(git, ref, folder));
}

/**
 * {@link contentDigest} over `files` of `dir`, paths relative to it; every regular file below
 * `dir` when `files` is omitted.
 */
export async function folderDigest(dir: string, files?: readonly string[]): Promise<string> {
  return contentDigest(await folderContents(dir, files));
}

function withCarriageReturns(content: Uint8Array | string): Uint8Array | string {
  const text = withoutCarriageReturns(content);
  if (typeof text === "string") return text.replaceAll("\n", "\r\n");
  if (text.includes(0)) return text;
  return Buffer.from(Buffer.from(text).toString("latin1").replaceAll("\n", "\r\n"), "latin1");
}

/**
 * A {@link contentDigest} in its current form, and in the forms Mate recorded before CRLF and LF
 * counted the same: of the bytes as they are, and of the text with CRLF line endings, as an
 * earlier Mate recorded a folder Git checked out with `core.autocrlf`.
 */
export interface DigestForms {
  current: string;
  raw: string;
  crlf: string;
}

export function digestForms(files: Iterable<readonly [string, Uint8Array | string]>): DigestForms {
  const listed = [...files];
  return {
    current: contentDigest(listed),
    raw: rawContentDigest(listed),
    crlf: digestOf(listed, withCarriageReturns),
  };
}

/** Whether `recorded`, a digest Mate recorded in any form, is one of `forms`. */
export function recordedAs(forms: DigestForms, recorded: string | undefined): boolean {
  return (
    recorded !== undefined &&
    (forms.current === recorded || forms.raw === recorded || forms.crlf === recorded)
  );
}

/** {@link digestForms} over `files` of `dir`, as {@link folderDigest} reads them. */
export async function folderDigestForms(
  dir: string,
  files?: readonly string[],
): Promise<DigestForms> {
  return digestForms(await folderContents(dir, files));
}

/** Whether `files` of `dir` still have the recorded `digest`, in any form. */
export async function folderHasDigest(
  dir: string,
  files: readonly string[] | undefined,
  digest: string,
): Promise<boolean> {
  return recordedAs(await folderDigestForms(dir, files), digest);
}

async function folderContents(
  dir: string,
  files?: readonly string[],
): Promise<(readonly [string, Buffer])[]> {
  const listed = files ?? (await filesBelow(dir));
  return Promise.all(
    listed.map(
      async (file) => [file, await fs.readFile(path.join(dir, ...file.split("/")))] as const,
    ),
  );
}

export interface SubmittedArrivals {
  /** Uncommitted folders unchanged since submit whose published archive arrives. */
  discard: string[];
  /** Per folder of {@link discard}, the files submit copied; ignored files stay. */
  discardFiles: Record<string, string[]>;
  /**
   * Per folder of {@link discard} that `HEAD` holds files of, those files: they go back to
   * their committed version instead of being removed.
   */
  committed: Record<string, string[]>;
  /** Folders edited since submit whose published archive arrives; kept. */
  edited: string[];
  /** Submitted records to forget: their archive arrived. */
  forget: string[];
}

async function lines(git: CompanionGit, args: readonly string[]): Promise<string[] | null> {
  const result = await git.run(args);
  return result.status === 0 ? nulPaths(result.stdout) : null;
}

/** Blob ids by path relative to `prefix`, from the NUL-split entries of `git ls-tree -r -z`. */
export function treeBlobs(entries: readonly string[], prefix: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    blobs.set(
      path.posix.relative(prefix, entry.slice(tab + 1)),
      entry.slice(0, tab).split(" ")[2]!,
    );
  }
  return blobs;
}

/** Blob ids by path relative to `prefix` at `ref`. */
export async function blobsAt(
  git: CompanionGit,
  ref: string,
  prefix: string,
): Promise<Map<string, string>> {
  const listed = await lines(git, [
    "ls-tree",
    "-r",
    "-z",
    "--end-of-options",
    ref,
    "--",
    `${prefix}/`,
  ]);
  return treeBlobs(listed ?? [], prefix);
}

async function holdsExactly(
  git: CompanionGit,
  relative: string,
  local: readonly string[],
  incoming: Map<string, string>,
): Promise<boolean> {
  if (local.length !== incoming.size || local.some((file) => !incoming.has(file))) return false;
  const hashed = await git.run([
    "hash-object",
    "--",
    ...local.map((file) => `${relative}/${file}`),
  ]);
  if (hashed.status !== 0) return false;
  const ids = hashed.stdout.trim().split("\n");
  return local.every((file, index) => ids[index] === incoming.get(file));
}

async function archivedRecords(
  git: CompanionGit,
  ref: string,
  layout: SubmittedLayout,
): Promise<Map<string, Set<string>>> {
  const listed =
    layout.archiveRoot === undefined
      ? layout.trailer === undefined
        ? []
        : (await trailerRecordsAt(git, ref, layout.trailer)).map((record) => record.id)
      : await lines(git, [
          "ls-tree",
          "-z",
          "--name-only",
          "--end-of-options",
          ref,
          "--",
          `${layout.archiveRoot}/`,
        ]);
  const records = new Map<string, Set<string>>();
  for (const entry of listed ?? []) {
    const id = entry.split("/").at(-1)!;
    const name = layout.recordName(id);
    if (name) records.set(name, (records.get(name) ?? new Set()).add(id));
  }
  return records;
}

const DELIVERY_FILE = "delivery.yaml";

function specBaseOf(yaml: string | null): string | null {
  if (!yaml) return null;
  try {
    const specBase = (parse(yaml) as { specBase?: unknown } | null)?.specBase;
    return typeof specBase === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(specBase)
      ? specBase
      : null;
  } catch {
    return null;
  }
}

function deliveryBranchesOf(yaml: string | null): string | null {
  if (!yaml) return null;
  try {
    const deliveries = (parse(yaml) as { deliveries?: unknown } | null)?.deliveries;
    const branches = (Array.isArray(deliveries) ? deliveries : []).flatMap((entry) => {
      const { repository, branch } = (entry ?? {}) as { repository?: unknown; branch?: unknown };
      return typeof repository === "string" && typeof branch === "string" && branch
        ? [`${repository.toLowerCase()}\0${branch}`]
        : [];
    });
    return branches.length > 0 ? branches.toSorted().join("\n") : null;
  } catch {
    return null;
  }
}

/** Archives are dated in the publisher's local time: UTC−12 is the earliest date anywhere. */
const EARLIEST_UTC_OFFSET_MS = 12 * 60 * 60 * 1000;

function earliestLocalDay(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time)
    ? iso.slice(0, 10)
    : new Date(time - EARLIEST_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

function arrivingArchiveIds(
  name: string,
  submittedAt: string,
  incoming: Map<string, Set<string>>,
  current: Map<string, Set<string>>,
): string[] {
  const known = current.get(name) ?? new Set<string>();
  const day = earliestLocalDay(submittedAt);
  return [...(incoming.get(name) ?? [])].filter((id) => {
    const dated = /^\d{4}-\d{2}-\d{2}/.exec(id)?.[0];
    return !known.has(id) && (!dated || dated >= day);
  });
}

interface DeliveryRecordKeys {
  specBase: string | null;
  branches: string | null;
}

function deliveryRecordKeys(yaml: string | null): DeliveryRecordKeys {
  return { specBase: specBaseOf(yaml), branches: deliveryBranchesOf(yaml) };
}

type RecordMatch = "same" | "different" | "undecided";

async function matchByDeliveryRecord(
  git: CompanionGit,
  incomingRef: string,
  archive: string,
  local: DeliveryRecordKeys,
): Promise<RecordMatch> {
  if (!local.specBase) return "undecided";
  const shown = await git.run(["show", `${incomingRef}:${archive}/${DELIVERY_FILE}`]);
  const archived = deliveryRecordKeys(shown.status === 0 ? shown.stdout : null);
  if (!archived.specBase) return "undecided";
  const sameBranches = local.branches !== null && archived.branches === local.branches;
  return archived.specBase === local.specBase || sameBranches ? "same" : "different";
}

async function holdsSameFilesBesidesRecord(
  git: CompanionGit,
  relative: string,
  content: readonly string[],
  incomingRef: string,
  archive: string,
): Promise<boolean> {
  const blobs = await blobsAt(git, incomingRef, archive);
  blobs.delete(DELIVERY_FILE);
  return holdsExactly(git, relative, content, blobs);
}

async function newArchive(
  git: CompanionGit,
  dir: string,
  relative: string,
  local: readonly string[],
  submittedAt: string,
  incomingRef: string,
  layout: SubmittedLayout,
  incoming: Map<string, Set<string>>,
  current: Map<string, Set<string>>,
  filesMayDiffer: boolean,
): Promise<boolean> {
  const candidates = arrivingArchiveIds(
    path.posix.basename(relative),
    submittedAt,
    incoming,
    current,
  );
  if (candidates.length === 0) return false;
  if (local.length === 0 || layout.archiveRoot === undefined) return true;
  const record = deliveryRecordKeys(
    await fs.readFile(path.join(dir, DELIVERY_FILE), "utf8").catch(() => null),
  );
  const content = local.filter((file) => file !== DELIVERY_FILE);
  for (const id of candidates) {
    const archive = `${layout.archiveRoot}/${id}`;
    const byRecord = await matchByDeliveryRecord(git, incomingRef, archive, record);
    if (byRecord === "same") return true;
    if (byRecord === "different") continue;
    if (filesMayDiffer) return true;
    if (await holdsSameFilesBesidesRecord(git, relative, content, incomingRef, archive)) {
      return true;
    }
  }
  return false;
}

/** {@link planSubmittedArrivals} for every layout in `layouts`, as one plan. */
export async function planArrivals(
  git: CompanionGit,
  companionPath: string,
  incomingRef: string,
  layouts: readonly SubmittedLayout[],
  homeDir?: string,
): Promise<SubmittedArrivals> {
  const plans = await Promise.all(
    layouts.map((layout) =>
      planSubmittedArrivals(git, companionPath, incomingRef, layout, homeDir),
    ),
  );
  return {
    discard: plans.flatMap((plan) => plan.discard),
    discardFiles: Object.assign({}, ...plans.map((plan) => plan.discardFiles)),
    committed: Object.assign({}, ...plans.map((plan) => plan.committed)),
    edited: plans.flatMap((plan) => plan.edited),
    forget: plans.flatMap((plan) => plan.forget),
  };
}

/**
 * Decides, before a merge of `incomingRef`, which change folders this checkout submitted give
 * way: one with uncommitted files whose published archive arrives while the folder still matches
 * its submitted digest. An edited folder is kept, and so is every folder not published yet.
 * Local Git reads only; changes nothing.
 */
export async function planSubmittedArrivals(
  git: CompanionGit,
  companionPath: string,
  incomingRef: string,
  layout: SubmittedLayout = OPENSPEC_LAYOUT,
  homeDir?: string,
): Promise<SubmittedArrivals> {
  const plan: SubmittedArrivals = {
    discard: [],
    discardFiles: {},
    committed: {},
    edited: [],
    forget: [],
  };
  const recorded = Object.entries(readSubmittedFolders(companionPath, homeDir)).filter(
    ([relative]) => path.posix.dirname(relative) === layout.source,
  );
  if (recorded.length === 0) return plan;
  const [incoming, current] = await Promise.all([
    archivedRecords(git, incomingRef, layout),
    archivedRecords(git, "HEAD", layout),
  ]);
  for (const [relative, { digest, submittedAt, shared }] of recorded) {
    const dir = path.join(companionPath, ...relative.split("/"));
    const local = await ownFiles(git, companionPath, relative);
    if (local === null) continue;
    const archived = await newArchive(
      git,
      dir,
      relative,
      local,
      submittedAt,
      incomingRef,
      layout,
      incoming,
      current,
      shared !== undefined,
    );
    if (!archived) continue;
    plan.forget.push(relative);
    if (local.length === 0) continue;
    const changed = await lines(git, [
      ...LITERAL_PATHSPECS,
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      `${relative}/`,
    ]);
    if (changed === null || changed.length === 0) continue;
    if (!(await folderHasDigest(dir, local, digest))) {
      plan.edited.push(relative);
      continue;
    }
    const committed = await blobsAt(git, "HEAD", relative);
    plan.discard.push(relative);
    plan.discardFiles[relative] = local;
    if (committed.size > 0) plan.committed[relative] = [...committed.keys()];
  }
  return plan;
}

export interface DiscardedArrivals {
  discarded: string[];
  /** After the merge: drops the copies and forgets the records `plan` forgets. */
  commit: () => Promise<void>;
  /** After a merge that did not move `HEAD`: lays the folders back as they were. */
  restore: () => Promise<void>;
}

function at(root: string, file: string): string {
  return path.join(root, ...file.split("/"));
}

async function pruneEmpty(dir: string, stop: string): Promise<void> {
  for (let current = dir; current.startsWith(`${stop}${path.sep}`);) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

async function giveWay(
  git: CompanionGit,
  companionPath: string,
  scratch: string,
  relative: string,
  files: readonly string[],
  committed: readonly string[],
): Promise<void> {
  await fs.cp(at(companionPath, relative), at(scratch, relative), { recursive: true });
  for (const name of files) {
    if (committed.includes(name)) continue;
    const file = at(companionPath, `${relative}/${name}`);
    await fs.rm(file);
    await pruneEmpty(path.dirname(file), companionPath);
  }
  if (committed.length === 0) return;
  for (const command of ["reset", "checkout"]) {
    const result = await git.run([
      ...LITERAL_PATHSPECS,
      command,
      "-q",
      "HEAD",
      "--",
      `${relative}/`,
    ]);
    if (result.status !== 0) throw new Error(`git ${command} failed: ${result.stderr.trim()}`);
  }
}

async function comeBack(companionPath: string, scratch: string, relative: string): Promise<void> {
  await fs.cp(at(scratch, relative), at(companionPath, relative), { recursive: true });
}

const headOf = async (git: CompanionGit): Promise<string> =>
  (await git.run(["rev-parse", "-q", "--verify", "HEAD"])).stdout.trim();

/**
 * Makes the folders `plan` discards give way, so the merge can bring their archives: each is copied to a scratch directory and left as `HEAD` has it; files the
 * companion ignores stay. Best effort: a folder that cannot give way is laid back and left for
 * the merge to report; when laying it back fails too, the folders that gave way before it are
 * laid back and the failure thrown. Records are forgotten only on {@link DiscardedArrivals.commit}.
 */
export async function discardSubmittedArrivals(
  git: CompanionGit,
  companionPath: string,
  plan: SubmittedArrivals,
  homeDir?: string,
): Promise<DiscardedArrivals> {
  const forget = async () => {
    if (plan.forget.length > 0) updateSubmittedFolders(companionPath, {}, plan.forget, homeDir);
  };
  if (plan.discard.length === 0) return { discarded: [], commit: forget, restore: async () => {} };
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mate-discarded-"));
  const before = await headOf(git);
  const discarded: string[] = [];
  const keptIn = (error: unknown) =>
    new Error(`${errorMessage(error)}; the submitted files are kept in ${scratch}`, {
      cause: error,
    });
  for (const relative of plan.discard) {
    try {
      await giveWay(
        git,
        companionPath,
        scratch,
        relative,
        plan.discardFiles[relative] ?? [],
        plan.committed[relative] ?? [],
      );
      discarded.push(relative);
    } catch {
      try {
        await comeBack(companionPath, scratch, relative);
      } catch (error) {
        for (const earlier of discarded) {
          await comeBack(companionPath, scratch, earlier).catch(() => {});
        }
        throw keptIn(error);
      }
    }
  }
  return {
    discarded,
    commit: async () => {
      await fs.rm(scratch, { recursive: true, force: true });
      await forget();
    },
    restore: async () => {
      if ((await headOf(git)) === before) {
        try {
          for (const relative of discarded) {
            await comeBack(companionPath, scratch, relative);
          }
        } catch (error) {
          throw keptIn(error);
        }
      } else {
        await forget();
      }
      await fs.rm(scratch, { recursive: true, force: true });
    },
  };
}

export function editedAfterSubmitWarning(relative: string): string {
  return `${relative} was edited after it was submitted; kept. Submit ${path.posix.basename(relative)} again to share the edit.`;
}
