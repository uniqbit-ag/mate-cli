import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isChangeName } from "../../change-layout";
import { pathIsDirectory } from "../../fs-utils";
import type { RunOpenSpec } from "../../openspec-cli";
import { FRAMEWORK_NAME } from "../../../framework";
import {
  companionGit,
  describeGitFailure,
  LITERAL_PATHSPECS,
  nulPaths,
  type CompanionGit,
} from "../../../runtime/companion-git";
import { errorMessage } from "../../../runtime/error-message";
import { inboxText } from "../../../runtime/pending-records";
import { blobsAt, OWNER_FILE } from "../../../runtime/submitted-arrivals";
import { declaredDependencies } from "../overlap";
import { isCommitId, readDeliveryRecord } from "../record";
import {
  applyChain,
  describeFailure,
  failureRemedy,
  isChainFailure,
  shellQuote,
  type AppliedChain,
  type ChainFailure,
} from "./apply-chain";
import { recordDir, sourceDir, type ArtifactType } from "./artifact-type";
import {
  deltaBase,
  orderByDependencies,
  publishedAs,
  sourcePathOf,
  specBaseOnTip,
  submittedAt,
  type SubmittedChange,
} from "./pending";
import {
  anchorsAt,
  defaultRef,
  fetchPendingBranches,
  pendingRef,
  recordsAt,
  stagingRemote,
  type StagingRemote,
} from "./refs";
import { defaultArtifactType } from "./registry";
import { acceptsBlock } from "./submit";
import {
  assertNoLinkedContent,
  replaceFoldersFrom,
  stageIncludingIgnored,
  WITHOUT_HOOKS,
  withTemporaryWorktree,
} from "./worktree";

const PROJECTION_BUDGET_MS = 120_000;

export type ChainSource = "local" | "submitted";

export interface ProjectedFile {
  /** Companion-relative path, e.g. `openspec/specs/acme-auth/spec.md`. */
  path: string;
  /** Absolute path of the projected copy. */
  file: string;
  content: string;
}

export interface ProjectionResult {
  status: "ok" | "conflict" | "error";
  change: string;
  /** The `dependsOn` chain applied, in order; changes published already are left out. */
  chain: { name: string; source: ChainSource }[];
  /** Folder holding the projected files; null when nothing was projected. */
  dir: string | null;
  /** The derived files the chain changes, as they read once it is published. */
  files: ProjectedFile[];
  message: string;
}

export interface ProjectDeps {
  git?: (cwd: string) => CompanionGit;
  /** Fetch the default and pending branches first; otherwise the last fetched refs are read. */
  fetch?: boolean;
  runOpenSpec?: RunOpenSpec;
  artifactType?: ArtifactType;
  tmpRoot?: string;
  /** Parent of the folder the projected files are written to; the OS temp directory by default. */
  outRoot?: string;
}

const defaultGit = (cwd: string): CompanionGit =>
  companionGit(cwd, { prompt: "never", budgetMs: PROJECTION_BUDGET_MS });

export interface RunMember {
  name: string;
  source: ChainSource;
  dependsOn: string[];
  submitted?: SubmittedChange;
  /**
   * A blocked change submitted again: when submit accepts the block, the default tip is its base.
   * Set on a submitted copy only once submit is known to accept it.
   */
  rebased?: boolean;
}

/** Read from this checkout when `local` (its `dependsOn`) is set, else from `copy`. */
export function runMember(name: string, local: string[] | null, copy?: SubmittedChange): RunMember {
  return {
    name,
    source: local !== null ? "local" : "submitted",
    dependsOn: local ?? copy?.dependsOn ?? [],
    ...(copy ? { submitted: copy } : {}),
  };
}

function failed(change: string, status: "conflict" | "error", message: string): ProjectionResult {
  return { status, change, chain: [], dir: null, files: [], message };
}

export interface ChainContext {
  companionPath: string;
  type: ArtifactType;
  gitFor: (cwd: string) => CompanionGit;
  git: CompanionGit;
  remote: StagingRemote | null;
  /** The default branch, or `HEAD` without one. */
  baseRef: string;
  /** The changes on the pending branch, in submit order. */
  submitted: SubmittedChange[];
  /** Change names the default branch archived. */
  published: ReadonlySet<string>;
  /** Why the refs are the last fetched ones, as a message suffix; empty otherwise. */
  warning: string;
  fetchError?: string;
  tmpRoot?: string;
  /** The `dependsOn` of a change in this checkout; null when it has no folder here. */
  localDependencies: (change: string) => Promise<string[] | null>;
}

export async function chainContext(
  companionPath: string,
  deps: ProjectDeps = {},
): Promise<ChainContext> {
  const type = deps.artifactType ?? defaultArtifactType(deps.runOpenSpec);
  const gitFor = deps.git ?? defaultGit;
  const git = gitFor(companionPath);
  let remote: StagingRemote | null = await stagingRemote(git);
  let warning = "";
  let fetchError: string | undefined;
  if (remote && deps.fetch) {
    const fetched = await fetchPendingBranches(git, remote);
    if ("error" in fetched) {
      fetchError = fetched.error;
      warning = ` (${fetched.error}; read the last fetched state)`;
    } else remote = fetched;
  }
  const baseRef =
    remote &&
    (await git.run(["rev-parse", "--verify", "-q", `${defaultRef(remote)}^{commit}`])).status === 0
      ? defaultRef(remote)
      : "HEAD";
  const submitted = remote ? await submittedAt(git, pendingRef(remote), type, deps.tmpRoot) : [];
  const published = new Set((await anchorsAt(git, baseRef, type)).map((id) => type.recordName(id)));
  return {
    companionPath,
    type,
    gitFor,
    git,
    remote,
    baseRef,
    submitted,
    published,
    warning,
    ...(fetchError ? { fetchError } : {}),
    ...(deps.tmpRoot ? { tmpRoot: deps.tmpRoot } : {}),
    localDependencies: async (change) => {
      const dir = sourceDir(companionPath, type, change);
      return (await pathIsDirectory(dir)) ? declaredDependencies(dir) : null;
    },
  };
}

/**
 * - `missing`: a dependency is neither here, submitted nor published; nothing was applied
 * - `empty`: nothing to apply
 * - `conflict`: publication would refuse the run, for `failure`
 */
export type ChainRun<T> =
  | { status: "missing"; missing: string[] }
  | { status: "empty" }
  | {
      status: "conflict";
      chain: ProjectionResult["chain"];
      failure: ChainFailure;
      branch: string;
    }
  | {
      status: "ok";
      chain: ProjectionResult["chain"];
      value: T;
      /** Applied changes the default branch archived today already; see `replaceArchives`. */
      archivedToday: string[];
    };

/**
 * Applies, in a temporary worktree of the default branch and with publication's apply code, the
 * unpublished `dependsOn` chain `dependencies` reach, then `members` as publication orders a
 * group: `dependsOn` among them, then their given order. Neither `members` nor `exclude` join
 * the chain. A copy that equals its published archive is left out. `onApplied` reads the worktree
 * before it is removed. Commits and pushes nothing. With `replaceArchives`, an earlier archive of
 * an applied change does not refuse it, although publication does until the next day.
 */
export async function runChain<T>(
  context: ChainContext,
  input: {
    dependencies: readonly string[];
    members?: readonly RunMember[];
    exclude?: readonly string[];
    replaceArchives?: boolean;
  },
  onApplied: (dir: string, applied: AppliedChain) => Promise<T>,
): Promise<ChainRun<T>> {
  const { companionPath, type, gitFor, git, remote, baseRef } = context;
  const members = orderByDependencies(input.members ?? []);
  const exclude = new Set([...(input.exclude ?? []), ...members.map((member) => member.name)]);
  const { chain, missing } = await collectChain(
    exclude,
    input.dependencies,
    context.submitted,
    context.published,
    context.localDependencies,
  );
  if (missing.length > 0) return { status: "missing", missing };
  const ordered = orderByDependencies(chain);
  const staged = [...ordered, ...members];
  if (staged.length === 0) return { status: "empty" };

  return withTemporaryWorktree(
    companionPath,
    baseRef,
    async (dir): Promise<ChainRun<T>> => {
      const work = gitFor(dir);
      const start = (await work.run(["rev-parse", "HEAD"])).stdout.trim();
      const pending = remote ? pendingRef(remote) : null;
      const applying = await stageUnpublished(context, work, dir, start, staged);
      if (applying.length === 0) return { status: "empty" };
      const reported = ordered
        .filter((member) => applying.includes(member))
        .map((member) => ({ name: member.name, source: member.source }));
      const baseOf = async (member: RunMember): Promise<string | null> => {
        if (member.source === "submitted" && member.submitted && remote && pending) {
          return deltaBase(git, defaultRef(remote), pending, member.submitted, type);
        }
        const record = await readDeliveryRecord(sourceDir(dir, type, member.name)).catch(
          () => null,
        );
        const base = record?.specBase;
        if (!base || !isCommitId(base)) return null;
        return specBaseOnTip(work, base, start);
      };
      const bases = await Promise.all(
        applying.map(async (member) => {
          const base = await baseOf(member);
          const folder = sourcePathOf(type, member.name);
          const accepted =
            member.rebased === true &&
            (member.source === "submitted" ||
              (base !== null && (await acceptsBlock(type, work, "HEAD", folder, base, start))));
          return accepted ? null : base;
        }),
      );
      const replaced = input.replaceArchives
        ? await removeArchives(work, dir, start, type, applying)
        : new Set<string>();
      const applied = await applyChain({
        type,
        work,
        dir,
        members: applying.map((member, index) => ({
          name: member.name,
          base: bases[index] ?? null,
        })),
        ref: "HEAD",
        start,
      });
      if (isChainFailure(applied)) {
        const branch = remote?.defaultBranch ?? "the default branch";
        return { status: "conflict", chain: reported, failure: applied, branch };
      }
      const archivedToday = applied.records.filter((id) => replaced.has(id)).map(type.recordName);
      return {
        status: "ok",
        chain: reported,
        value: await onApplied(dir, applied),
        archivedToday,
      };
    },
    { git: gitFor, types: [type], ...(context.tmpRoot ? { tmpRoot: context.tmpRoot } : {}) },
  );
}

async function removeArchives(
  work: CompanionGit,
  dir: string,
  start: string,
  type: ArtifactType,
  applying: readonly RunMember[],
): Promise<Set<string>> {
  if (type.archiveRoot === undefined) return new Set();
  const names = new Set(applying.map((member) => member.name));
  const ids = (await anchorsAt(work, start, type)).filter((id) => names.has(type.recordName(id)));
  await Promise.all(
    ids.map((id) => fs.rm(recordDir(dir, type, id)!, { recursive: true, force: true })),
  );
  return new Set(ids);
}

async function stageUnpublished(
  context: ChainContext,
  work: CompanionGit,
  dir: string,
  start: string,
  staged: readonly RunMember[],
): Promise<RunMember[]> {
  const { companionPath, type, git, remote } = context;
  const pending = remote ? pendingRef(remote) : null;
  await stageChain(git, work, companionPath, dir, type, staged, pending);
  await commitScaffoldForStaleCheck(work);
  await assertNoLinkedContent(work, "HEAD", [type], "the projected chain");
  const records = await recordsAt(work, start, type);
  const archivedAs = await Promise.all(
    staged.map((member) => {
      const ref = member.source === "submitted" && pending ? pending : "HEAD";
      return publishedAs(work, start, ref, type, member.name, records);
    }),
  );
  return staged.filter((_, index) => archivedAs[index] === null);
}

/** `members` without the copies that equal their published archive. */
export async function unpublishedMembers(
  context: ChainContext,
  members: readonly RunMember[],
): Promise<RunMember[]> {
  const { companionPath, type, gitFor, baseRef, published } = context;
  const archived = members.filter((member) => published.has(member.name));
  if (archived.length === 0) return [...members];
  const changed = await withTemporaryWorktree(
    companionPath,
    baseRef,
    async (dir) => {
      const work = gitFor(dir);
      const start = (await work.run(["rev-parse", "HEAD"])).stdout.trim();
      return stageUnpublished(context, work, dir, start, archived);
    },
    { git: gitFor, types: [type], ...(context.tmpRoot ? { tmpRoot: context.tmpRoot } : {}) },
  );
  return members.filter((member) => !archived.includes(member) || changed.includes(member));
}

/**
 * The canonical files as they will read once change `name`'s `dependsOn` chain is published,
 * copied to a temporary folder. Commits and pushes nothing and leaves the checkout untouched.
 * Never throws.
 */
export async function projectChange(
  companionPath: string,
  name: string,
  deps: ProjectDeps = {},
): Promise<ProjectionResult> {
  if (!isChangeName(name)) return failed(name, "error", `mate: "${name}" is no change name.`);
  try {
    return await project(companionPath, name, deps);
  } catch (error) {
    return failed(name, "error", `mate: projecting ${name} failed. ${errorMessage(error)}`);
  }
}

async function archivedHere(companionPath: string, type: ArtifactType): Promise<Set<string>> {
  const dir = recordDir(companionPath, type);
  const ids = dir ? await fs.readdir(dir).catch(() => [] as string[]) : [];
  return new Set(ids.filter(type.isRecordId).map(type.recordName));
}

async function project(
  companionPath: string,
  name: string,
  deps: ProjectDeps,
): Promise<ProjectionResult> {
  const context = await chainContext(companionPath, deps);
  const { type, warning } = context;
  const own =
    (await context.localDependencies(name)) ??
    context.submitted.find((change) => change.name === name)?.dependsOn ??
    null;
  if (own === null) {
    return failed(name, "error", `mate: no change named ${name} here or on the pending branch.`);
  }

  const run = await runChain(context, { dependencies: own, exclude: [name] }, (dir, applied) => {
    const derived = applied.changed.filter(
      (file) =>
        !file.startsWith(`${type.source}/`) &&
        (type.archiveRoot === undefined || !file.startsWith(`${type.archiveRoot}/`)),
    );
    return writeProjection(dir, derived, deps.outRoot ?? os.tmpdir());
  });
  if (run.status === "missing") {
    const archived = await archivedHere(companionPath, type);
    const absent = run.missing.filter((dependency) => !archived.has(dependency));
    const reasons: string[] = [];
    if (absent.length > 0) {
      reasons.push(
        `${name} depends on ${absent.map(inboxText).join(", ")}, which is neither here, submitted nor published.`,
      );
    }
    for (const dependency of run.missing.filter((missing) => archived.has(missing))) {
      reasons.push(
        `${name} depends on ${inboxText(dependency)}, which is archived in this checkout but not published; run \`${FRAMEWORK_NAME} artifact publish ${shellQuote(inboxText(dependency))}\` to make it count.`,
      );
    }
    return failed(name, "error", `mate: ${reasons.join(" ")}`);
  }
  if (run.status === "empty") {
    return {
      status: "ok",
      change: name,
      chain: [],
      dir: null,
      files: [],
      message: `${name} depends on no unpublished change; the canonical files apply as they are.${warning}`,
    };
  }

  if (run.status === "conflict") {
    return {
      ...failed(
        name,
        "conflict",
        `mate: ${name}'s dependencies cannot be published: ${describeFailure(run.failure, run.branch)}. ${failureRemedy(run.failure)}`,
      ),
      chain: run.chain,
    };
  }
  const { chain } = run;
  const { out, files } = run.value;
  return {
    status: "ok",
    change: name,
    chain,
    dir: out,
    files,
    message: `Projected ${files.length} file${files.length === 1 ? "" : "s"} once ${chain.map((member) => member.name).join(", ")} ${chain.length === 1 ? "is" : "are"} published, in ${out}.${warning}`,
  };
}

async function collectChain(
  exclude: ReadonlySet<string>,
  dependencies: readonly string[],
  submitted: readonly SubmittedChange[],
  published: ReadonlySet<string>,
  localDependencies: (change: string) => Promise<string[] | null>,
): Promise<{ chain: RunMember[]; missing: string[] }> {
  const chain: RunMember[] = [];
  const missing: string[] = [];
  const visit = async (next: readonly string[]): Promise<void> => {
    for (const dependency of next) {
      if (exclude.has(dependency) || chain.some((member) => member.name === dependency)) continue;
      if (missing.includes(dependency)) continue;
      const copy = submitted.find((change) => change.name === dependency);
      const local = await localDependencies(dependency);
      if (!copy && published.has(dependency)) continue;
      if (!copy && local === null) {
        missing.push(dependency);
        continue;
      }
      const member = runMember(dependency, local, copy);
      chain.push(member);
      await visit(member.dependsOn);
    }
  };
  await visit(dependencies);
  return { chain, missing };
}

async function ignoredFiles(git: CompanionGit, folder: string): Promise<string[]> {
  const listed = await git.run([
    ...LITERAL_PATHSPECS,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    `${folder}/`,
  ]);
  if (listed.status !== 0) throw new Error(describeGitFailure(listed));
  return nulPaths(listed.stdout);
}

/** Copies a local folder as submit pushes it: no ignored file, and the pending branch's claim. */
async function stageLocalCopy(
  git: CompanionGit,
  work: CompanionGit,
  companionPath: string,
  dir: string,
  type: ArtifactType,
  name: string,
  pending: string | null,
): Promise<void> {
  const folder = sourcePathOf(type, name);
  const target = sourceDir(dir, type, name);
  await fs.rm(target, { recursive: true, force: true });
  await fs.cp(sourceDir(companionPath, type, name), target, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const claim = `${folder}/${OWNER_FILE}`;
  for (const file of [...(await ignoredFiles(git, folder)), claim]) {
    await fs.rm(path.join(dir, ...file.split("/")), { recursive: true, force: true });
  }
  if (!pending || !(await blobsAt(work, pending, folder)).has(OWNER_FILE)) return;
  const read = await replaceFoldersFrom(work, pending, [claim]);
  if (read.status !== 0) throw new Error(describeGitFailure(read));
}

async function stageChain(
  git: CompanionGit,
  work: CompanionGit,
  companionPath: string,
  dir: string,
  type: ArtifactType,
  ordered: readonly RunMember[],
  pending: string | null,
): Promise<void> {
  for (const member of ordered) {
    if (member.source === "local") {
      await stageLocalCopy(git, work, companionPath, dir, type, member.name, pending);
    } else {
      const read = await replaceFoldersFrom(work, pending!, [member.submitted!.path]);
      if (read.status !== 0) throw new Error(describeGitFailure(read));
    }
  }
}

async function commitScaffoldForStaleCheck(work: CompanionGit): Promise<void> {
  await stageIncludingIgnored(work);
  const scaffold = await work.run([
    ...WITHOUT_HOOKS,
    "-c",
    "user.name=Mate",
    "-c",
    "user.email=mate@localhost",
    "commit",
    "--allow-empty",
    "-q",
    "-m",
    "projection",
  ]);
  if (scaffold.status !== 0) throw new Error(describeGitFailure(scaffold));
}

const PROJECTION_PREFIX = `${FRAMEWORK_NAME}-projection-`;

const PROJECTION_KEEP_MS = 60 * 60 * 1000;

async function removeOldProjections(outRoot: string): Promise<void> {
  const entries = await fs.readdir(outRoot, { withFileTypes: true }).catch(() => []);
  const uid = process.getuid?.();
  const oldest = Date.now() - PROJECTION_KEEP_MS;
  await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(PROJECTION_PREFIX))
      .map(async (entry) => {
        const dir = path.join(outRoot, entry.name);
        const stat = await fs.lstat(dir).catch(() => null);
        if (!stat?.isDirectory() || stat.mtimeMs > oldest) return;
        if (uid !== undefined && stat.uid !== uid) return;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }),
  );
}

async function writeProjection(
  dir: string,
  derived: readonly string[],
  outRoot: string,
): Promise<{ out: string; files: ProjectedFile[] }> {
  await removeOldProjections(outRoot);
  const out = await fs.mkdtemp(path.join(outRoot, PROJECTION_PREFIX));
  const files: ProjectedFile[] = [];
  for (const file of derived) {
    const target = path.join(out, ...file.split("/"));
    const content = await fs.readFile(path.join(dir, ...file.split("/")), "utf8");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    files.push({ path: file, file: target, content });
  }
  return { out, files };
}
