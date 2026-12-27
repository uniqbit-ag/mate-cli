import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { errnoCode } from "./errno";
import { FRAMEWORK_NAME } from "./framework";
import { isLockContention } from "./lock-contention";
import { readGitLayout } from "./git-layout";
import { realpathSync } from "./real-path";

export const COMPANION_SYNC_TTL_MS = 4 * 60 * 60 * 1000;

export const FORK_VERDICT_TTL_MS = 60 * 1000;

export interface CompanionForkRecord {
  ahead: number;
  behind: number;
  checkedAt: string;
}

export interface SubmittedFolder {
  /** SHA-256 over the folder's relative file paths and contents. */
  digest: string;
  /** The same without the Delivery Record; absent on a record of an earlier Mate. */
  content?: string;
  shared?: string;
  submittedAt: string;
}

export interface CompanionGitRecord {
  syncedAt?: string;
  /** Set while the last unattended run left work for a human; cleared on completion. */
  unfinishedReason?: string;
  fork?: CompanionForkRecord;
  /** Change folders this checkout submitted, by companion-relative path. */
  submitted?: Record<string, SubmittedFolder>;
  /**
   * Per folder, the latest `submittedAt` this record held or forgot. While `submitted` lacks the
   * folder, a Git folder entry no later than this is dropped. An earlier Mate keeps the field.
   */
  mirrored?: Record<string, string>;
}

/** `HOME` first, matching the guard: a projected hook runs with whatever the session set. */
export function companionGitStateRoot(homeDir?: string): string {
  const home = homeDir || process.env.HOME || os.homedir();
  return path.join(home, `.${FRAMEWORK_NAME}`, "companion-git-state");
}

function companionKey(companionPath: string): string {
  const resolved = (() => {
    try {
      return realpathSync(companionPath);
    } catch {
      return path.resolve(companionPath);
    }
  })();
  return createHash("sha256").update(resolved).digest("hex").slice(0, 16);
}

export function companionGitStatePath(companionPath: string, homeDir?: string): string {
  return path.join(companionGitStateRoot(homeDir), `${companionKey(companionPath)}.json`);
}

function readObjectFileUnlessUnreadable(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (error) {
    return errnoCode(error) === "ENOENT" ? {} : null;
  }
}

function readObjectFile(file: string): Record<string, unknown> {
  return readObjectFileUnlessUnreadable(file) ?? {};
}

function writeObjectFile(file: string, value: object): boolean {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, file);
    return true;
  } catch {
    fs.rmSync(temporary, { force: true });
    return false;
  }
}

export function readCompanionGitRecord(
  companionPath: string,
  homeDir?: string,
): CompanionGitRecord {
  return readObjectFile(companionGitStatePath(companionPath, homeDir)) as CompanionGitRecord;
}

/**
 * Best-effort: a failure to record never fails its caller. Written to a temporary file and
 * renamed, so a concurrent reader never sees a partial record.
 */
export function writeCompanionGitRecord(
  companionPath: string,
  record: CompanionGitRecord,
  homeDir?: string,
): boolean {
  return writeObjectFile(companionGitStatePath(companionPath, homeDir), record);
}

const LOCK_STALE_MS = 10_000;
const WAIT_BEFORE_UNLOCKED_WRITE_MS = 2_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLockWithinWait(lock: string): string | null {
  const giveUpAt = Date.now() + WAIT_BEFORE_UNLOCKED_WRITE_MS;
  const token = `${process.pid} ${randomUUID()}`;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.writeFileSync(lock, token, { flag: "wx" });
      return token;
    } catch (error) {
      if (!isLockContention(error)) return null;
    }
    if (breakStaleLock(lock)) continue;
    if (Date.now() >= giveUpAt) return null;
    sleepSync(20);
  }
}

function readLockToken(lock: string): string | null {
  try {
    return fs.readFileSync(lock, "utf8");
  } catch {
    return null;
  }
}

function isStale(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function breakStaleLock(lock: string): boolean {
  if (!isStale(lock)) return false;
  const breaker = `${lock}.break`;
  try {
    fs.writeFileSync(breaker, "", { flag: "wx" });
  } catch {
    if (isStale(breaker)) fs.rmSync(breaker, { force: true });
    return false;
  }
  try {
    if (!isStale(lock)) return false;
    fs.rmSync(lock, { force: true });
    return true;
  } finally {
    fs.rmSync(breaker, { force: true });
  }
}

function updateObjectFile<T extends object>(file: string, update: (value: T) => T): boolean {
  const lock = `${file}.lock`;
  const token = acquireLockWithinWait(lock);
  try {
    return writeObjectFile(file, update(readObjectFile(file) as T));
  } finally {
    if (token !== null && readLockToken(lock) === token) fs.rmSync(lock, { force: true });
  }
}

function updateCompanionGitRecord(
  companionPath: string,
  update: (record: CompanionGitRecord) => CompanionGitRecord,
  homeDir?: string,
): boolean {
  const gitFile = submittedFoldersPath(companionPath);
  return updateObjectFile<CompanionGitRecord>(
    companionGitStatePath(companionPath, homeDir),
    (record) => {
      const next = update(record);
      const inGit = gitFile === null ? null : readObjectFileUnlessUnreadable(gitFile);
      return inGit === null ? next : withCurrentMarkers(next, readSubmittedInGitValue(inGit));
    },
  );
}

export function recordCompanionSync(
  companionPath: string,
  at: Date = new Date(),
  homeDir?: string,
): boolean {
  return updateCompanionGitRecord(
    companionPath,
    ({ unfinishedReason: _cleared, ...record }) => ({ ...record, syncedAt: at.toISOString() }),
    homeDir,
  );
}

/** Also clears `syncedAt`, so a synchronization is due again. */
export function recordCompanionSyncUnfinished(
  companionPath: string,
  reason: string,
  homeDir?: string,
): boolean {
  return updateCompanionGitRecord(
    companionPath,
    ({ syncedAt: _stale, ...record }) => ({ ...record, unfinishedReason: reason }),
    homeDir,
  );
}

function withinInterval(stamp: string | undefined, intervalMs: number, now: Date): boolean {
  if (!stamp) return false;
  const recorded = Date.parse(stamp);
  if (!Number.isFinite(recorded)) return false;
  const age = now.getTime() - recorded;
  return age >= 0 && age < intervalMs;
}

export function isCompanionSyncDue(
  companionPath: string,
  ttlMs: number = COMPANION_SYNC_TTL_MS,
  now: Date = new Date(),
  homeDir?: string,
): boolean {
  return !withinInterval(readCompanionGitRecord(companionPath, homeDir).syncedAt, ttlMs, now);
}

export function readCachedForkRecord(
  companionPath: string,
  ttlMs: number = FORK_VERDICT_TTL_MS,
  now: Date = new Date(),
  homeDir?: string,
): CompanionForkRecord | null {
  const fork = readCompanionGitRecord(companionPath, homeDir).fork;
  if (!fork || typeof fork.ahead !== "number" || typeof fork.behind !== "number") return null;
  return withinInterval(fork.checkedAt, ttlMs, now) ? fork : null;
}

export function recordForkVerdict(
  companionPath: string,
  verdict: { ahead: number; behind: number },
  at: Date = new Date(),
  homeDir?: string,
): boolean {
  return updateCompanionGitRecord(
    companionPath,
    (record) => ({ ...record, fork: { ...verdict, checkedAt: at.toISOString() } }),
    homeDir,
  );
}

/** The record in the checkout's Git folder; null without one. */
export function submittedFoldersPath(companionPath: string): string | null {
  const gitDir = readGitLayout(companionPath)?.gitDir;
  return gitDir ? path.join(gitDir, FRAMEWORK_NAME, "submitted.json") : null;
}

const FORGOTTEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface SubmittedInGit {
  submitted: Record<string, SubmittedFolder>;
  forgotten: Record<string, string>;
}

function isSubmittedFolder(value: unknown): value is SubmittedFolder {
  if (!value || typeof value !== "object") return false;
  const { digest, submittedAt } = value as Record<string, unknown>;
  return typeof digest === "string" && typeof submittedAt === "string";
}

function validFolders(value: unknown): Record<string, SubmittedFolder> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, SubmittedFolder] =>
      isSubmittedFolder(entry[1]),
    ),
  );
}

function validStrings(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function readSubmittedInGit(gitFile: string): SubmittedInGit {
  return readSubmittedInGitValue(readObjectFile(gitFile));
}

function readSubmittedInGitValue(parsed: Record<string, unknown>): SubmittedInGit {
  return {
    submitted: validFolders(parsed.submitted),
    forgotten: validStrings(parsed.forgotten),
  };
}

function later(left: string, right: string): boolean {
  return Date.parse(left) > Date.parse(right);
}

function latest(first: string, ...others: readonly (string | undefined)[]): string {
  return others.reduce<string>(
    (found, stamp) => (stamp !== undefined && later(stamp, found) ? stamp : found),
    first,
  );
}

function isMarked(entry: SubmittedFolder | undefined, marker: string | undefined): boolean {
  return entry !== undefined && marker !== undefined && !later(entry.submittedAt, marker);
}

function withoutDropped(
  inGit: Record<string, SubmittedFolder>,
  homeRecord: CompanionGitRecord,
): Record<string, SubmittedFolder> {
  const home = validFolders(homeRecord.submitted);
  const mirrored = validStrings(homeRecord.mirrored);
  return withoutKeys(
    inGit,
    (folder, entry) => folder in home || !isMarked(entry, mirrored[folder]),
  );
}

function withCurrentMarkers(record: CompanionGitRecord, inGit: SubmittedInGit): CompanionGitRecord {
  const home = validFolders(record.submitted);
  const mirrored = withoutKeys(
    validStrings(record.mirrored),
    (folder, marker) => folder in home || isMarked(inGit.submitted[folder], marker),
  );
  for (const [folder, { submittedAt }] of Object.entries(home)) {
    if (inGit.submitted[folder]?.submittedAt === submittedAt) mirrored[folder] = submittedAt;
  }
  return record.mirrored || Object.keys(mirrored).length > 0 ? { ...record, mirrored } : record;
}

/**
 * The change folders this checkout submitted, by companion-relative path. Per folder the later
 * submission wins between the record in its Git folder and the one under `homeDir`, which an
 * earlier Mate still reads and writes. A `HOME` entry no later than the folder's forget is
 * dropped, and so is a Git entry this `HOME` record marks in `mirrored` and no longer holds.
 */
export function readSubmittedFolders(
  companionPath: string,
  homeDir?: string,
): Record<string, SubmittedFolder> {
  const homeRecord = readCompanionGitRecord(companionPath, homeDir);
  const home = validFolders(homeRecord.submitted);
  const gitFile = submittedFoldersPath(companionPath);
  if (!gitFile) return home;
  const inGit = readSubmittedInGit(gitFile);
  const folders = withoutDropped(inGit.submitted, homeRecord);
  for (const [folder, entry] of Object.entries(home)) {
    const current = folders[folder];
    const forgottenAt = inGit.forgotten[folder];
    if (
      current
        ? later(entry.submittedAt, current.submittedAt)
        : !forgottenAt || later(entry.submittedAt, forgottenAt)
    )
      folders[folder] = entry;
  }
  return folders;
}

function applySubmitted(
  submitted: Record<string, SubmittedFolder> | undefined,
  folders: Record<string, SubmittedFolder>,
  forget: readonly string[],
): Record<string, SubmittedFolder> {
  const next = { ...submitted, ...folders };
  for (const folder of forget) delete next[folder];
  return next;
}

function withoutKeys<T>(
  record: Record<string, T>,
  keep: (key: string, value: T) => boolean,
): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key, value]) => keep(key, value)));
}

function removeSettledMarkers(
  companionPath: string,
  settled: Record<string, string>,
  homeDir?: string,
): void {
  if (Object.keys(settled).length === 0) return;
  updateCompanionGitRecord(
    companionPath,
    (record) => ({
      ...record,
      mirrored: withoutKeys(
        validStrings(record.mirrored),
        (folder, marker) => marker !== settled[folder],
      ),
    }),
    homeDir,
  );
}

/**
 * Records `folders` as submitted from this checkout and forgets `forget`, in both records; best
 * effort. A forget is dated no earlier than `at` nor than the entry it forgets. Git entries that
 * `readSubmittedFolders` drops for this `HOME` are removed.
 */
export function updateSubmittedFolders(
  companionPath: string,
  folders: Record<string, SubmittedFolder>,
  forget: readonly string[] = [],
  homeDir?: string,
  at: Date = new Date(),
): boolean {
  const gitFile = submittedFoldersPath(companionPath);
  const forgottenInHome: Record<string, string> = {};
  let homeRecord: CompanionGitRecord = {};
  const settledMarkers: Record<string, string> = {};
  const inHome = updateCompanionGitRecord(
    companionPath,
    (record) => {
      for (const folder of forget) {
        const entry = record.submitted?.[folder];
        if (entry) forgottenInHome[folder] = entry.submittedAt;
      }
      const submitted = applySubmitted(record.submitted, folders, forget);
      if (gitFile === null) return { ...record, submitted };
      const mirrored = validStrings(record.mirrored);
      for (const [folder, entry] of Object.entries(folders)) mirrored[folder] = entry.submittedAt;
      const inGit = readSubmittedInGit(gitFile).submitted;
      for (const folder of forget) {
        const entry = inGit[folder];
        if (entry) mirrored[folder] = entry.submittedAt;
      }
      homeRecord = { ...record, submitted, mirrored };
      return homeRecord;
    },
    homeDir,
  );
  const inGit =
    gitFile === null ||
    updateObjectFile<Record<string, unknown>>(gitFile, (raw) => {
      const current = readSubmittedInGitValue(raw);
      const now = at.toISOString();
      const expired = at.getTime() - FORGOTTEN_TTL_MS;
      const forgotten = withoutKeys(
        current.forgotten,
        (folder, stamp) => !(folder in folders) && !(Date.parse(stamp) < expired),
      );
      const kept = withoutDropped(current.submitted, homeRecord);
      const markers = validStrings(homeRecord.mirrored);
      for (const [folder, { submittedAt }] of Object.entries(current.submitted)) {
        if (folder in kept) continue;
        forgotten[folder] = latest(submittedAt, forgotten[folder]);
        settledMarkers[folder] = markers[folder];
      }
      for (const folder of forget) {
        if (folder in markers) settledMarkers[folder] = markers[folder];
        forgotten[folder] = latest(
          now,
          current.submitted[folder]?.submittedAt,
          forgottenInHome[folder],
        );
      }
      return { submitted: applySubmitted(kept, folders, forget), forgotten };
    });
  if (inGit && inHome) removeSettledMarkers(companionPath, settledMarkers, homeDir);
  return inGit && inHome;
}
