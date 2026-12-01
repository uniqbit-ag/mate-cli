import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import {
  type CompanionGit,
  companionGit,
  LITERAL_PATHSPECS,
  nulPaths,
} from "../../runtime/companion-git";
import {
  readSubmittedFolders,
  type SubmittedFolder,
  updateSubmittedFolders,
} from "../../runtime/companion-git-state";
import { withPathLock } from "../../runtime/companion-lock";
import { resolveSecretPolicy } from "../../runtime/policy";
import type { PublicationSecretScan } from "../../runtime/publication-secret-scan";
import { matchesSecretPattern, type SecretPolicy } from "../../runtime/secret-patterns";
import {
  blobsAt,
  contentDigest,
  emptyFolderKeepingClaim,
  folderDigest,
  ownFiles,
  sharedDigest,
  sharedDigestAt,
} from "../../runtime/submitted-arrivals";
import { isMateSchema, SCHEMA_ARTIFACTS, type MateSchema } from "../delivery/stages";
import { submissionStateOf } from "../delivery/record";
import { recordDir, sourceDir, type ArtifactType } from "../delivery/staging/artifact-type";
import {
  commitToPending,
  type PendingCommitDeps,
  type PendingCommitFailure,
} from "../delivery/staging/pending-edit";
import {
  anchorsAt,
  defaultRef,
  fetchPendingBranches,
  pendingPlace,
  pendingRef,
  stagingRemote,
  type StagingRemote,
} from "../delivery/staging/refs";
import { defaultArtifactType } from "../delivery/staging/registry";
import {
  claimAs,
  type Operator,
  OWNER_FILE,
  type OwnerRead,
  parseOwner,
  serializeOwner,
} from "./claims";
import {
  configuredOperator,
  fetchedAt,
  type GitFailure,
  hashFiles,
  isGitBacked,
  refCommit,
  workGit,
} from "./git-transaction";
import {
  type ChangeLinks,
  branchesFrom,
  dependsOnFrom,
  deriveGroups,
  LINK_ARTIFACTS,
  readFolderLinks,
  readOptional,
} from "./groups";
import {
  activeMembers,
  implicitRecord,
  type InventoryWorkset,
  refuseSharedIds,
  worksetIdDiagnostics,
} from "./inventory";
import { type SharingFacts, type SyncState, unsynced } from "./projection";

const WORK_LOCK = "work";

export interface WorkGitDeps {
  git?: (cwd: string) => CompanionGit;
  artifactType?: ArtifactType;
  scan?: (root: string, paths: string[], policyPath: string) => Promise<PublicationSecretScan>;
  stateHome?: string;
  tmpRoot?: string;
}

const PENDING_BUDGET_MS = 120_000;

export const pendingGit = (cwd: string): CompanionGit =>
  companionGit(cwd, { prompt: "never", budgetMs: PENDING_BUDGET_MS });

export function pendingCommitDeps(
  gitFor: (cwd: string) => CompanionGit,
  type: ArtifactType,
  deps: WorkGitDeps,
): PendingCommitDeps {
  return {
    git: gitFor,
    artifactType: type,
    ...(deps.scan ? { scan: deps.scan } : {}),
    ...(deps.tmpRoot ? { tmpRoot: deps.tmpRoot } : {}),
  };
}

export function folderOf(type: ArtifactType, name: string): string {
  return `${type.source}/${name}`;
}

export interface SharedBranch {
  remote: string;
  branch: string;
  trackingRef: string;
  defaultRef: string;
}

export interface TeamStatus {
  shared: SharedBranch | null;
  tip: string | null;
  fetchedAt?: string;
  failure?: GitFailure;
  stale: boolean;
}

export interface RemoteChange {
  files: Map<string, string>;
  links: ChangeLinks;
  owner: OwnerRead;
  state: "active" | "submitted";
}

export interface RemoteBacklog {
  status: TeamStatus;
  changes: Map<string, RemoteChange>;
  archived: Set<string>;
}

function emptyBacklog(status: TeamStatus): RemoteBacklog {
  return { status, changes: new Map(), archived: new Set() };
}

function sharedOf(remote: StagingRemote): SharedBranch {
  return {
    remote: remote.remote,
    branch: remote.pendingBranch,
    trackingRef: pendingRef(remote),
    defaultRef: defaultRef(remote),
  };
}

const NO_UPSTREAM: GitFailure = { message: "the companion has no upstream to share with" };

const NOT_GIT: GitFailure = { message: "the companion is not a Git repository" };

async function teamRemote(
  git: CompanionGit,
): Promise<{ remote: StagingRemote; shared: SharedBranch } | { failure: GitFailure }> {
  if (!(await isGitBacked(git))) return { failure: NOT_GIT };
  const remote = await stagingRemote(git);
  return remote ? { remote, shared: sharedOf(remote) } : { failure: NO_UPSTREAM };
}

export async function readTeamBacklog(
  companionPath: string,
  lastFailure?: GitFailure,
  type: ArtifactType = defaultArtifactType(),
): Promise<RemoteBacklog> {
  const git = workGit(companionPath);
  const team = await teamRemote(git);
  if ("failure" in team) {
    return emptyBacklog({ shared: null, tip: null, failure: team.failure, stale: true });
  }
  const { shared } = team;
  const [tip, published, at] = await Promise.all([
    refCommit(git, shared.trackingRef),
    refCommit(git, shared.defaultRef),
    fetchedAt(git, shared.trackingRef),
  ]);
  const status: TeamStatus = {
    shared,
    tip,
    ...(at ? { fetchedAt: at } : {}),
    ...(lastFailure ? { failure: lastFailure } : {}),
    stale: !!lastFailure || (!tip && !published),
  };
  const backlog = emptyBacklog(status);
  if (published) {
    backlog.archived = new Set(
      (await anchorsAt(git, published, type)).map((id) => type.recordName(id)),
    );
  }
  if (!tip) return backlog;
  const files = new Map<string, Map<string, string>>();
  for (const [file, blob] of await blobsAt(git, tip, type.source)) {
    const slash = file.indexOf("/");
    if (slash < 0) continue;
    const name = file.slice(0, slash);
    if (folderOf(type, name) === type.archiveRoot) continue;
    const entry = files.get(name) ?? new Map<string, string>();
    entry.set(file.slice(slash + 1), blob);
    files.set(name, entry);
  }
  const wanted = [...LINK_ARTIFACTS, type.deliveryFile, OWNER_FILE];
  const contents =
    (await git.readBlobs(
      [...files.values()].flatMap((blobs) =>
        wanted.flatMap((file) => (blobs.has(file) ? [blobs.get(file)!] : [])),
      ),
    )) ?? new Map<string, string>();
  for (const [name, blobs] of files) {
    const read = (file: string) => contents.get(blobs.get(file) ?? "") ?? null;
    const delivery = read(type.deliveryFile);
    const state = submissionStateOf(delivery);
    if (state === "dropped") continue;
    backlog.changes.set(name, {
      files: blobs,
      links: {
        name,
        dependsOn: dependsOnFrom(LINK_ARTIFACTS.map(read)),
        branches: branchesFrom(delivery),
      },
      owner: parseOwner(read(OWNER_FILE)),
      state,
    });
  }
  return backlog;
}

export async function refreshTeam(
  companionPath: string,
): Promise<{ ok: true } | { failure: GitFailure }> {
  const git = workGit(companionPath);
  const team = await teamRemote(git);
  if ("failure" in team) return team;
  const fetched = await fetchPendingBranches(git, team.remote);
  return "error" in fetched ? { failure: { message: fetched.error } } : { ok: true };
}

const SHARE_SECRET_NAMES =
  /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.\w+)?)$|\.(pem|key|p12|pfx)$/i;

function looksSecret(relative: string, policy: SecretPolicy): boolean {
  if (matchesSecretPattern(relative, policy.allow)) return false;
  return SHARE_SECRET_NAMES.test(relative) || matchesSecretPattern(relative, policy.deny);
}

export interface ChangeFiles {
  files: string[];
  excluded: { path: string; reason: string }[];
  refusals: string[];
}

async function walkFiles(root: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    // oxlint-disable-next-line no-await-in-loop -- bounded change folder, walked in order
    if (entry.isDirectory()) found.push(...(await walkFiles(root, relative)));
    else found.push(relative);
  }
  return found;
}

export async function changeFiles(
  companionPath: string,
  change: string,
  type: ArtifactType = defaultArtifactType(),
): Promise<ChangeFiles> {
  const result: ChangeFiles = { files: [], excluded: [], refusals: [] };
  const folder = folderOf(type, change);
  const root = sourceDir(companionPath, type, change);
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat) return result;
  if (!rootStat.isDirectory()) {
    result.refusals.push(`${folder} is not a regular directory`);
    return result;
  }
  const git = workGit(companionPath);
  const secrets = resolveSecretPolicy(companionPath);
  const listed = await git.run([
    ...LITERAL_PATHSPECS,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    `${folder}/`,
  ]);
  if (listed.status !== 0 && (await isGitBacked(git))) {
    result.refusals.push(`Git could not list ${folder}`);
    return result;
  }
  const relatives =
    listed.status === 0
      ? nulPaths(listed.stdout).map((file) => file.slice(folder.length + 1))
      : await walkFiles(root);
  for (const relative of [...new Set(relatives)].toSorted()) {
    const companionRelative = `${folder}/${relative.replace(/\/$/, "")}`;
    if (relative.endsWith("/")) {
      result.refusals.push(`${companionRelative} is a nested Git repository`);
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- a handful of files per change
    const stat = await fs.lstat(path.join(root, ...relative.split("/"))).catch(() => null);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      result.refusals.push(`${companionRelative} is a symbolic link`);
    } else if (!stat.isFile()) {
      result.refusals.push(`${companionRelative} is not a regular file`);
    } else if (looksSecret(relative, secrets)) {
      result.refusals.push(`${companionRelative} looks like a secret and is never shared`);
    } else if (relative === OWNER_FILE) {
      result.excluded.push({
        path: companionRelative,
        reason: "changed only by Claim and Release",
      });
    } else {
      result.files.push(companionRelative);
    }
  }
  return result;
}

function remoteDigest(backlog: RemoteBacklog, member: string): string {
  return sharedDigest(backlog.changes.get(member)?.files ?? []);
}

async function localShared(
  git: CompanionGit,
  companionPath: string,
  type: ArtifactType,
  member: string,
): Promise<[string, string][]> {
  const listed = await changeFiles(companionPath, member, type);
  const blobs = await hashFiles(git, companionPath, listed.files);
  const prefix = `${folderOf(type, member)}/`;
  return listed.files.map((file): [string, string] => [
    file.slice(prefix.length),
    blobs.get(file) ?? "",
  ]);
}

function memberSync(local: string, remote: string, recorded: string | undefined): SyncState {
  if (local === remote) return "in-sync";
  if (recorded === remote) return "ahead";
  if (recorded === local) return "behind";
  return "diverged";
}

function combine(states: readonly SyncState[]): SyncState {
  if (states.includes("diverged")) return "diverged";
  const ahead = states.includes("ahead");
  const behind = states.includes("behind");
  if (ahead && behind) return "diverged";
  if (ahead) return "ahead";
  return behind ? "behind" : "in-sync";
}

export async function compareWorkset(
  companionPath: string,
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  deps: Pick<WorkGitDeps, "artifactType" | "stateHome"> & {
    recorded?: Record<string, SubmittedFolder>;
  } = {},
): Promise<SharingFacts> {
  const type = deps.artifactType ?? defaultArtifactType();
  const members = activeMembers(entry);
  const shared = members.filter((member) => backlog.changes.has(member));
  const stale = backlog.status.stale;
  if (shared.length === 0) {
    const unknown = !backlog.status.tip && !!backlog.status.failure && !!backlog.status.shared;
    return {
      presence: unknown ? "unknown" : "local",
      missingMembers: [],
      sync: "in-sync",
      stale,
      remoteOnly: false,
    };
  }
  const git = workGit(companionPath);
  const recorded = deps.recorded ?? readSubmittedFolders(companionPath, deps.stateHome);
  const locals = await Promise.all(
    shared.map(async (member) => ({
      member,
      local: await localShared(git, companionPath, type, member),
    })),
  );
  const states: SyncState[] = [];
  let localFiles = 0;
  for (const { member, local } of locals) {
    if (local.length === 0) continue;
    localFiles += local.length;
    states.push(
      memberSync(
        sharedDigest(local),
        remoteDigest(backlog, member),
        recorded[folderOf(type, member)]?.shared,
      ),
    );
  }
  const missing = members.filter((member) => !backlog.changes.has(member));
  return {
    presence: missing.length > 0 ? "partial" : "shared",
    missingMembers: missing,
    sync: combine(states),
    stale,
    remoteOnly: localFiles === 0,
  };
}

export interface SharePreview {
  workset: string;
  members: string[];
  files: { path: string; blob: string }[];
  excluded: { path: string; reason: string }[];
  externalDependencies: string[];
  included: string[];
  target: { remote: string; branch: string };
  problems: string[];
  hash: string;
}

export type PreviewResult = { preview: SharePreview } | { refusal: string };

async function readSchema(changeDir: string): Promise<MateSchema | null> {
  try {
    const document = parse(await fs.readFile(path.join(changeDir, ".openspec.yaml"), "utf8")) as {
      schema?: unknown;
    } | null;
    const schema = document?.schema;
    return typeof schema === "string" && isMateSchema(schema) ? schema : null;
  } catch {
    return null;
  }
}

const ARTIFACT_FILE: Record<string, (files: string[], prefix: string) => boolean> = {
  proposal: (files, prefix) => files.includes(`${prefix}/proposal.md`),
  design: (files, prefix) => files.includes(`${prefix}/design.md`),
  tasks: (files, prefix) => files.includes(`${prefix}/tasks.md`),
  specs: (files, prefix) => files.some((file) => file.startsWith(`${prefix}/specs/`)),
};

export async function planProblems(
  companionPath: string,
  members: readonly string[],
  type: ArtifactType = defaultArtifactType(),
  known: ReadonlyMap<string, ChangeFiles> = new Map(),
): Promise<string[]> {
  const problems: string[] = [];
  const openspec = type.name === defaultArtifactType().name;
  for (const change of members) {
    const prefix = folderOf(type, change);
    // oxlint-disable-next-line no-await-in-loop -- few members per Workset
    const [schema, listed] = await Promise.all([
      readSchema(sourceDir(companionPath, type, change)),
      known.get(change) ?? changeFiles(companionPath, change, type),
    ]);
    problems.push(...listed.refusals);
    if (!openspec) {
      // oxlint-disable-next-line no-await-in-loop -- same change
      const refused = await type.check(companionPath, change);
      if (refused) problems.push(`${change}: ${refused}`);
      continue;
    }
    if (!schema) {
      problems.push(`${change} names no known schema in .openspec.yaml`);
      continue;
    }
    for (const artifact of SCHEMA_ARTIFACTS[schema]) {
      if (!ARTIFACT_FILE[artifact]?.(listed.files, prefix)) {
        problems.push(`${change} lacks its ${artifact} artifact`);
      }
    }
  }
  return problems;
}

async function localArchived(
  companionPath: string,
  name: string,
  type: ArtifactType,
): Promise<boolean> {
  const dir = recordDir(companionPath, type);
  if (dir === null) return false;
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  return entries.some((id) => type.isRecordId(id) && type.recordName(id) === name);
}

async function localDependsOn(
  companionPath: string,
  change: string,
  type: ArtifactType,
): Promise<readonly string[]> {
  return (await readFolderLinks(sourceDir(companionPath, type, change), change)).dependsOn;
}

function contentHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface PreviewOptions {
  include?: readonly string[];
  artifactType?: ArtifactType;
}

export async function previewShare(
  companionPath: string,
  entry: InventoryWorkset,
  backlog: RemoteBacklog,
  options: PreviewOptions = {},
): Promise<PreviewResult> {
  const type = options.artifactType ?? defaultArtifactType();
  if (!entry.actionable) {
    return { refusal: entry.diagnostics[0] ?? "this Workset cannot be shared" };
  }
  const shared = backlog.status.shared;
  if (!shared) {
    return { refusal: backlog.status.failure?.message ?? "the companion has no shared branch" };
  }
  const members = activeMembers(entry);
  if (members.length === 0) {
    return { refusal: "Scratchpad ideas are not shared; propose the change first" };
  }

  const excluded: SharePreview["excluded"] = [];
  const files: string[] = [];
  const included = [...new Set(options.include ?? [])].filter((name) => !members.includes(name));
  const changes = [...members, ...included];
  const listedFor = new Map<string, ChangeFiles>();
  for (const change of changes) {
    // oxlint-disable-next-line no-await-in-loop -- few members per Workset
    const delivery = await readOptional(
      path.join(sourceDir(companionPath, type, change), type.deliveryFile),
    );
    if (submissionStateOf(delivery) === "dropped") {
      return {
        refusal: `${change} was dropped and is not shared; \`mate artifact submit ${change}\` submits it again once it is done`,
      };
    }
    // oxlint-disable-next-line no-await-in-loop -- same change
    const listed = await changeFiles(companionPath, change, type);
    if (listed.refusals.length > 0) return { refusal: listed.refusals.join("; ") };
    if (listed.files.length === 0) return { refusal: `${change} has no files to share` };
    excluded.push(...listed.excluded);
    files.push(...listed.files);
    listedFor.set(change, listed);
  }
  const problems = await planProblems(companionPath, changes, type, listedFor);
  const external: string[] = [];
  for (const change of changes) {
    // oxlint-disable-next-line no-await-in-loop -- few members per Workset
    for (const dependency of await localDependsOn(companionPath, change, type)) {
      if (changes.includes(dependency)) continue;
      if (backlog.archived.has(dependency) || backlog.changes.has(dependency)) continue;
      // oxlint-disable-next-line no-await-in-loop -- rare
      if (await localArchived(companionPath, dependency, type)) continue;
      external.push(dependency);
    }
  }
  const blobs = await hashFiles(workGit(companionPath), companionPath, files);
  const fileList = files
    .map((file) => ({ path: file, blob: blobs.get(file) ?? "" }))
    .toSorted((a, b) => a.path.localeCompare(b.path));
  const target = { remote: shared.remote, branch: shared.branch };
  const hash = contentHash({
    workset: entry.id,
    members,
    included,
    files: fileList,
    remote: changes.map((change) => [change, remoteDigest(backlog, change)]),
    target,
  });
  return {
    preview: {
      workset: entry.id,
      members,
      files: fileList,
      excluded,
      externalDependencies: [...new Set(external)],
      included,
      target,
      problems,
      hash,
    },
  };
}

export interface InboxChange {
  links: ChangeLinks;
  owner: OwnerRead;
  submitted: boolean;
}

export async function inboxChanges(
  dir: string,
  type: ArtifactType,
): Promise<Map<string, InboxChange>> {
  const root = path.join(dir, ...type.source.split("/"));
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const changes = new Map<string, InboxChange>();
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && folderOf(type, entry.name) !== type.archiveRoot)
      .map(async ({ name }) => {
        const folder = path.join(root, name);
        const [links, owner, delivery] = await Promise.all([
          readFolderLinks(folder, name),
          readOptional(path.join(folder, OWNER_FILE)),
          readOptional(path.join(folder, type.deliveryFile)),
        ]);
        const state = submissionStateOf(delivery);
        if (state === "dropped") return;
        changes.set(name, { links, owner: parseOwner(owner), submitted: state === "submitted" });
      }),
  );
  return changes;
}

export function joinedInboxGroup(
  inbox: ReadonlyMap<string, InboxChange>,
  names: readonly string[],
): string[] | null {
  const groups = deriveGroups(
    [...inbox.values()].filter((change) => !change.submitted).map((change) => change.links),
  );
  const joined = new Set<string>();
  for (const name of names) {
    const group = groups.find((candidate) => candidate.members.includes(name));
    if (!group) return null;
    for (const member of group.members) joined.add(member);
  }
  return [...joined];
}

export function claimGroupOf(entry: InventoryWorkset, backlog: RemoteBacklog): string[] {
  const active = activeMembers(entry);
  const inbox = new Map(
    [...backlog.changes].map(([name, change]) => [
      name,
      { links: change.links, owner: change.owner, submitted: change.state === "submitted" },
    ]),
  );
  return joinedInboxGroup(inbox, active) ?? active;
}

export async function withWorkLock<T>(
  companionPath: string,
  run: () => Promise<T>,
): Promise<T | { status: "refused"; reason: string }> {
  const locked = await withPathLock(WORK_LOCK, companionPath, { timeoutMs: 15_000 }, run);
  return locked.acquired
    ? locked.value
    : { status: "refused", reason: "another Work operation is running on this companion" };
}

export type TransactionFailure =
  | { status: "stale"; reason: string }
  | { status: "refused"; reason: string }
  | { status: "failed"; failure: GitFailure };

export function transactionFailure(result: PendingCommitFailure): TransactionFailure {
  switch (result.reason) {
    case "no-remote":
      return { status: "refused", reason: NO_UPSTREAM.message };
    case "secret":
      return {
        status: "refused",
        reason: `a file looks like it holds a secret: ${result.secretFindings
          .map((finding) => `${finding.path}:${finding.line} (${finding.ruleId})`)
          .join(", ")}`,
      };
    case "conflict":
      return { status: "stale", reason: `${result.detail}; refresh and confirm again` };
    default:
      return { status: "failed", failure: { message: result.detail } };
  }
}

export async function pendingContent(
  dir: string,
  folder: string,
  type: ArtifactType,
  git: CompanionGit,
): Promise<string | null> {
  const files = await ownFiles(git, dir, folder);
  if (!files || files.length === 0) return null;
  return folderDigest(
    path.join(dir, ...folder.split("/")),
    files.filter((file) => file !== type.deliveryFile),
  );
}

export function recordPendingContent(
  companionPath: string,
  contents: ReadonlyMap<string, string>,
  stateHome?: string,
): void {
  const recorded = readSubmittedFolders(companionPath, stateHome);
  const updates: Record<string, SubmittedFolder> = {};
  for (const [folder, content] of contents) {
    const entry = recorded[folder];
    if (entry) updates[folder] = { ...entry, content };
  }
  if (Object.keys(updates).length > 0)
    updateSubmittedFolders(companionPath, updates, [], stateHome);
}

export type ShareOutcome = { status: "shared"; commit: string } | TransactionFailure;

export interface ShareRequest {
  hash: string;
  include?: readonly string[];
  transactionId: string;
}

export interface ShareDeps extends WorkGitDeps {
  inventoryEntry: (backlog: RemoteBacklog) => Promise<InventoryWorkset | undefined>;
  now?: () => Date;
}

type ShareStop = Exclude<ShareOutcome, { status: "shared" }>;

export async function confirmShare(
  companionPath: string,
  request: ShareRequest,
  deps: ShareDeps,
): Promise<ShareOutcome> {
  const type = deps.artifactType ?? defaultArtifactType();
  return withWorkLock(companionPath, async (): Promise<ShareOutcome> => {
    const refreshed = await refreshTeam(companionPath);
    if ("failure" in refreshed) return { status: "failed", failure: refreshed.failure };
    const backlog = await readTeamBacklog(companionPath, undefined, type);
    const entry = await deps.inventoryEntry(backlog);
    if (!entry) return { status: "stale", reason: "the Workset no longer exists locally" };
    const previewed = await previewShare(companionPath, entry, backlog, {
      include: request.include,
      artifactType: type,
    });
    if ("refusal" in previewed) return { status: "refused", reason: previewed.refusal };
    const { preview } = previewed;
    if (preview.hash !== request.hash) {
      return {
        status: "stale",
        reason: "the proposal or its shared version changed; review a new preview",
      };
    }
    if (preview.problems.length > 0) {
      return { status: "refused", reason: preview.problems.join("; ") };
    }
    if (preview.externalDependencies.length > 0) {
      return {
        status: "refused",
        reason: `depends on unshared active ${preview.externalDependencies.join(", ")}; include them or share them first`,
      };
    }
    const behind = unsynced(await compareWorkset(companionPath, entry, backlog, deps));
    if (behind) return { status: "refused", reason: behind };
    const operator = await configuredOperator(workGit(companionPath));
    const owners = [...preview.members, ...preview.included].flatMap((change) => {
      const remote = backlog.changes.get(change);
      return remote ? [remote.owner] : [];
    });
    const claimed = claimedByOther(owners, operator);
    if (claimed) return { status: "refused", reason: claimed };
    return pushShare(companionPath, request, preview, backlog, type, deps, operator);
  });
}

function claimedByOther(owners: readonly OwnerRead[], operator: Operator | null): string | null {
  const claim = claimAs(
    owners.filter((owner) => owner.status !== "absent"),
    operator,
  );
  if (claim.kind === "conflict") return claim.diagnostic;
  return claim.kind === "other" ? `claimed by ${claim.label}` : null;
}

async function pushShare(
  companionPath: string,
  request: ShareRequest,
  preview: SharePreview,
  backlog: RemoteBacklog,
  type: ArtifactType,
  deps: ShareDeps,
  operator: Operator | null,
): Promise<ShareOutcome> {
  const gitFor = deps.git ?? pendingGit;
  const changes = [...preview.members, ...preview.included];
  const bytes = new Map<string, Buffer>();
  for (const file of preview.files) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of files
    bytes.set(file.path, await fs.readFile(path.join(companionPath, ...file.path.split("/"))));
  }
  const current = await hashFiles(
    workGit(companionPath),
    companionPath,
    preview.files.map((file) => file.path),
  );
  const changed = preview.files.find((file) => current.get(file.path) !== file.blob);
  if (changed) {
    return {
      status: "stale",
      reason: `${changed.path} changed while sharing; review a new preview`,
    };
  }
  const confirmed = new Map(changes.map((change) => [change, remoteDigest(backlog, change)]));
  const folderDigests = new Map<string, string>();
  for (const change of changes) {
    const folder = folderOf(type, change);
    // oxlint-disable-next-line no-await-in-loop -- few members per Workset
    const own = await ownFiles(workGit(companionPath), companionPath, folder);
    if (!own) continue;
    // oxlint-disable-next-line no-await-in-loop -- same folder
    const digest = await folderDigest(sourceDir(companionPath, type, change), own);
    folderDigests.set(folder, digest);
  }
  const recorded = new Map<string, SubmittedFolder>();
  const extra = new Map<string, string>();
  const filesIn = (folder: string) =>
    preview.files.filter((file) => file.path.startsWith(`${folder}/`));
  const pushedOf = (folder: string): [string, Buffer][] =>
    filesIn(folder).map((file) => [file.path.slice(folder.length + 1), bytes.get(file.path)!]);
  const submittedAt = (deps.now?.() ?? new Date()).toISOString();
  const result = await commitToPending<ShareStop>(
    {
      companionPath,
      subject: `chore(${type.name}): share ${preview.workset}`,
      transaction: request.transactionId,
      edit: async (dir, remote) => {
        recorded.clear();
        extra.clear();
        const work = gitFor(dir);
        const folders: string[] = [];
        const blobsOf = new Map<string, [string, string][]>();
        for (const change of changes) {
          const folder = folderOf(type, change);
          const target = sourceDir(dir, type, change);
          // oxlint-disable-next-line no-await-in-loop -- one folder at a time
          const delivery = await readOptional(path.join(target, type.deliveryFile));
          const unlisted = submissionStateOf(delivery) === "dropped";
          // oxlint-disable-next-line no-await-in-loop -- same folder
          const theirs = unlisted ? sharedDigest([]) : await sharedDigestAt(work, "HEAD", folder);
          if (theirs !== confirmed.get(change)) {
            return {
              stop: {
                status: "stale",
                reason: `${change} changed on ${pendingPlace(remote)} since the preview; review a new preview`,
              },
            };
          }
          // oxlint-disable-next-line no-await-in-loop -- same folder
          await emptyFolderKeepingClaim(target);
          // oxlint-disable-next-line no-await-in-loop -- same folder
          if (unlisted) await fs.rm(path.join(target, OWNER_FILE), { force: true });
          const blobs: [string, string][] = [];
          for (const file of filesIn(folder)) {
            const relative = file.path.slice(folder.length + 1);
            const content = bytes.get(file.path)!;
            const written = path.join(target, ...relative.split("/"));
            // oxlint-disable-next-line no-await-in-loop -- one file at a time
            await fs.mkdir(path.dirname(written), { recursive: true });
            // oxlint-disable-next-line no-await-in-loop -- same file
            await fs.writeFile(written, content);
            blobs.push([relative, file.blob]);
          }
          blobsOf.set(change, blobs);
          folders.push(folder);
        }
        const inbox = await inboxChanges(dir, type);
        const joined = joinedInboxGroup(inbox, changes) ?? changes;
        const owners = joined.map(
          (name) => inbox.get(name)?.owner ?? { status: "absent" as const },
        );
        const claimed = claimedByOther(owners, operator);
        if (claimed) return { stop: { status: "refused", reason: claimed } };
        const extend = operator && owners.some((owner) => owner.status === "owned");
        for (const [index, name] of joined.entries()) {
          const folder = folderOf(type, name);
          if (extend && owners[index]!.status === "absent") {
            // oxlint-disable-next-line no-await-in-loop -- one small file per member
            await fs.writeFile(
              path.join(sourceDir(dir, type, name), OWNER_FILE),
              serializeOwner(operator),
              "utf8",
            );
            if (!changes.includes(name)) folders.push(`${folder}/${OWNER_FILE}`);
          }
          // oxlint-disable-next-line no-await-in-loop -- same member
          const content = await pendingContent(dir, folder, type, work);
          const memberBlobs = blobsOf.get(name);
          if (!memberBlobs) {
            if (content) extra.set(folder, content);
            continue;
          }
          recorded.set(folder, {
            digest: folderDigests.get(folder) ?? contentDigest(pushedOf(folder)),
            ...(content ? { content } : {}),
            shared: sharedDigest(memberBlobs),
            submittedAt,
          });
        }
        return folders;
      },
    },
    pendingCommitDeps(gitFor, type, deps),
  );
  if (result.status === "failed") return transactionFailure(result);
  if (result.status === "stopped") {
    return result.value ?? { status: "refused", reason: "the share was stopped" };
  }
  updateSubmittedFolders(companionPath, Object.fromEntries(recorded), [], deps.stateHome);
  recordPendingContent(companionPath, extra, deps.stateHome);
  if (result.status === "unchanged") {
    const tip = await refCommit(workGit(companionPath), pendingRef(result.remote));
    return { status: "shared", commit: tip ?? "" };
  }
  return { status: "shared", commit: result.commit };
}

export function remoteOnlyEntries(
  backlog: RemoteBacklog,
  localChanges: ReadonlySet<string>,
): InventoryWorkset[] {
  const remote = [...backlog.changes.values()]
    .map((change) => change.links)
    .filter((links) => !localChanges.has(links.name));
  return refuseSharedIds(
    deriveGroups(remote).map((group) => {
      const diagnostics = [...group.diagnostics, ...worksetIdDiagnostics(group.id)];
      return {
        id: group.id,
        implicit: true,
        record: implicitRecord(group.id, group.members, []),
        members: group.members.map((name) => ({ name, kind: "active" as const })),
        branches: [],
        diagnostics,
        actionable: diagnostics.length === 0,
      };
    }),
  );
}
