import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { matchBranchTemplate } from "../../runtime/branch-template";
import { gitEnvironment, withoutAskPass } from "../../runtime/companion-git";
import { withCompanionLock } from "../../runtime/companion-lock";
import { errorMessage } from "../../runtime/error-message";
import { readGitLayout, realPath } from "../../runtime/git-layout";
import { repoLocalRegistryPath } from "../../runtime/repo-local";
import { withoutCurrentFolderGuard } from "../../runtime/windows-programs";
import type { WrapRuntime } from "../../runtime/runtime-document-manifest";
import { readWrapState, WRAP_RUNTIMES } from "../../runtime/wrap-state";
import { cleanupWorkingRepository } from "../../tools/setup/working-repo-cleanup";
import { changeNameOf, type ChangeLocation } from "../change-layout";
import {
  classifyBranch,
  companionBranchTemplate,
  configuredProtection,
} from "../delivery/branches";
import { deliveryCheckout, type DeliveryCheckout } from "../delivery/checkout";
import { type DeliveryRecord, readDeliveryRecord } from "../delivery/record";
import { locateTypedChange } from "../delivery/record-delivery";
import {
  newBranchBase,
  resolveDeliveryBranch,
  worktreeAddArgs,
  type BranchSource,
} from "../delivery/resolve-branch";
import { repositoryPath } from "../delivery/remote";
import { loadSubmitPaths, type SubmitType } from "../delivery/staging/registry";
import { scopedRepositories } from "../openspec-scopes";
import { readWorkflow } from "../workflow/declaration";
import { attendedLockOptions } from "../orchestrator/companion-git-sync";
import { readCompanionConfig } from "../orchestrator/config-store";
import {
  findRepoLocalLinkTo,
  readCompanionRegistry,
  writeRepoLocalRegistryEntry,
} from "../orchestrator/repository-link";
import { projectionEntries } from "../orchestrator/projection-entries";
import {
  deleteInBackground,
  moveToTrash,
  type TrashDeleter,
  trashArea,
  trashIsEmpty,
} from "./trash";
import type { LinkedRepository } from "../orchestrator/types";
import { linkedCheckoutsOf, type EntryCheckout } from "../orchestrator/umbrella-checkouts";
import { runWrapPass } from "../orchestrator/wrap-pass";
import {
  copyIncludedFiles,
  isUnderNodeModules,
  selectIncludedFiles,
  type IncludeOutcome,
} from "./worktree-include";
import { findWorkset, readWorksets, resolveWorksetBranch, resolveWorksetOf } from "./record";
import { errnoCode } from "../../runtime/errno";
import { isWithin } from "../../runtime/physical-path";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitRunOptions {
  /** Added to the promptless environment every command gets. */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Written to standard input, which is then closed. */
  input?: string;
}

export type GitRunner = (
  cwd: string,
  args: string[],
  options?: GitRunOptions,
) => Promise<GitResult>;

/** Runs an install command; `stream` passes its output through, otherwise it is discarded. */
export type InstallRunner = (cwd: string, command: string[], stream: boolean) => Promise<boolean>;

/** Wraps the worktree for `runtimes`; resolves to the failure message, or null. */
export type WorktreeWrapper = (
  companionPath: string,
  repository: LinkedRepository,
  runtimes: readonly WrapRuntime[],
) => Promise<string | null>;

export interface WorktreeDeps {
  git?: GitRunner;
  install?: InstallRunner;
  writeLink?: typeof writeRepoLocalRegistryEntry;
  readWrapState?: typeof readWrapState;
  wrap?: WorktreeWrapper;
  unwrap?: typeof cleanupWorkingRepository;
  /** Moves a removed worktree's folder into the deletion area. */
  rename?: typeof fs.rename;
  /** Deletes the deletion area's contents without being awaited. */
  deleteInBackground?: TrashDeleter;
  /** The platform removal runs on; Windows always removes through `git worktree remove`. */
  platform?: NodeJS.Platform;
  /** The process's working directory; a worktree holding it is kept. */
  cwd?: () => string;
}

export type InstallOutcome = "ok" | "failed" | "skipped";

export interface WrapOutcome {
  /** The runtimes the main checkout is wrapped for. */
  runtimes: WrapRuntime[];
  outcome: InstallOutcome;
  reason?: string;
}

export interface WorktreeRepositoryResult {
  repository: string;
  /** The main checkout the worktree belongs to. */
  checkout: string;
  path: string;
  branch: string;
  action: "created" | "reused";
  install: { command: string | null; outcome: InstallOutcome; reason?: string };
  wrap: WrapOutcome;
  /** Ignored files copied from the main checkout by its include files. */
  include: IncludeOutcome;
  /** Env files of the main checkout the worktree lacks, relative to the repository root. */
  missingEnv: string[];
  /** Set when a step for this repository failed. */
  error?: string;
}

/** An Umbrella Repository's mirrored worktree, linked and wrapped like the umbrella. */
export interface UmbrellaWorktreeResult {
  /** The Umbrella Repository. */
  path: string;
  /** The mirrored worktree folder holding the children's worktrees. */
  worktree: string;
  action: "created" | "reused";
  /** The children whose worktree the folder holds, as `org/repository`. */
  repositories: string[];
  wrap: WrapOutcome;
  /** Set when linking or wrapping the folder failed; its worktrees stay. */
  error?: string;
}

export interface WorktreeResult {
  workset: string;
  ok: boolean;
  repositories: WorktreeRepositoryResult[];
  /** Present only when a repository is an Umbrella Repository's child. */
  umbrella?: UmbrellaWorktreeResult;
  diagnostics: string[];
  warnings: string[];
}

export interface PruneEntry {
  workset: string;
  repository: string;
  path: string;
}

/** A Workset to prune: its id and the changes whose Delivery Records name its branches. */
export interface PruneTarget {
  id: string;
  changes: readonly string[];
  /** Delivery Records already read, by entry of `changes`; others are read from this checkout. */
  records?: ReadonlyMap<string, DeliveryRecord>;
}

/** An Umbrella Repository's mirrored worktree of a Workset. */
export interface PruneMirrorEntry {
  workset: string;
  umbrella: string;
  path: string;
}

export interface PruneResult {
  removed: PruneEntry[];
  kept: (PruneEntry & { reason: string })[];
  /** Present only when a pruned Workset has a mirrored umbrella worktree. */
  umbrellas?: {
    removed: PruneMirrorEntry[];
    kept: (PruneMirrorEntry & { reason: string })[];
  };
  warnings: string[];
}

function promptlessEnv(): NodeJS.ProcessEnv {
  return {
    ...withoutAskPass(gitEnvironment()),
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  } as NodeJS.ProcessEnv;
}

const UNBOUNDED_FOR_WHOLE_LOG_PATCH_RANGES = Infinity;

export const runGit: GitRunner = (cwd, args, options = {}) =>
  new Promise<GitResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(
      "git",
      args,
      {
        cwd,
        env: { ...promptlessEnv(), ...options.env },
        maxBuffer: UNBOUNDED_FOR_WHOLE_LOG_PATCH_RANGES,
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (options.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input);
    }
    const { timeoutMs } = options;
    if (timeoutMs !== undefined) {
      // Resolved without awaiting `close`: an SSH grandchild may hold the pipes open.
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve({ code: 1, stdout: "", stderr: `git ${args[0]} timed out after ${timeoutMs} ms` });
      }, timeoutMs);
    }
  });

const FETCH_TIMEOUT_MS = 60_000;

async function fetchOrigin(git: GitRunner, checkout: string): Promise<GitResult> {
  const ownSsh =
    Boolean(process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) ||
    (await git(checkout, ["config", "--get", "core.sshCommand"])).code === 0;
  return git(checkout, ["fetch", "--prune", "origin"], {
    env: ownSsh ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
    timeoutMs: FETCH_TIMEOUT_MS,
  });
}

const runWrap: WorktreeWrapper = async (companionPath, repository, runtimes) => {
  const locked = await withCompanionLock(companionPath, attendedLockOptions(companionPath), () =>
    runWrapPass(companionPath, repository, { runtimes }),
  );
  if (!locked.acquired) return "another companion synchronization is still running";
  return locked.value.kind === "failed" ? locked.value.message : null;
};

const runInstall: InstallRunner = (cwd, [command, ...args], stream) =>
  new Promise((resolve) => {
    const child = spawn(command!, args, {
      cwd,
      env: withoutCurrentFolderGuard(process.env),
      stdio: stream ? "inherit" : "ignore",
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });

const LOCKFILES: [string, string[]][] = [
  ["bun.lock", ["bun", "install"]],
  ["bun.lockb", ["bun", "install"]],
  ["pnpm-lock.yaml", ["pnpm", "install"]],
  ["yarn.lock", ["yarn", "install"]],
  ["package-lock.json", ["npm", "ci"]],
];

/** The install skip reason of a repository whose worktree could not be created. */
export const NOT_CREATED = "worktree not created";

const ENV_NAME = /^\.env(\..+)?$/;
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/;

async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

/** Real path when it exists; otherwise the nearest existing parent resolved, so macOS `/var` matches `/private/var`. */
async function canonical(candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch {
    const parent = path.dirname(candidate);
    if (parent === candidate) return candidate;
    return path.join(await canonical(parent), path.basename(candidate));
  }
}

function worktreePathFor(mainCheckout: string, worksetId: string): string {
  return path.join(
    path.dirname(mainCheckout),
    `${path.basename(mainCheckout)}.worktrees`,
    worksetId,
  );
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  /** `git worktree lock` set; `git worktree remove` refuses it without `--force`. */
  locked: boolean;
  prunable: string | null;
}

async function listWorktrees(git: GitRunner, repo: string): Promise<WorktreeEntry[] | null> {
  const result = await git(repo, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) return null;
  const entries = result.stdout.split(/\n\n+/).flatMap((block) => {
    let entryPath: string | null = null;
    let branch: string | null = null;
    let locked = false;
    let prunable: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) entryPath = line.slice("worktree ".length);
      else if (line.startsWith("branch refs/heads/"))
        branch = line.slice("branch refs/heads/".length);
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = line.slice("prunable".length).trim() || "prunable";
      }
    }
    return entryPath ? [{ path: entryPath, branch, locked, prunable }] : [];
  });
  return Promise.all(
    entries.map(async (entry) => ({ ...entry, path: await canonical(entry.path) })),
  );
}

type UmbrellaRepositoryId = LinkedRepository["id"];

type UmbrellaChildCheckout = LinkedRepository & { id: UmbrellaRepositoryId; umbrella: string };

type LinkedCheckout = (LinkedRepository & { umbrella?: undefined }) | UmbrellaChildCheckout;

interface LinkedLookup {
  linked: LinkedCheckout | null;
  missing: string[];
}

interface LinkedIndex {
  checkouts: { linked: LinkedCheckout; identity: string | null }[];
  missing: string[];
}

function linkedCheckout(index: LinkedIndex, repository: string): LinkedLookup {
  const match = index.checkouts.find(
    ({ identity }) => identity?.toLowerCase() === repository.toLowerCase(),
  );
  return { linked: match?.linked ?? null, missing: index.missing };
}

async function linkedIndex(
  companionPath: string,
  git: GitRunner,
  cwd: string,
): Promise<LinkedIndex> {
  let repos: LinkedRepository[] = [];
  try {
    repos = (await readCompanionRegistry(companionPath)).repos;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
  const present = await Promise.all(repos.map((repo) => exists(repo.path)));
  const registered = repos.filter((_, index) => present[index]);
  const linkAtCwd = await findRepoLocalLinkTo(cwd, companionPath);
  const entries = [...registered, ...(linkAtCwd ? [linkAtCwd] : [])];
  const readOrigin = originReader(git);
  const expanded = await Promise.all(
    entries.map(async (entry) =>
      Promise.all(
        (await linkedCheckoutsOf(entry, readOrigin, readOrigin)).map(async (checkout) => ({
          linked: { ...entry, ...(await mainCheckoutOfMirroredChild(checkout)) },
          identity: checkout.remote ? repositoryPath(checkout.remote) : null,
        })),
      ),
    ),
  );
  return {
    checkouts: expanded.flat(),
    missing: repos.filter((_, at) => !present[at]).map((repo) => repo.path),
  };
}

function originReader(git: GitRunner): (checkout: string) => Promise<string | null> {
  return async (checkout) => {
    // Raw config, not `remote get-url`, so `insteadOf` rewrites do not change the identity.
    const remote = await git(checkout, ["config", "--get", "remote.origin.url"]);
    return remote.code === 0 ? remote.stdout.trim() || null : null;
  };
}

async function mainCheckoutOfMirroredChild(
  checkout: EntryCheckout,
): Promise<{ path: string; umbrella?: undefined } | { path: string; umbrella: string }> {
  const { path: child } = checkout;
  if (!checkout.umbrella) return { path: child };
  const umbrella = await canonical(checkout.umbrella);
  const layout = readGitLayout(child);
  if (layout?.kind === "linked" && path.basename(layout.commonDir) === ".git") {
    const main = path.dirname(layout.commonDir);
    const real = await canonical(path.dirname(main));
    const mirrored =
      path.basename(main) === path.basename(child) &&
      (await canonical(worktreePathFor(real, path.basename(umbrella)))) === umbrella;
    if (mirrored) return { path: main, umbrella: real };
  }
  return { path: child, umbrella };
}

interface Plan {
  repository: string;
  repositoryId: string;
  checkout: string;
  target: string;
  branch: string;
  source: BranchSource;
  base?: string;
  reuse: boolean;
  take?: boolean;
  umbrella?: string;
}

interface Target {
  id: string;
  repositories: readonly string[];
  /** The change the worktrees are for; its own Delivery Record then counts too. */
  change?: string;
}

async function recordTarget(companionPath: string, worksetId: string): Promise<Target | string[]> {
  const { worksets, problems } = await readWorksets(companionPath);
  const record = worksets.find((entry) => entry.id === worksetId);
  if (record) return record;
  return [
    `no valid Workset ${worksetId}`,
    `a Workset submitted to the inbox but not in this checkout needs \`${FRAMEWORK_NAME} artifact take "<change>"\` first, or pass --change <change>`,
    ...problems.map((problem) => `${problem.path}: ${problem.reason}`),
  ];
}

async function changeTypes(companionPath: string): Promise<SubmitType[]> {
  const { types } = await loadSubmitPaths(companionPath);
  return types.length > 0 ? types : [undefined];
}

async function locateOfType(
  companionPath: string,
  types: SubmitType[],
  name: string,
): Promise<(ChangeLocation & { type: SubmitType }) | null> {
  const found = await locateTypedChange({ companionPath, artifactTypes: types }, name);
  return found && "dir" in found ? found : null;
}

async function currentRepository(
  companionPath: string,
  git: GitRunner,
  cwd: string,
): Promise<string[]> {
  const current = await findRepoLocalLinkTo(cwd, companionPath);
  if (!current) return [];
  const checkouts = await linkedCheckoutsOf(current, originReader(git), originReader(git));
  const identities = checkouts.flatMap((entry) =>
    entry.remote ? [repositoryPath(entry.remote)] : [],
  );
  return identities.length === 1 ? identities : [];
}

async function changeTarget(
  companionPath: string,
  change: string,
  git: GitRunner,
  cwd: string,
): Promise<Target | string[]> {
  let types: SubmitType[];
  try {
    types = await changeTypes(companionPath);
  } catch (error) {
    return [errorMessage(error)];
  }
  const location = await locateOfType(companionPath, types, change);
  if (!location || location.archived) return [`no active change ${change}`];
  const { type } = location;
  if (type?.deliveryNone) {
    return [
      `${change} is a ${type.name} change, which touches no Working Repository, so it needs no worktree`,
    ];
  }
  const resolution = await resolveWorksetOf(companionPath, change);
  if (resolution.id === null) return resolution.diagnostics;
  if (!resolution.implicit) {
    const record = await findWorkset(companionPath, resolution.id);
    return record ?? [`no valid Workset ${resolution.id}`];
  }
  const scoped = await scopedRepositories(location.dir);
  if (scoped.length > 0) return { id: resolution.id, repositories: scoped };
  if (!type) return [`change ${change} names no repository in its scopes`];
  const repositories = await currentRepository(companionPath, git, cwd);
  if (repositories.length === 0) {
    return [
      `${type.name} change ${change} names no repository in its scopes; run the command in the Working Repository it changes`,
    ];
  }
  return { id: resolution.id, repositories };
}

type ProtectedPatterns = readonly string[];

type PlanOptions = Pick<CreateWorktreesOptions, "ticket" | "kind" | "takeBranch"> & {
  protectedPatterns?: ProtectedPatterns;
};

async function planWorktrees(
  companionPath: string,
  target: Target,
  git: GitRunner,
  cwd: string,
  options: Pick<CreateWorktreesOptions, "ticket" | "kind" | "takeBranch">,
): Promise<{ plans: Plan[]; mirror?: Mirror; diagnostics: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const index = await linkedIndex(companionPath, git, cwd);
  const protection = options.takeBranch
    ? configuredProtection(
        (await readCompanionConfig(companionPath)).capabilities ?? [],
        readWorkflow(companionPath),
      )
    : null;
  if (protection?.diagnostic) warnings.push(protection.diagnostic);
  const planOptions: PlanOptions = protection
    ? { ...options, protectedPatterns: protection.patterns }
    : options;
  const located = await Promise.all(
    target.repositories.map((repository) =>
      locateRepository(companionPath, target, repository, git, index, warnings, planOptions),
    ),
  );
  const settled = options.kind
    ? located
    : await withOneKind(companionPath, target.id, located, warnings);
  const checked = await Promise.all(
    settled.map((entry) =>
      Array.isArray(entry) ? entry : planRepository(target.id, entry, git, warnings, planOptions),
    ),
  );
  const plans = checked.filter((entry): entry is Plan => !Array.isArray(entry));
  const diagnostics = checked.flatMap((entry) => (Array.isArray(entry) ? entry : []));
  const mirror = await planMirror(companionPath, target.id, plans);
  if (Array.isArray(mirror)) return { plans, diagnostics: [...diagnostics, ...mirror], warnings };
  return { plans, ...(mirror ? { mirror } : {}), diagnostics, warnings };
}

interface Mirror {
  umbrella: string;
  repositoryId: string;
  folder: string;
  reuse: boolean;
}

async function planMirror(
  companionPath: string,
  worksetId: string,
  plans: readonly Plan[],
): Promise<Mirror | string[] | undefined> {
  const children = plans.filter((plan) => plan.umbrella);
  const umbrellas = [...new Set(children.map((plan) => plan.umbrella!))];
  if (umbrellas.length === 0) return undefined;
  if (umbrellas.length > 1) {
    return [
      `the Workset spans the Umbrella Repositories ${umbrellas.join(", ")}; a mirrored worktree serves one`,
    ];
  }
  const umbrella = umbrellas[0]!;
  const repositoryId = children[0]!.repositoryId;
  const folder = await canonical(worktreePathFor(umbrella, worksetId));
  if (await isMirrorOf(folder, companionPath, repositoryId)) {
    return { umbrella, repositoryId, folder, reuse: true };
  }
  if (await exists(repoLocalRegistryPath(folder))) {
    return [`${folder} exists and is not the mirrored worktree of ${umbrella}`];
  }
  if (await holdsOnlyMirrorLeftovers(folder, children)) {
    return { umbrella, repositoryId, folder, reuse: false };
  }
  return [`${folder} exists and is not the mirrored worktree of ${umbrella}`];
}

async function holdsOnlyMirrorLeftovers(
  folder: string,
  children: readonly Plan[],
): Promise<boolean> {
  const listed = await fs.readdir(folder).catch(() => []);
  const material = mirrorMaterial();
  const reused = new Set(
    children.filter((plan) => plan.reuse).map((plan) => path.basename(plan.target)),
  );
  return listed.every((name) => material.has(name) || reused.has(name));
}

async function isMirrorOf(
  folder: string,
  companionPath: string,
  repositoryId: string,
): Promise<boolean> {
  const link = await findRepoLocalLinkTo(folder, companionPath);
  return link !== null && link.id === repositoryId && (await canonical(link.path)) === folder;
}

type BranchResolution = Awaited<ReturnType<typeof resolveDeliveryBranch>>;

interface LocatedRepository {
  repository: string;
  linked: LinkedCheckout;
  checkout: DeliveryCheckout;
  resolution: BranchResolution;
  resolve(siblingKind: string): Promise<BranchResolution>;
}

async function withOneKind(
  companionPath: string,
  worksetId: string,
  located: readonly (LocatedRepository | string[])[],
  warnings: string[],
): Promise<(LocatedRepository | string[])[]> {
  if (located.length < 2) return [...located];
  const { template, kinds } = await companionBranchTemplate(companionPath);
  const kindOf = ({ resolution: { branch } }: LocatedRepository) =>
    branch === null
      ? null
      : (matchBranchTemplate(template, branch, worksetId, kinds)?.kind ?? null);
  const kindsOf = (entries: readonly LocatedRepository[]) => [
    ...new Set(entries.map(kindOf).filter((kind) => kind !== null)),
  ];
  const found = located.filter((entry): entry is LocatedRepository => !Array.isArray(entry));
  const isNew = (entry: LocatedRepository) => entry.resolution.source === "new";
  if (!found.some(isNew)) return [...located];
  const isOpen = (entry: LocatedRepository) =>
    isNew(entry) && entry.resolution.keptKind === undefined;
  const existing = kindsOf(found.filter((entry) => !isOpen(entry)));
  const settled =
    existing.length === 1
      ? await Promise.all(
          located.map(async (entry) =>
            Array.isArray(entry) || !isOpen(entry)
              ? entry
              : { ...entry, resolution: await entry.resolve(existing[0]!) },
          ),
        )
      : [...located];
  const kinded = settled.filter(
    (entry): entry is LocatedRepository => !Array.isArray(entry) && kindOf(entry) !== null,
  );
  if (kindsOf(kinded).length > 1) {
    const listed = kinded.map((entry) => `${entry.repository}: ${entry.resolution.branch}`);
    warnings.push(`Workset ${worksetId}'s branches have different kinds (${listed.join(", ")}).`);
  }
  return settled;
}

async function locateRepository(
  companionPath: string,
  { id: worksetId, change }: Target,
  repository: string,
  git: GitRunner,
  index: LinkedIndex,
  warnings: string[],
  { ticket, kind }: PlanOptions,
): Promise<LocatedRepository | string[]> {
  const { linked, missing } = linkedCheckout(index, repository);
  if (!linked) {
    const workset = await resolveWorksetBranch(companionPath, worksetId, repository);
    if (workset.id === null) return workset.diagnostics.map((line) => `${repository}: ${line}`);
    const why = [
      ...missing.map((entry) => `registered path ${entry} does not exist`),
      ...new Set(
        index.checkouts
          .filter(({ identity }) => identity === null)
          .map(
            (entry) =>
              `linked repository ${entry.linked.path} has no origin remote and may be ${repository}`,
          ),
      ),
    ].join("; ");
    return [
      `${repository}: not linked to ${companionPath} on this machine${why ? ` (${why})` : ""}`,
    ];
  }
  const fetched = await fetchOrigin(git, linked.path);
  if (fetched.code !== 0) {
    warnings.push(
      `${repository}: fetching origin failed, using local refs: ${fetched.stderr.trim()}`,
    );
  }
  const checkout = deliveryCheckout(linked.path, (args, { input, timeoutMs }) =>
    git(linked.path, [...args], {
      env: { GIT_NO_LAZY_FETCH: "1" },
      ...(input !== undefined ? { input } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
  );
  const resolve = (siblingKind?: string) =>
    resolveDeliveryBranch(
      checkout,
      { companionPath, repository, ...(change === undefined ? { worksetId } : { change }) },
      {
        ...(ticket ? { ticket } : {}),
        ...(kind ? { kind } : {}),
        ...(siblingKind ? { siblingKind } : {}),
      },
    );
  return { repository, linked, checkout, resolution: await resolve(), resolve };
}

async function planRepository(
  worksetId: string,
  { repository, linked, checkout, resolution }: LocatedRepository,
  git: GitRunner,
  warnings: string[],
  { takeBranch, protectedPatterns }: PlanOptions,
): Promise<Plan | string[]> {
  const { templateDiagnostic } = resolution;
  if (templateDiagnostic && !warnings.includes(templateDiagnostic)) {
    warnings.unshift(templateDiagnostic);
  }
  const { branch, source } = resolution;
  if (branch === null || source === null) {
    return resolution.diagnostics.map((line) => `${repository}: ${line}`);
  }
  warnings.push(...resolution.diagnostics.map((line) => `${repository}: ${line}`));
  const entries = await listWorktrees(git, linked.path);
  const main = entries?.[0];
  if (!main) return [`${repository}: cannot list the worktrees of ${linked.path}`];
  const target = await canonical(
    linked.umbrella
      ? path.join(worktreePathFor(linked.umbrella, worksetId), path.basename(linked.path))
      : worktreePathFor(main.path, worksetId),
  );
  const atTarget = entries.find((entry) => entry.path === target);
  const prunable = entries.find(
    (entry) => entry.prunable && (entry.path === target || entry.branch === branch),
  );
  if (prunable) {
    return [
      `${repository}: ${prunable.path} is a stale worktree entry (${prunable.prunable}); remove any folder left there, run \`git worktree prune\` in ${main.path}, then retry`,
    ];
  }
  const plan = {
    repository,
    repositoryId: linked.id,
    checkout: main.path,
    branch,
    source,
    ...(linked.umbrella ? { umbrella: linked.umbrella } : {}),
  };
  const inherited = resolution.inheritedFrom.join(", ");
  const holder = branchHolder(entries, branch, target, main.path, {
    atTarget: atTarget !== undefined,
    inherited: inherited !== "",
    takeBranch: Boolean(takeBranch),
  });
  if (holder.kind === "inherited") {
    if (holder.path === main.path) {
      return [
        `${repository}: ${branch}, inherited from ${inherited}, is checked out in ${main.path}; work there or switch it to another branch`,
      ];
    }
    warnings.push(
      `${repository}: ${branch} is inherited from ${inherited}; reusing its worktree at ${holder.path}`,
    );
    return { ...plan, target: holder.path, reuse: true };
  }
  const reuse = atTarget?.branch === branch;
  if (!reuse && (atTarget || (await exists(target)))) {
    return [`${repository}: ${target} exists and is not a worktree of ${repository} on ${branch}`];
  }
  if (holder.kind === "take") {
    const refusal = await takeRefusal(git, main.path, branch, checkout, protectedPatterns ?? []);
    if (refusal) return [`${repository}: ${refusal}`];
    return { ...plan, target, reuse: false, take: true };
  }
  if (holder.kind === "elsewhere") {
    return [`${repository}: ${branch} is already checked out at ${holder.path}`];
  }
  return {
    ...plan,
    target,
    base: source === "new" ? await newBranchBase(checkout.hasRef) : undefined,
    reuse,
  };
}

type BranchHolder =
  | { kind: "none" }
  | { kind: "take" }
  | { kind: "inherited"; path: string }
  | { kind: "elsewhere"; path: string };

function branchHolder(
  entries: readonly WorktreeEntry[],
  branch: string,
  target: string,
  main: string,
  {
    atTarget,
    inherited,
    takeBranch,
  }: { atTarget: boolean; inherited: boolean; takeBranch: boolean },
): BranchHolder {
  const elsewhere = entries.find((entry) => entry.branch === branch && entry.path !== target);
  if (!elsewhere) return { kind: "none" };
  const take = takeBranch && elsewhere.path === main;
  if (inherited && !atTarget && !take) return { kind: "inherited", path: elsewhere.path };
  return take ? { kind: "take" } : { kind: "elsewhere", path: elsewhere.path };
}

async function takeRefusal(
  git: GitRunner,
  main: string,
  branch: string,
  checkout: { defaultBranch(): Promise<string> },
  patterns: ProtectedPatterns,
): Promise<string | null> {
  const protection = classifyBranch(branch, {
    defaultBranch: await checkout.defaultBranch(),
    patterns,
  });
  if (protection.protected) {
    return `--take-branch does not take the protected branch ${branch} out of ${main}`;
  }
  return trackedChangesRefusal(git, main);
}

async function trackedChangesRefusal(git: GitRunner, main: string): Promise<string | null> {
  const status = await git(main, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (status.code !== 0) return `cannot read the status of ${main}: ${status.stderr.trim()}`;
  // `XY path\0`; a rename or copy, in either column, adds its source as the next field,
  // which is skipped.
  const fields = status.stdout.split("\0");
  const changed: string[] = [];
  for (let at = 0; at < fields.length; at++) {
    const field = fields[at]!;
    if (field.length <= 3) continue;
    changed.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2))) at++;
  }
  if (changed.length > 0) {
    return `${main} has uncommitted changes to tracked files (${changed.join(", ")}); commit or stash them, then retry --take-branch`;
  }
  return null;
}

async function addWorktree(git: GitRunner, plan: Plan): Promise<string | null> {
  const result = await git(plan.checkout, worktreeAddArgs(plan, plan.target, plan.base));
  return result.code === 0 ? null : `creating the worktree failed: ${result.stderr.trim()}`;
}

async function takeIntoWorktree(
  git: GitRunner,
  plan: Plan,
  warnings: string[],
): Promise<string | null> {
  const changed = await trackedChangesRefusal(git, plan.checkout);
  if (changed) return changed;
  const detached = await git(plan.checkout, ["switch", "--detach"]);
  if (detached.code !== 0) return `detaching ${plan.checkout} failed: ${detached.stderr.trim()}`;
  const failure = await addWorktree(git, plan);
  if (!failure) {
    warnings.push(
      `${plan.repository}: ${plan.checkout} is now on a detached HEAD; ${plan.branch} moved to ${plan.target}`,
    );
    return null;
  }
  return rollbackTake(git, plan, failure);
}

async function rollbackTake(git: GitRunner, plan: Plan, failure: string): Promise<string> {
  const removed = await git(plan.checkout, ["worktree", "remove", "--force", plan.target]);
  await git(plan.checkout, ["worktree", "prune"]);
  const restored = await git(plan.checkout, ["switch", plan.branch]);
  if (restored.code === 0) return failure;
  const kept =
    removed.code === 0 ? "" : `; removing ${plan.target} failed: ${removed.stderr.trim()}`;
  return `${failure}${kept}; switching ${plan.checkout} back to ${plan.branch} failed: ${restored.stderr.trim()}`;
}

async function wrappedRuntimes(checkout: string, deps: WorktreeDeps): Promise<WrapRuntime[]> {
  const state = await (deps.readWrapState ?? readWrapState)(checkout);
  return WRAP_RUNTIMES.filter((runtime) => state.runtimes.has(runtime));
}

async function wrapWorktree(
  companionPath: string,
  checkout: string,
  repository: LinkedRepository,
  deps: WorktreeDeps,
): Promise<WrapOutcome> {
  let runtimes: WrapRuntime[];
  try {
    runtimes = await wrappedRuntimes(checkout, deps);
  } catch (error) {
    return {
      runtimes: [],
      outcome: "failed",
      reason: `cannot read the wrap of ${checkout}: ${errorMessage(error)}`,
    };
  }
  if (runtimes.length === 0) {
    return { runtimes, outcome: "skipped", reason: "main checkout not wrapped" };
  }
  let failure: string | null;
  try {
    failure = await (deps.wrap ?? runWrap)(companionPath, repository, runtimes);
  } catch (error) {
    failure = errorMessage(error);
  }
  return failure ? { runtimes, outcome: "failed", reason: failure } : { runtimes, outcome: "ok" };
}

async function installCommand(worktree: string): Promise<string[] | null> {
  for (const [lockfile, command] of LOCKFILES) {
    if (await exists(path.join(worktree, lockfile))) return command;
  }
  return null;
}

async function missingEnvFiles(
  git: GitRunner,
  checkout: string,
  worktree: string,
): Promise<string[]> {
  const listed = await git(checkout, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  ]);
  if (listed.code !== 0) return [];
  const candidates = listed.stdout
    .split("\0")
    .filter(
      (entry) =>
        entry &&
        !entry.endsWith("/") &&
        !isUnderNodeModules(entry) &&
        ENV_NAME.test(path.posix.basename(entry)) &&
        !ENV_EXAMPLE.test(entry),
    );
  const missing = await Promise.all(
    candidates.map(async (entry) => ((await exists(path.join(worktree, entry))) ? null : entry)),
  );
  return missing.filter((entry): entry is string => entry !== null).toSorted();
}

export interface CreateWorktreesOptions {
  install: boolean;
  /**
   * Names a new Delivery Branch by the template (default `workset/<TICKET>-<id>`); an existing
   * or recorded one wins.
   */
  ticket?: string;
  /**
   * Fills the template's `{kind}`: only existing branches under this kind are used, else a new one
   * is named with it, unless only a branch under another kind exists; a recorded or inherited
   * branch still wins.
   */
  kind?: string;
  /** Pass the installer's output through; false discards it, as `--json` needs. */
  streamInstall: boolean;
  /**
   * Take a resolved, unprotected branch, inherited ones included, out of a main checkout
   * without tracked changes: detach that checkout, then add the worktree on the branch.
   */
  takeBranch?: boolean;
}

/**
 * Creates or reuses the Workset's worktree in each of its Working Repositories. Checks
 * everything first and creates nothing when a check fails; a later failure is reported
 * for its repository and keeps the worktrees already made.
 */
export async function createWorksetWorktrees(
  companionPath: string,
  worksetId: string,
  options: CreateWorktreesOptions,
  deps: WorktreeDeps = {},
): Promise<WorktreeResult> {
  const target = await recordTarget(companionPath, worksetId);
  return createTargetWorktrees(companionPath, worksetId, target, options, deps);
}

/**
 * As `createWorksetWorktrees`, for the Workset the change resolves to, implicit ones
 * included; writes no Workset record.
 */
export async function createChangeWorktrees(
  companionPath: string,
  change: string,
  options: CreateWorktreesOptions,
  deps: WorktreeDeps = {},
): Promise<WorktreeResult> {
  const target = await changeTarget(
    companionPath,
    change,
    deps.git ?? runGit,
    (deps.cwd ?? process.cwd)(),
  );
  return createTargetWorktrees(
    companionPath,
    change,
    Array.isArray(target) ? target : { id: target.id, repositories: target.repositories, change },
    options,
    deps,
  );
}

async function createTargetWorktrees(
  companionPath: string,
  fallbackId: string,
  target: Target | string[],
  options: CreateWorktreesOptions,
  deps: WorktreeDeps,
): Promise<WorktreeResult> {
  if (Array.isArray(target)) {
    return { workset: fallbackId, ok: false, repositories: [], diagnostics: target, warnings: [] };
  }
  const worksetId = target.id;
  const git = deps.git ?? runGit;
  const cwd = (deps.cwd ?? process.cwd)();
  const { plans, mirror, diagnostics, warnings } = await planWorktrees(
    companionPath,
    target,
    git,
    cwd,
    options,
  );
  if (diagnostics.length > 0) {
    return { workset: worksetId, ok: false, repositories: [], diagnostics, warnings };
  }
  const repositories: WorktreeRepositoryResult[] = [];
  for (const plan of plans) {
    const result = await realize(companionPath, plan, options, git, deps, warnings);
    repositories.push(result);
  }
  const held = plans.flatMap((plan, at) =>
    plan.umbrella && repositories[at]!.install.reason !== NOT_CREATED ? [plan.repository] : [],
  );
  const umbrella =
    mirror && held.length > 0
      ? await realizeMirror(companionPath, mirror, held, deps, warnings)
      : undefined;
  return {
    workset: worksetId,
    ok: repositories.every((entry) => !entry.error) && !umbrella?.error,
    repositories,
    ...(umbrella ? { umbrella } : {}),
    diagnostics,
    warnings,
  };
}

async function realizeMirror(
  companionPath: string,
  mirror: Mirror,
  repositories: string[],
  deps: WorktreeDeps,
  warnings: string[],
): Promise<UmbrellaWorktreeResult> {
  const { wrap, error, warning } = await linkAndWrap(
    companionPath,
    { id: mirror.repositoryId, path: mirror.folder },
    mirror.umbrella,
    mirror.reuse,
    deps,
  );
  if (warning) warnings.push(`${mirror.folder}: ${warning}`);
  return {
    path: mirror.umbrella,
    worktree: mirror.folder,
    action: mirror.reuse ? "reused" : "created",
    repositories,
    wrap,
    ...(error ? { error } : {}),
  };
}

async function linkAndWrap(
  companionPath: string,
  repository: LinkedRepository,
  wrappedFrom: string,
  reuse: boolean,
  deps: WorktreeDeps,
): Promise<{ wrap: WrapOutcome; error?: string; warning?: string }> {
  try {
    await (deps.writeLink ?? writeRepoLocalRegistryEntry)(
      repository.path,
      companionPath,
      repository,
      "existing",
    );
  } catch (error) {
    return {
      wrap: { runtimes: [], outcome: "skipped", reason: "worktree not linked" },
      error: `linking the worktree failed: ${errorMessage(error)}`,
    };
  }
  const wrap = await wrapWorktree(companionPath, wrappedFrom, repository, deps);
  if (wrap.outcome !== "failed") return { wrap };
  const message = `wrapping the worktree failed: ${wrap.reason}`;
  if (reuse && (await stillWrapped(repository.path, wrap.runtimes, deps))) {
    return { wrap, warning: `${message}; its earlier wrap stays` };
  }
  return { wrap, error: message };
}

async function realize(
  companionPath: string,
  plan: Plan,
  options: CreateWorktreesOptions,
  git: GitRunner,
  deps: WorktreeDeps,
  warnings: string[],
): Promise<WorktreeRepositoryResult> {
  const result: WorktreeRepositoryResult = {
    repository: plan.repository,
    checkout: plan.checkout,
    path: plan.target,
    branch: plan.branch,
    action: plan.reuse ? "reused" : "created",
    install: { command: null, outcome: "skipped" },
    wrap: { runtimes: [], outcome: "skipped" },
    include: { sources: [], copied: [], failed: [] },
    missingEnv: [],
  };
  if (!plan.reuse) {
    const failure = plan.take
      ? await takeIntoWorktree(git, plan, warnings)
      : await addWorktree(git, plan);
    if (failure) {
      return {
        ...result,
        install: { ...result.install, reason: NOT_CREATED },
        wrap: { ...result.wrap, reason: NOT_CREATED },
        error: failure,
      };
    }
  }
  if (plan.umbrella) {
    result.wrap.reason = "served by the mirrored worktree";
  } else {
    const linked = await linkAndWrap(
      companionPath,
      { id: plan.repositoryId, path: plan.target },
      plan.checkout,
      plan.reuse,
      deps,
    );
    result.wrap = linked.wrap;
    if (linked.error) result.error = linked.error;
    if (linked.warning) warnings.push(`${plan.repository}: ${linked.warning}`);
  }
  const selection = await selectIncludedFiles(git, plan.checkout);
  for (const warning of selection.warnings) warnings.push(`${plan.repository}: ${warning}`);
  result.include = await copyIncludedFiles(plan.checkout, plan.target, selection);
  if (result.include.failed.length > 0) {
    result.error ??= `copying ${result.include.failed.map((entry) => entry.path).join(", ")} failed`;
  }
  const command = await installCommand(plan.target);
  result.install.command = command ? command.join(" ") : null;
  if (plan.reuse) result.install.reason = "reused worktree";
  else if (!options.install) result.install.reason = "--no-install";
  else if (!command) result.install.reason = "no lockfile";
  else {
    const ok = await (deps.install ?? runInstall)(plan.target, command, options.streamInstall);
    result.install.outcome = ok ? "ok" : "failed";
    if (!ok) result.error ??= `${command.join(" ")} failed`;
  }
  result.missingEnv = await missingEnvFiles(git, plan.checkout, plan.target);
  return result;
}

async function stillWrapped(
  worktree: string,
  runtimes: readonly WrapRuntime[],
  deps: WorktreeDeps,
): Promise<boolean> {
  try {
    const own = await wrappedRuntimes(worktree, deps);
    return runtimes.every((runtime) => own.includes(runtime));
  } catch {
    return false;
  }
}

async function holds(worktree: string, cwd: string): Promise<boolean> {
  return isWithin(await canonical(cwd), worktree);
}

async function keepReason(
  git: GitRunner,
  listed: WorktreeEntry,
  cwd: string,
): Promise<string | null> {
  if (listed.locked) return "locked";
  if (listed.prunable)
    return `stale worktree entry (${listed.prunable}); run \`git worktree prune\``;
  const worktree = listed.path;
  if (await holds(worktree, cwd)) return "in use (current directory)";
  const status = await git(worktree, ["status", "--porcelain"]);
  if (status.code !== 0) return `cannot read its status: ${status.stderr.trim()}`;
  if (status.stdout.trim()) return "uncommitted changes or untracked files";
  const unpushed = await git(worktree, ["log", "--oneline", "HEAD", "--not", "--remotes"]);
  if (unpushed.code !== 0) return `cannot read its commits: ${unpushed.stderr.trim()}`;
  if (unpushed.stdout.trim()) return "commits on no remote";
  return null;
}

async function localChange(
  companionPath: string,
  types: SubmitType[],
  change: string,
): Promise<ChangeLocation | null> {
  const found = await locateOfType(companionPath, types, change);
  if (found) return found;
  const undatedName = changeNameOf(change);
  return undatedName === change ? null : await locateOfType(companionPath, types, undatedName);
}

async function recordedBranches(
  companionPath: string,
  { changes, records }: PruneTarget,
  warnings: string[],
): Promise<Map<string, Set<string>>> {
  const byRepository = new Map<string, Set<string>>();
  let types: SubmitType[] | undefined;
  for (const change of changes) {
    let record = records?.get(change) ?? null;
    if (!record) {
      types ??= await changeTypes(companionPath).catch((error: unknown) => {
        warnings.push(
          `the companion's workflow is invalid, so only OpenSpec changes are read: ${errorMessage(error)}`,
        );
        return [undefined];
      });
      const location = await localChange(companionPath, types, change);
      try {
        record = location ? await readDeliveryRecord(location.dir) : null;
      } catch (error) {
        warnings.push(`${change}: cannot read its Delivery Record: ${errorMessage(error)}`);
        continue;
      }
    }
    if (!record) {
      warnings.push(`${change}: no Delivery Record found, its worktrees were not cleaned up`);
      continue;
    }
    for (const delivery of record.deliveries) {
      if (!delivery.branch || delivery.notApplicable) continue;
      const branches = byRepository.get(delivery.repository) ?? new Set<string>();
      branches.add(delivery.branch);
      byRepository.set(delivery.repository, branches);
    }
  }
  return byRepository;
}

async function pruneRepository(
  companionPath: string,
  worksetId: string,
  repository: string,
  branches: ReadonlySet<string>,
  index: LinkedIndex,
  git: GitRunner,
  deps: WorktreeDeps,
  result: PruneResult,
  areas: Set<string>,
): Promise<UmbrellaChildCheckout | undefined> {
  const { linked } = linkedCheckout(index, repository);
  if (!linked) return undefined;
  const entries = await listWorktrees(git, linked.path);
  const main = entries?.[0];
  if (!main) {
    result.warnings.push(`${repository}: cannot list the worktrees of ${linked.path}`);
    return linked.umbrella ? linked : undefined;
  }
  const candidates = entries
    .slice(1)
    .filter((entry) => entry.branch !== null && branches.has(entry.branch));
  const commonDir = readGitLayout(main.path)?.commonDir;
  const area = commonDir ? trashArea(commonDir) : null;
  for (const listed of candidates) {
    await pruneWorktree(
      companionPath,
      { worksetId, repository, main: main.path, linked, listed, area },
      git,
      deps,
      result,
    );
  }
  if (area) areas.add(area);
  return linked.umbrella ? linked : undefined;
}

interface PruneCandidate {
  worksetId: string;
  repository: string;
  main: string;
  linked: LinkedCheckout;
  listed: WorktreeEntry;
  area: string | null;
}

const GITLINK_STAGE_ENTRY = /^160000 /m;

async function adminPointsBack(gitDir: string, target: string): Promise<boolean> {
  return fs
    .readFile(path.join(gitDir, "gitdir"), "utf8")
    .then((text) => realPath(text.trim()) === realPath(path.join(target, ".git")))
    .catch(() => false);
}

async function hasSubmoduleModules(gitDir: string): Promise<boolean> {
  return fs
    .stat(path.join(gitDir, "modules"))
    .then(() => true)
    .catch(() => false);
}

async function moveAside(
  git: GitRunner,
  area: string,
  target: string,
  deps: WorktreeDeps,
): Promise<"moved" | "not-moved" | string> {
  const layout = readGitLayout(target);
  if (layout?.kind !== "linked" || realPath(layout.commonDir) !== path.dirname(area)) {
    return "not-moved";
  }
  if (!(await adminPointsBack(layout.gitDir, target))) return "not-moved";
  if (await hasSubmoduleModules(layout.gitDir)) return "not-moved";
  const staged = await git(target, ["ls-files", "--stage"]);
  if (staged.code !== 0 || GITLINK_STAGE_ENTRY.test(staged.stdout)) return "not-moved";
  const movedAdmin = await moveToTrash(area, layout.gitDir, deps.rename);
  if (!movedAdmin) return "not-moved";
  if (await moveToTrash(area, target, deps.rename)) return "moved";
  const restored = await (deps.rename ?? fs.rename)(movedAdmin, layout.gitDir).then(
    () => true,
    () => false,
  );
  return restored
    ? "not-moved"
    : "Git no longer lists it, but its folder stays: delete the folder by hand";
}

async function pruneWorktree(
  companionPath: string,
  candidate: PruneCandidate,
  git: GitRunner,
  deps: WorktreeDeps,
  result: PruneResult,
): Promise<void> {
  const { worksetId, repository, main, linked, listed, area } = candidate;
  const target = listed.path;
  const entry = { workset: worksetId, repository, path: target };
  const cwd = (deps.cwd ?? process.cwd)();
  const reason = await keepReason(git, listed, cwd);
  if (reason) {
    result.kept.push({ ...entry, reason });
    return;
  }
  const inMirror =
    linked.umbrella !== undefined &&
    path.dirname(target) === (await canonical(worktreePathFor(linked.umbrella, worksetId)));
  if (!inMirror) {
    // Unwrap first: machine-local state keyed by its path (Claude local-scope MCP) must not outlive it.
    try {
      await (deps.unwrap ?? cleanupWorkingRepository)(target, [companionPath]);
    } catch (error) {
      result.kept.push({ ...entry, reason: `removing its wrap failed: ${errorMessage(error)}` });
      return;
    }
  }
  const movable = area !== null && (deps.platform ?? process.platform) !== "win32";
  const moved = movable ? await moveAside(git, area, target, deps) : "not-moved";
  if (moved === "moved") {
    result.removed.push(entry);
    return;
  }
  if (moved !== "not-moved") {
    result.kept.push({ ...entry, reason: moved });
    return;
  }
  const removed = await git(main, ["worktree", "remove", target]);
  if (removed.code === 0) {
    result.removed.push(entry);
    return;
  }
  const refused = removed.stderr.trim() || "git refused";
  if (inMirror) {
    result.kept.push({ ...entry, reason: refused });
    return;
  }
  if (linked.umbrella) {
    result.kept.push({
      ...entry,
      reason: `${refused}; its wrap was removed, run \`${FRAMEWORK_NAME} wrap\` there`,
    });
    return;
  }
  const rewrap = await wrapWorktree(companionPath, main, { id: linked.id, path: target }, deps);
  result.kept.push({
    ...entry,
    reason:
      rewrap.outcome === "failed"
        ? `${refused}; re-wrapping it failed, run \`${FRAMEWORK_NAME} wrap\` there: ${rewrap.reason}`
        : refused,
  });
}

/**
 * Removes the worktrees of the given (Done) Worksets that are clean and fully pushed,
 * without `--force`, and never deletes a branch. A worktree belongs to a Workset when it is
 * a linked worktree with a Delivery Branch of the Workset's changes checked out, wherever
 * it lives. The main checkout and a worktree holding the working directory stay, as does
 * every other worktree. Each is unwrapped before removal.
 */
export async function pruneWorksetWorktrees(
  companionPath: string,
  done: readonly PruneTarget[],
  deps: WorktreeDeps = {},
): Promise<PruneResult> {
  const git = deps.git ?? runGit;
  const result: PruneResult = { removed: [], kept: [], warnings: [] };
  let index: LinkedIndex | undefined;
  const areas = new Set<string>();
  for (const workset of done) {
    const branches = await recordedBranches(companionPath, workset, result.warnings);
    if (branches.size === 0) continue;
    index ??= await linkedIndex(companionPath, git, (deps.cwd ?? process.cwd)());
    const repositoryIdByUmbrella = new Map<string, string>();
    for (const [repository, names] of branches) {
      const child = await pruneRepository(
        companionPath,
        workset.id,
        repository,
        names,
        index,
        git,
        deps,
        result,
        areas,
      );
      if (child) repositoryIdByUmbrella.set(child.umbrella, child.id);
    }
    for (const [umbrella, repositoryId] of repositoryIdByUmbrella) {
      await pruneMirror(
        companionPath,
        { worksetId: workset.id, umbrella, repositoryId },
        deps,
        result,
      );
    }
  }
  for (const area of areas) {
    if (!(await trashIsEmpty(area))) (deps.deleteInBackground ?? deleteInBackground)(area);
  }
  return result;
}

const OS_METADATA = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function mirrorMaterial(): Set<string> {
  return new Set([
    ...projectionEntries()
      .map((entry) => entry.path.split(/[\\/]/)[0]!)
      .filter((name) => name !== ".git" && name !== "~"),
    ...OS_METADATA,
  ]);
}

async function pruneMirror(
  companionPath: string,
  mirror: { worksetId: string; umbrella: string; repositoryId: string },
  deps: WorktreeDeps,
  result: PruneResult,
): Promise<void> {
  const { worksetId, umbrella, repositoryId } = mirror;
  const folder = await canonical(worktreePathFor(umbrella, worksetId));
  if (!(await isMirrorOf(folder, companionPath, repositoryId))) return;
  const umbrellas = (result.umbrellas ??= { removed: [], kept: [] });
  const entry = { workset: worksetId, umbrella, path: folder };
  const keep = (reason: string): void => void umbrellas.kept.push({ ...entry, reason });
  if (await holds(folder, (deps.cwd ?? process.cwd)())) return keep("in use (current directory)");
  const material = mirrorMaterial();
  const listed = await fs.readdir(folder).catch(() => null);
  if (listed === null) return keep("cannot list its entries");
  const others = listed.filter((name) => !material.has(name)).toSorted();
  if (others.length > 0) return keep(`still holds ${others.join(", ")}`);
  try {
    await (deps.unwrap ?? cleanupWorkingRepository)(folder, [companionPath]);
  } catch (error) {
    return keep(`removing its wrap failed: ${errorMessage(error)}`);
  }
  await Promise.all(
    listed
      .filter((name) => OS_METADATA.has(name))
      .map((name) => fs.rm(path.join(folder, name), { force: true }).catch(() => undefined)),
  );
  try {
    await fs.rmdir(folder);
  } catch (error) {
    const left = await fs.readdir(folder).catch(() => []);
    const refused =
      left.length > 0
        ? `unwrapping left ${left.toSorted().join(", ")}`
        : `removing it failed: ${errorMessage(error)}`;
    const restored = await linkAndWrap(
      companionPath,
      { id: repositoryId, path: folder },
      umbrella,
      false,
      deps,
    );
    const failure = restored.error ?? restored.warning;
    return keep(
      failure
        ? `${refused}; restoring it failed, run \`${FRAMEWORK_NAME} wrap\` there: ${failure}`
        : refused,
    );
  }
  umbrellas.removed.push(entry);
  await fs.rmdir(path.dirname(folder)).catch(() => undefined);
}
