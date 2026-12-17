import fs from "node:fs/promises";
import path from "node:path";

import { type Document, isMap, isScalar, type Pair, parse, parseDocument, stringify } from "yaml";
import { withPathLock } from "../../runtime/companion-lock";
import { errorMessage } from "../../runtime/error-message";
import { FRAMEWORK_NAME } from "../../runtime/framework";
import { DEFAULT_PATH } from "../../runtime/workflow/workflow";
import { changeNameOf } from "../change-layout";
import { scopedRepositories } from "../openspec-scopes";
import {
  applyBranchTemplate,
  DEFAULT_BRANCH_TEMPLATE,
  JIRA_PROJECT_UPPER,
  TICKET_KEY,
  type BranchTemplate,
} from "./branch-template";

/** The Delivery Record's file name at a change root; it moves with the change into its archive. */
import { DELIVERY_FILE } from "../../runtime/pending-records";

export { DELIVERY_FILE };

/** The file at a change root that records its named Delivery Path as `path: <name>`. */
export const PATH_FILE = "delivery-path.yaml";

/** Lock namespace for a Delivery Record's read-modify-write. */
const RECORD_LOCK_NAMESPACE = "delivery-record";

/** A merge result: `open` is "not yet merged", `closed-unmerged` is "dropped". */
export type MergeState = "merged" | "open" | "closed-unmerged";

/**
 * Where a merge result came from. `git`: a local checkout found the delivery's head or its
 * content on the default branch. `forge`: written by an earlier Mate; read and kept, never
 * written, and it counts like `git`.
 */
export type MergeSource = "forge" | "git" | "user";

/** The default-branch commit that brought the delivery in, when Git found one. */
export interface MergeProvenance {
  mergedAt?: string;
  mergeCommit?: string;
}

export interface MergeResult extends MergeProvenance {
  state: MergeState;
  source: MergeSource;
  /** When the result was recorded (ISO 8601). */
  checkedAt: string;
}

/** One Working Repository's delivery: a branch, or a reason no branch applies. */
export interface Delivery {
  /** Canonical `org/repository` of the Working Repository. */
  repository: string;
  branch?: string;
  /** True when the branch is protected and the developer opted into direct delivery. */
  direct?: boolean;
  /** Informational PR URL; the branch, not the PR, is what a change is delivered through. */
  pr?: string;
  /** The branch's last known tip commit, kept so detection works after the branch is deleted. */
  head?: string;
  /** True while `head` was not on `origin/<branch>` where it was recorded. */
  unpushed?: boolean;
  /** True while the last fetch found the branch gone from `origin` after it had been pushed. */
  branchDeleted?: boolean;
  merge?: MergeResult;
  notApplicable?: string;
}

/** `active` while worked on (also when absent), `submitted` once pushed for publication, `dropped` when withdrawn. */
export type SubmissionState = "active" | "submitted" | "dropped";

const SUBMISSION_STATES: readonly SubmissionState[] = ["active", "submitted", "dropped"];

export function submissionStateOf(text: string | null): SubmissionState {
  const state = text ? /^state:\s*["']?(\w+)["']?\s*(?:#.*)?$/m.exec(text)?.[1] : undefined;
  return state === "submitted" || state === "dropped" ? state : "active";
}

/** Why the change's Delivery Group could not publish; cleared by resubmit, resolution or publication. */
export interface DeliveryBlock {
  reason: string;
  paths: string[];
  /** When the block was first recorded, ISO 8601. */
  since: string;
  /**
   * The default-branch commit the block was last found on; a resolution is refused when the
   * text it resolved against changed after it.
   */
  tip?: string;
}

export interface DeliveryRecord {
  version: 1;
  change: string;
  deliveries: Delivery[];
  state?: SubmissionState;
  blocked?: DeliveryBlock;
  /**
   * The companion commit the change's delta specs were written against, recorded the first time
   * the record is written; publication takes it as the delta base, so a requirement someone
   * changed after the delta was written conflicts instead of being overwritten.
   */
  specBase?: string;
  /**
   * The finished steps of the change's Delivery Path stages: per stage id, the steps' skills in
   * the order they were recorded. Appended to only by {@link recordStep}; every other write
   * carries it over.
   */
  stages?: Record<string, string[]>;
  /**
   * The Step Models: per stage id and skill, the model identifiers that ran the recorded
   * step, in first-seen order. Written with its step by {@link recordStep}; every other write
   * carries it over.
   */
  models?: Record<string, Record<string, string[]>>;
  /**
   * The named Delivery Path an earlier Mate recorded here. Never written; every write carries it
   * over. Read the change's path with {@link readRecordedPath}.
   */
  workflow?: string;
}

const JIRA_KEY = new RegExp(`^${TICKET_KEY}$`);
const AFTER_WORD_SEPARATOR = "(?:(?<![A-Za-z0-9_])|(?<=[a-z0-9]_))";
const UPPER_CASE_KEY_IN_BRANCH = `${AFTER_WORD_SEPARATOR}${JIRA_PROJECT_UPPER}-\\d+(?!\\d)`;
const KEY_WITHOUT_UNDERSCORE_IN_BRANCH = "(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]+-\\d+(?!\\d)";
const JIRA_KEYS = new RegExp(
  `${UPPER_CASE_KEY_IN_BRANCH}|${KEY_WITHOUT_UNDERSCORE_IN_BRANCH}`,
  "g",
);

export const JIRA_KEY_EXAMPLES = "ABC-123 or ABC_X-123";

/** A Jira issue key such as `ABC-123` or `ABC_X-123`, in any case. */
export function isJiraKey(value: string): boolean {
  return JIRA_KEY.test(value);
}

/** A Jira key in its canonical upper-case form. */
export function normalizeJiraKey(value: string): string {
  return value.toUpperCase();
}

/** The single distinct Jira key in a branch name, upper-cased; null for none or several. */
export function ticketCandidateOf(branch: string): string | null {
  const keys = new Set((branch.match(JIRA_KEYS) ?? []).map(normalizeJiraKey));
  return keys.size === 1 ? [...keys][0]! : null;
}

export type DeliveryPatch = Partial<Omit<Delivery, "repository">>;

/**
 * - `legacy`: no record (archived before Delivery Records, or past `mate artifact archive`)
 * - `unlinked`: a record without any delivery
 * - `not-applicable`: every delivery carries a not-applicable reason
 * - `merged`: every branch delivery is merged (the rest not applicable)
 * - `dropped`: some branch was closed without merging
 * - `waiting`: some branch has no merge result yet, or is still open, or a scoped
 *   repository has no delivery recorded
 */
export type DeliveryStatus =
  | "legacy"
  | "unlinked"
  | "not-applicable"
  | "merged"
  | "dropped"
  | "waiting";

export interface DeliverySettlement {
  status: DeliveryStatus;
  /** Repositories whose delivery keeps the change from being publishable. */
  unsettled: string[];
  /** Scoped repositories without any delivery, branch or not-applicable; a subset of `unsettled`. */
  missing: string[];
  /** Recorded repositories matching none of the change's scopes; empty when it has none. */
  unscoped: UnscopedDelivery[];
}

export interface UnscopedDelivery {
  repository: string;
  /** The scoped spelling it most likely means, when one is obvious. */
  closest?: string;
}

/**
 * Whether an archive with this status may be published; anything else is held back. A
 * `legacy` archive (made before Delivery Records) publishes, with a warning that its merge
 * was not checked.
 */
export function isPublishable(status: DeliveryStatus): boolean {
  return status === "merged" || status === "not-applicable" || status === "legacy";
}

/** The warning a `legacy` archive publishes with. */
export function legacyDeliveryWarning(anchorName: string): string {
  return `${anchorName} has no delivery.yaml, so its merge was not checked; publishing it as a legacy archive.`;
}

/**
 * The template's branch for a Workset; with the default template `workset/<workset-id>`, or
 * `workset/<TICKET>-<workset-id>` when a ticket is given.
 */
export function defaultDeliveryBranch(
  worksetId: string,
  ticket?: string | null,
  template: BranchTemplate = DEFAULT_BRANCH_TEMPLATE,
): string {
  return applyBranchTemplate(template, worksetId, ticket);
}

export function legacyDeliveryBranch(change: string): string {
  return `change/${change}`;
}

export function unlinkedRecord(change: string): DeliveryRecord {
  return { version: 1, change, deliveries: [] };
}

/** GitHub slugs are case-insensitive, so `Acme/Api` and `acme/api` name one repository. */
export function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function findDelivery(record: DeliveryRecord, repository: string): Delivery | undefined {
  return record.deliveries.find((entry) => sameRepository(entry.repository, repository));
}

/**
 * Applies `patch` to the repository's delivery, creating it when absent; an existing
 * delivery keeps its spelling of the repository. A branch and a not-applicable reason
 * exclude each other, and a new branch or a switch between direct and PR delivery drops
 * the previous merge result and PR, which described a different delivery; a different PR
 * drops the merge result.
 */
export function upsertDelivery(
  record: DeliveryRecord,
  requested: string,
  patch: DeliveryPatch,
): DeliveryRecord {
  const existing = findDelivery(record, requested);
  const repository = existing?.repository ?? requested;
  let next: Delivery = { ...existing, repository };
  if (patch.notApplicable !== undefined) {
    next = { repository, notApplicable: patch.notApplicable };
  } else {
    const newBranch = patch.branch !== undefined && patch.branch !== next.branch;
    const newMode = patch.direct !== undefined && patch.direct !== Boolean(next.direct);
    if (newBranch || newMode) {
      next = { repository, branch: patch.branch ?? next.branch };
    }
    if (patch.direct !== undefined) next.direct = patch.direct;
    if (patch.pr !== undefined && patch.pr !== next.pr) {
      delete next.merge;
      next.pr = patch.pr;
    }
    if (patch.head !== undefined) next.head = patch.head;
    if (patch.unpushed === true) next.unpushed = true;
    else if (patch.unpushed === false) delete next.unpushed;
    if (patch.branchDeleted === true) next.branchDeleted = true;
    else if (patch.branchDeleted === false) delete next.branchDeleted;
    if (patch.merge !== undefined) next.merge = patch.merge;
    if (next.direct === false) delete next.direct;
  }
  const deliveries = existing
    ? record.deliveries.map((entry) => (entry === existing ? next : entry))
    : [...record.deliveries, next];
  return { ...record, deliveries };
}

export interface SettleOptions {
  deliveryNone?: boolean;
}

/**
 * Settles a record against the repositories the change is scoped to: each needs its own
 * delivery, so linking only one repository of a cross-repository change settles nothing. A
 * change whose type delivers nothing settles as `not-applicable` while it has no delivery.
 */
export function settleDelivery(
  record: DeliveryRecord | null,
  scoped: readonly string[] = [],
  { deliveryNone = false }: SettleOptions = {},
): DeliverySettlement {
  if (deliveryNone && !record?.deliveries.length) {
    return { status: "not-applicable", unsettled: [], missing: [], unscoped: [] };
  }
  if (!record) return { status: "legacy", unsettled: [], missing: [], unscoped: [] };
  const missing = scoped.filter((repository) => !findDelivery(record, repository));
  const unscoped = unscopedDeliveries(record, scoped);
  if (record.deliveries.length === 0) {
    return { status: "unlinked", unsettled: missing, missing, unscoped };
  }
  const branches = record.deliveries.filter((entry) => entry.notApplicable === undefined);
  const unsettled = [
    ...branches.filter((entry) => entry.merge?.state !== "merged").map((entry) => entry.repository),
    ...missing,
  ];
  if (unsettled.length === 0) {
    const status = branches.length === 0 ? "not-applicable" : "merged";
    return { status, unsettled, missing, unscoped };
  }
  const dropped = branches.some((entry) => entry.merge?.state === "closed-unmerged");
  return { status: dropped ? "dropped" : "waiting", unsettled, missing, unscoped };
}

function unscopedDeliveries(record: DeliveryRecord, scoped: readonly string[]): UnscopedDelivery[] {
  if (scoped.length === 0) return [];
  return record.deliveries
    .filter((entry) => !scoped.some((repository) => sameRepository(repository, entry.repository)))
    .map((entry) => {
      const closest = scoped.find((repository) => likelySame(repository, entry.repository));
      return closest ? { repository: entry.repository, closest } : { repository: entry.repository };
    });
}

/** Same last segment; this also covers one path being a suffix of the other (a dropped namespace). */
function likelySame(a: string, b: string): boolean {
  return a.toLowerCase().split("/").at(-1) === b.toLowerCase().split("/").at(-1);
}

function malformed(file: string, reason: string, kind = DELIVERY_FILE, cause?: unknown): Error {
  return new Error(`${file}: malformed ${kind}: ${reason}`, cause === undefined ? {} : { cause });
}

function optionalString(value: unknown, file: string, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw malformed(file, `${field} must be a string`);
  return value;
}

const MERGE_STATES: readonly MergeState[] = ["merged", "open", "closed-unmerged"];
const MERGE_SOURCES: readonly MergeSource[] = ["forge", "git", "user"];
/** A full SHA-1 or SHA-256 object name. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Whether `value` is a full commit ID, never an option or rev expression. */
export function isCommitId(value: string): boolean {
  return COMMIT_ID.test(value);
}

function parseMerge(value: unknown, file: string): MergeResult | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") throw malformed(file, "merge must be a mapping");
  const merge = value as Record<string, unknown>;
  if (!MERGE_STATES.includes(merge.state as MergeState)) {
    throw malformed(file, `merge.state must be one of ${MERGE_STATES.join(", ")}`);
  }
  if (!MERGE_SOURCES.includes(merge.source as MergeSource)) {
    throw malformed(file, `merge.source must be one of ${MERGE_SOURCES.join(", ")}`);
  }
  const result: MergeResult = {
    state: merge.state as MergeState,
    source: merge.source as MergeSource,
    checkedAt: optionalString(merge.checkedAt, file, "merge.checkedAt") ?? "",
  };
  // An earlier Mate's `mergedBy` is ignored, so the next write drops it.
  for (const key of ["mergedAt", "mergeCommit"] as const) {
    const field = optionalString(merge[key], file, `merge.${key}`);
    if (field !== undefined) result[key] = field;
  }
  return result;
}

function parseDelivery(value: unknown, file: string): Delivery {
  if (!value || typeof value !== "object") throw malformed(file, "a delivery must be a mapping");
  const entry = value as Record<string, unknown>;
  const repository = optionalString(entry.repository, file, "repository");
  if (!repository) throw malformed(file, "every delivery names its repository");
  const delivery: Delivery = { repository };
  const branch = optionalString(entry.branch, file, "branch");
  const pr = optionalString(entry.pr, file, "pr");
  const notApplicable = optionalString(entry.notApplicable, file, "notApplicable");
  if (branch !== undefined) delivery.branch = branch;
  if (entry.direct === true) delivery.direct = true;
  if (pr !== undefined) delivery.pr = pr;
  // A head that is no full commit ID never reaches Git: it reads as absent.
  const head = optionalString(entry.head, file, "head");
  if (head !== undefined && COMMIT_ID.test(head)) delivery.head = head;
  if (entry.unpushed === true) delivery.unpushed = true;
  if (entry.branchDeleted === true) delivery.branchDeleted = true;
  const merge = parseMerge(entry.merge, file);
  if (merge) delivery.merge = merge;
  if (notApplicable !== undefined) delivery.notApplicable = notApplicable;
  return delivery;
}

/**
 * Reads `delivery.yaml` from a change directory, active or archived. Null means no file:
 * a legacy change. A file that exists but cannot be understood throws, so a damaged
 * record is never mistaken for a legacy archive and published past the merge gate.
 */
export async function readDeliveryRecord(changeDir: string): Promise<DeliveryRecord | null> {
  const file = path.join(changeDir, DELIVERY_FILE);
  let source: string;
  try {
    source = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return parseDeliveryRecord(source, file, path.basename(changeDir));
}

/**
 * Parses the text of a `delivery.yaml` read from `file`, of the change folder `folder`
 * (a name or archive anchor). Throws on a record it cannot understand.
 */
export function parseDeliveryRecord(source: string, file: string, folder: string): DeliveryRecord {
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch (error) {
    throw malformed(file, errorMessage(error));
  }
  if (!parsed || typeof parsed !== "object") throw malformed(file, "not a mapping");
  const document = parsed as Record<string, unknown>;
  const deliveries = document.deliveries ?? [];
  if (!Array.isArray(deliveries)) throw malformed(file, "deliveries must be a list");
  // Canary records may carry `ticket` or `skipped`; both are ignored and dropped on write.
  return {
    version: 1,
    change: optionalString(document.change, file, "change") ?? changeNameOf(folder),
    deliveries: deliveries.map((entry) => parseDelivery(entry, file)),
    ...stateOf(document.state, file),
    ...blockedOf(document.blocked, file),
    ...specBaseOf(document.specBase, file),
    ...workflowOf(document.workflow, file),
    ...stagesOf(document.stages, file),
    ...validModelsOf(document.models),
  };
}

function workflowOf(value: unknown, file: string): { workflow?: string } {
  const workflow = optionalString(value, file, "workflow");
  return workflow ? { workflow } : {};
}

function stagesOf(value: unknown, file: string): { stages?: Record<string, string[]> } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw malformed(file, "stages must be a mapping");
  }
  // A value that is no list of skills reads as no steps.
  const stages: Record<string, string[]> = {};
  for (const [id, steps] of Object.entries(value)) {
    if (!Array.isArray(steps)) continue;
    const skills = steps.filter((step): step is string => typeof step === "string");
    if (skills.length > 0) stages[id] = skills;
  }
  return Object.keys(stages).length > 0 ? { stages } : {};
}

const mapping = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The runtime's `<synthetic>` placeholder, on an entry it made itself, is no identifier. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,199}$/;

export const isModelId = (value: unknown): value is string =>
  typeof value === "string" && MODEL_ID.test(value);

const isModelList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isModelId);

function validModelsOf(value: unknown): { models?: Record<string, Record<string, string[]>> } {
  const models: Record<string, Record<string, string[]>> = {};
  for (const [stage, steps] of Object.entries(mapping(value))) {
    const bySkill = Object.fromEntries(
      Object.entries(mapping(steps)).filter((entry): entry is [string, string[]] =>
        isModelList(entry[1]),
      ),
    );
    if (Object.keys(bySkill).length > 0) models[stage] = bySkill;
  }
  return Object.keys(models).length > 0 ? { models } : {};
}

function stateOf(value: unknown, file: string): { state?: SubmissionState } {
  const state = optionalString(value, file, "state");
  if (state === undefined) return {};
  if (!SUBMISSION_STATES.includes(state as SubmissionState)) {
    throw malformed(file, `state must be one of ${SUBMISSION_STATES.join(", ")}`);
  }
  return { state: state as SubmissionState };
}

function blockedOf(value: unknown, file: string): { blocked?: DeliveryBlock } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw malformed(file, "blocked must be a mapping");
  }
  const { reason, paths = [], since, tip } = value as Record<string, unknown>;
  if (typeof reason !== "string" || !reason) throw malformed(file, "blocked.reason must be text");
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string")) {
    throw malformed(file, "blocked.paths must be a list of paths");
  }
  if (typeof since !== "string" || Number.isNaN(Date.parse(since))) {
    throw malformed(file, "blocked.since must be a timestamp");
  }
  if (tip !== undefined && (typeof tip !== "string" || !COMMIT_ID.test(tip))) {
    throw malformed(file, "blocked.tip must be a commit ID");
  }
  return { blocked: { reason, paths: paths as string[], since, ...(tip ? { tip } : {}) } };
}

function specBaseOf(value: unknown, file: string): { specBase?: string } {
  const specBase = optionalString(value, file, "specBase");
  if (specBase === undefined) return {};
  if (!COMMIT_ID.test(specBase)) throw malformed(file, "specBase must be a commit ID");
  return { specBase };
}

/**
 * The `ticket` a canary record carried, which is no longer read; null when there is none or
 * the file cannot be read. Only explains why such a record settles as `unlinked`.
 */
export async function canaryTicketOf(changeDir: string): Promise<string | null> {
  try {
    const document = parse(await fs.readFile(path.join(changeDir, DELIVERY_FILE), "utf8")) as {
      ticket?: unknown;
    } | null;
    return typeof document?.ticket === "string" ? document.ticket : null;
  } catch {
    return null;
  }
}

function orderedRecord(record: DeliveryRecord): DeliveryRecord {
  return {
    version: record.version,
    change: record.change,
    ...(record.state ? { state: record.state } : {}),
    ...(record.blocked ? { blocked: record.blocked } : {}),
    ...(record.specBase ? { specBase: record.specBase } : {}),
    ...(record.workflow ? { workflow: record.workflow } : {}),
    ...(record.stages ? { stages: record.stages } : {}),
    ...(record.models ? { models: record.models } : {}),
    deliveries: record.deliveries,
  };
}

/**
 * The change's record, or an unlinked one when none was written yet. The name comes from
 * `change`, not the file, so a renamed change's record follows its directory.
 */
export async function readOrUnlinkedRecord(
  changeDir: string,
  change: string,
): Promise<DeliveryRecord> {
  const name = changeNameOf(change);
  const record = await readDeliveryRecord(changeDir);
  return record ? { ...record, change: name } : unlinkedRecord(name);
}

/** A change's record with its settlement; `error` names a record that exists but cannot be read. */
export interface DeliveryState extends DeliverySettlement {
  record: DeliveryRecord | null;
  error?: string;
}

/** The change's settlement against its own scopes; see {@link settleDelivery}. */
export async function settleChangeDir(
  changeDir: string,
  record: DeliveryRecord | null,
  options: SettleOptions = {},
): Promise<DeliverySettlement> {
  return settleDelivery(record, await scopedRepositories(changeDir), options);
}

/**
 * Like {@link readDeliveryRecord}, settled against the change's scopes; a damaged record is
 * reported as `unlinked` with its error.
 */
export async function readDeliveryState(
  changeDir: string,
  options: SettleOptions = {},
): Promise<DeliveryState> {
  try {
    const record = await readDeliveryRecord(changeDir);
    return { ...(await settleChangeDir(changeDir, record, options)), record };
  } catch (error) {
    return {
      status: "unlinked",
      unsettled: [],
      missing: [],
      unscoped: [],
      record: null,
      error: errorMessage(error),
    };
  }
}

export async function writeDeliveryRecord(
  changeDir: string,
  record: DeliveryRecord,
): Promise<void> {
  await fs.writeFile(path.join(changeDir, DELIVERY_FILE), stringify(orderedRecord(record)), "utf8");
}

async function readPathFile(changeDir: string): Promise<string | undefined> {
  const file = path.join(changeDir, PATH_FILE);
  let source: string;
  try {
    source = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch (error) {
    throw malformed(file, errorMessage(error), PATH_FILE, error);
  }
  const name = (parsed as { path?: unknown } | null)?.path;
  if (typeof name !== "string" || name === "") {
    throw malformed(file, "path must be a path name", PATH_FILE);
  }
  return name;
}

/**
 * The named Delivery Path the change in `changeDir` records: its {@link PATH_FILE}, else the
 * `workflow` key of its `delivery.yaml`; undefined for the default path. Throws on a file that
 * cannot be read.
 */
export async function readRecordedPath(changeDir: string): Promise<string | undefined> {
  return (await readPathFile(changeDir)) ?? (await readDeliveryRecord(changeDir))?.workflow;
}

async function writeRecordedPath(changeDir: string, name: string): Promise<void> {
  await fs.writeFile(path.join(changeDir, PATH_FILE), stringify({ path: name }), "utf8");
}

export function fixedPathProblem(change: string, recorded: string): string {
  return `${change} follows ${recorded}; a change's Delivery Path is fixed once the change exists.`;
}

/**
 * Records `skill` as a finished step of `stage` for the change in `changeDir`: a write limited
 * to the `stages.<stage>` entry, with `models` to the step's `models.<stage>.<skill>` entry,
 * which leaves the rest of the file as it is. When `deliveryPath` names a named path and the
 * change records none, the path goes to {@link PATH_FILE} first. A skill already recorded changes
 * nothing, its Step Model included. A change without a record gets an unlinked one. Throws,
 * writing nothing, on a record that cannot be read or that records another path than
 * `deliveryPath`.
 */
export async function recordStep(
  changeDir: string,
  change: string,
  stage: string,
  skill: string,
  models: readonly string[] = [],
  deliveryPath?: string,
): Promise<void> {
  const file = path.join(changeDir, DELIVERY_FILE);
  // Concurrent `mate workflow done` runs would each rewrite the list they read.
  const locked = await withPathLock(RECORD_LOCK_NAMESPACE, file, {}, async () => {
    // Read first: a damaged record is reported, never rewritten.
    const record = await readDeliveryRecord(changeDir);
    const held = await readRecordedPath(changeDir);
    if (deliveryPath !== undefined && deliveryPath !== (held ?? DEFAULT_PATH)) {
      if (held !== undefined) throw new Error(fixedPathProblem(changeNameOf(change), held));
      await writeRecordedPath(changeDir, deliveryPath);
    }
    if (record === null) {
      await writeDeliveryRecord(changeDir, {
        ...unlinkedRecord(changeNameOf(change)),
        stages: { [stage]: [skill] },
        ...(models.length > 0 ? { models: { [stage]: { [skill]: [...models] } } } : {}),
      });
      return;
    }
    const steps = record.stages?.[stage] ?? [];
    if (steps.includes(skill)) return;
    const document = parseDocument(await fs.readFile(file, "utf8"));
    setBelow(document, "stages", [stage], [...steps, skill]);
    if (models.length > 0) setBelow(document, "models", [stage, skill], [...models]);
    await fs.writeFile(file, document.toString(), "utf8");
  });
  if (!locked.acquired) {
    throw new Error(`another ${FRAMEWORK_NAME} process is still writing ${file}; try again.`);
  }
}

function setBelow(document: Document, key: string, keys: string[], value: unknown): void {
  let depth = 0;
  while (depth < keys.length && isMap(document.getIn([key, ...keys.slice(0, depth)], true))) {
    depth += 1;
  }
  const rest = keys
    .slice(depth)
    .reduceRight<unknown>((inner, segment) => ({ [segment]: inner }), value);
  if (depth > 0) {
    document.setIn([key, ...keys.slice(0, depth)], document.createNode(rest));
    return;
  }
  document.delete(key);
  insertBefore(document, document.createPair(key, rest), ["deliveries"]);
}

function insertBefore(document: Document, pair: Pair, keys: readonly string[]): void {
  const root = document.contents;
  if (!isMap(root)) return void document.add(pair);
  const index = root.items.findIndex(
    (item) => isScalar(item.key) && keys.includes(String(item.key.value)),
  );
  if (index < 0) root.items.push(pair);
  else root.items.splice(index, 0, pair);
}

function withoutKey<T>(
  map: Record<string, T> | undefined,
  key: string,
): Record<string, T> | undefined {
  if (!map || !(key in map)) return map;
  const { [key]: _dropped, ...rest } = map;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function withoutStage(record: DeliveryRecord, stage: string): DeliveryRecord {
  const stages = withoutKey(record.stages, stage);
  const models = withoutKey(record.models, stage);
  if (stages === record.stages && models === record.models) return record;
  const { stages: _stages, models: _models, ...rest } = record;
  return { ...rest, ...(stages ? { stages } : {}), ...(models ? { models } : {}) };
}
