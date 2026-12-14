import fs from "node:fs/promises";
import path from "node:path";

import {
  type archiveAnchors,
  archiveDirOf,
  parseAnchor,
  SPECS_RELATIVE_DIR,
} from "../../../lib/change-layout";
import { companionTicketFormat, type TicketFormat } from "../../../lib/delivery/branches";
import { submitsOpenSpec } from "../../../lib/delivery/staging/registry";
import { hasUnsubmittedWork } from "../../../lib/delivery/staging/submit";
import { failingIssues, type OpenSpecValidationItem } from "../../../lib/openspec-validation";
import {
  builtinWorkflow,
  loadWorkflows,
  pathEntries,
  pathWorkflows,
  WORKFLOW_FILE,
  type Workflow,
  type WorkflowPaths,
  type WorkflowPathsVerdict,
  type WorkflowProblem,
} from "../../../lib/workflow/declaration";
import { pathPosition, type PathPosition } from "../../../lib/workflow/position";
import {
  onePath,
  openWork,
  type WorkInput,
  type WorkItem,
  type WorkProblem,
} from "../../../lib/workflow/work";
import {
  type LinkedRepositoryCatalog,
  linkedRepositoryCatalog,
  type RepositorySourceKind,
} from "../../../lib/workset/repositories";
import type { readWorksets, WorksetProblem } from "../../../lib/workset/record";
import type { WorksetStageId, WorksetTurn } from "../../../lib/workset/stage";
import {
  readWorksetStages,
  type WorksetStageSources,
  type WorksetWithStage,
} from "../../../lib/workset/stages";
import { readSubmittedFolders } from "../../../runtime/companion-git-state";
import { errorMessage } from "../../../runtime/error-message";
import { companionHasOpenSpec } from "../../../runtime/policy";
import {
  pendingSubmittedChanges,
  type PendingSubmittedChange,
} from "../../../runtime/pending-records";
import { canonicalSpecsFor, discoverArchives } from "../artifact/pending/discovery";
import { defaultGitOps } from "../artifact/finish/git";
import { readSpecScopes } from "./areas";
import { collectSkillInventory, type StudioSkillInventory } from "./mate-inventory";
import {
  listChanges,
  listSpecs,
  readAllChangeStatus,
  validateAll,
  type OpenSpecFailure,
  type OpenSpecResult,
} from "./openspec-cli";
import { readWorkflowTopology, type WorkflowTopology } from "./topology";

export interface StudioChangeArtifact {
  id: string;
  status?: string;
  /**
   * Its companion-relative file, for a change OpenSpec does not describe: a review its type
   * declares, listed whether written yet or not.
   */
  path?: string;
}

export interface StudioChange {
  name: string;
  completedTasks?: number;
  totalTasks?: number;
  status?: string;
  lastModified?: string;
  schemaName?: string;
  artifacts: StudioChangeArtifact[];
  valid?: boolean;
  issueCount?: number;
  /**
   * A submitted change of this name awaits publication, and this folder holds work it lacks:
   * another change of that name, or edits made since it was submitted.
   */
  unsubmitted?: true;
  /** The steps its Delivery Record holds, by stage id; where it is on the path is computed from them. */
  steps?: Record<string, string[]>;
  /** Its Delivery Record says it was withdrawn: it is at no stage. */
  dropped?: true;
  /**
   * Its artifact type has no plan: it has no tasks, and only its recorded steps place it. Such a
   * change is not described by OpenSpec, so it has no task counts, artifact status, validation
   * or schema.
   */
  planned?: false;
  /**
   * Where it stands on its Delivery Path and what follows, as `mate workflow next` computes it,
   * with its validation deciding whether its plan is valid.
   */
  position?: PathPosition;
  /** The path it follows; absent when its recorded path is unknown or submits another type. */
  workflow?: string;
}

export interface StudioPath {
  name: string;
  label: string;
  description: string | null;
  workflow: Workflow;
}

/** One repository/Area pair a spec binds; at least one of the two is set. */
export interface StudioSpecScope {
  /** `org/repository`, or the value the spec names when it matches no linked repository. */
  repository?: string;
  area?: string;
}

export interface StudioSpec {
  capability: string;
  requirementCount?: number;
  /** Sorted by repository, pairs without one last, then by Area. */
  scopes: StudioSpecScope[];
  valid?: boolean;
  issueCount?: number;
}

/** A dated archive whose owned paths are committed: published state. */
export interface StudioShippedChange {
  /** Change name without the date prefix. */
  name: string;
  /** Dated archive directory name, e.g. `2026-09-07-acme`. */
  anchor: string;
  /** Archive date, `YYYY-MM-DD`. */
  archivedOn: string;
  /** Capability ids the archive's delta specs name. */
  specs: string[];
  /** False for archives without a `proposal.md`, e.g. `mate-minimal` ones. */
  hasProposal: boolean;
}

/** A submitted change awaiting publication on the pending branch, as last fetched. */
export type StudioSubmittedChange = PendingSubmittedChange;

/** One Workset card: the record plus its derived stage. */
export interface StudioWorkset {
  id: string;
  title: string;
  intent: string;
  repositories: string[];
  changes: string[];
  stage: WorksetStageId;
  stageLabel: string;
  turn: WorksetTurn;
  problems: string[];
  /** When it was started; absent while Later. */
  queuedAt?: string;
}

export interface StudioCompanionPayload {
  companionPath: string;
  changes: StudioChange[];
  specs: StudioSpec[];
  /** Newest first. */
  shipped: StudioShippedChange[];
  /** Submitted changes awaiting publication, the user's own first. */
  submitted?: StudioSubmittedChange[];
  /** Flattened names retained for the workflow's skill-availability check. */
  skills?: string[];
  skillInventory?: StudioSkillInventory;
  topology: WorkflowTopology | null;
  worksets: StudioWorkset[];
  /** `org/repository` identities linked to the companion: what a new Workset may name. */
  linkedRepositories: string[];
  /** Where each of those comes from, so only the list's own can be removed in Studio. */
  repositorySources?: Record<string, RepositorySourceKind>;
  /** Each repository's Git token key, `host/org` of its clone URL, matched against stored token keys. */
  repositoryKeys?: Record<string, string>;
  /** The companion's ticket setting; the Outcome form offers a Ticket field only for `jira`. */
  ticketFormat: TicketFormat;
  /** Records that could not be read, by path and reason. */
  worksetProblems: WorksetProblem[];
  /**
   * The Delivery Path Studio shows: the declared one, or the built-in one without a declaration
   * or, with the openspec capability, when the declaration is invalid ({@link workflowProblems}
   * then says why). Null or absent: no Delivery Path.
   */
  workflow?: Workflow | null;
  /** Every Delivery Path, `default` first and holding {@link workflow}; absent without one. */
  paths?: StudioPath[];
  /** The problems of an invalid declaration, by key path, prefixed with a named path's file. */
  workflowProblems?: WorkflowProblem[];
  /** The companion has no workflow (no declaration and no openspec capability): no Delivery Path. */
  noWorkflow?: true;
  warnings: string[];
}

export interface StudioCompanionError {
  error: { companionPath: string; reason: string };
}

export type StudioCompanionResponse = StudioCompanionPayload | StudioCompanionError;

export interface CompanionPayloadDeps {
  listChanges?: typeof listChanges;
  listSpecs?: typeof listSpecs;
  readAllChangeStatus?: typeof readAllChangeStatus;
  validateAll?: typeof validateAll;
  readWorkflowTopology?: typeof readWorkflowTopology;
  readSpecScopes?: typeof readSpecScopes;
  collectSkillInventory?: typeof collectSkillInventory;
  discoverArchives?: typeof discoverArchives;
  canonicalSpecsFor?: typeof canonicalSpecsFor;
  /** Porcelain paths with uncommitted changes; throws when status cannot be read. */
  readUncommittedPaths?: (companionPath: string) => Promise<string[]>;
  hasArchivedProposal?: (companionPath: string, anchor: string) => Promise<boolean>;
  readWorksets?: typeof readWorksets;
  linkedRepositoryCatalog?: typeof linkedRepositoryCatalog;
  ticketFormat?: typeof companionTicketFormat;
  archiveAnchors?: typeof archiveAnchors;
  /** Whether an archive's Publication Merge Gate is open: merged, not applicable, or legacy. */
  archiveMergeSettled?: (companionPath: string, anchor: string) => Promise<boolean>;
  /** How a Workset's submitted changes are read for its stage; lib's local readers by default. */
  submittedStages?: Pick<WorksetStageSources, "activeDelivery" | "submittedChanges">;
  /** Submitted changes on the last fetched pending branch; local Git only. */
  submittedChanges?: (
    companionPath: string,
  ) => StudioSubmittedChange[] | Promise<StudioSubmittedChange[]>;
  /** Whether a local change holds work its submitted namesake lacks. */
  hasUnsubmittedWork?: (companionPath: string, change: string) => Promise<boolean>;
  loadWorkflows?: typeof loadWorkflows;
  /** Whether the companion runs OpenSpec; read from its `framework.yaml` by default. */
  hasOpenSpec?: (companionPath: string) => boolean;
}

interface PlacedInput {
  input: WorkInput;
  workflow: Workflow | null;
  path?: string;
  problem?: string;
}

function studioPaths(paths: WorkflowPaths): StudioPath[] {
  return pathEntries(paths).map(({ name, label, workflow }) => ({
    name,
    label,
    description: workflow.description ?? null,
    workflow,
  }));
}

async function submittedChanges(companionPath: string): Promise<StudioSubmittedChange[]> {
  const changes = await pendingSubmittedChanges(companionPath, readSubmittedFolders(companionPath));
  return changes.toSorted((a, b) => Number(b.mine) - Number(a.mine));
}

function describe(failure: OpenSpecFailure): string {
  return `${failure.command}: ${failure.reason}`;
}

/**
 * A change gets the strict verdict submit applies, a spec the lenient one publication applies.
 * `items` comes from a strict run, whose issues are those of a lenient run. INFO is not counted.
 */
function validationOf(
  items: OpenSpecValidationItem[] | undefined,
  id: string,
  type: "change" | "spec",
): { valid?: boolean; issueCount?: number } {
  const item = items?.find((entry) => entry.id === id && (entry.type ?? type) === type);
  if (!item || item.valid === undefined) return {};
  const issueCount = failingIssues(item, type === "change" ? "strict" : "lenient").length;
  return { valid: type === "change" ? item.valid : issueCount === 0, issueCount };
}

async function readUncommittedPaths(companionPath: string): Promise<string[]> {
  return defaultGitOps(companionPath).changedPaths();
}

async function hasArchivedProposal(companionPath: string, anchor: string): Promise<boolean> {
  // Entry names only; archived file contents are never read.
  const entries = await fs
    .readdir(path.join(archiveDirOf(companionPath), anchor))
    .catch((): string[] => []);
  return entries.includes("proposal.md");
}

const CANONICAL_SPEC = new RegExp(`^${SPECS_RELATIVE_DIR}/(.+)/spec\\.md$`);

/** `openspec/specs/acme/billing/spec.md` → `acme/billing`; other paths are dropped. */
function capabilityIdsOf(specPaths: string[]): string[] {
  return specPaths.flatMap((specPath) => {
    const id = CANONICAL_SPEC.exec(specPath)?.[1];
    return id ? [id] : [];
  });
}

/** Code-unit order, as anchors are sorted on disk; dated anchors so sort newest first. */
function byAnchorDescending(a: StudioShippedChange, b: StudioShippedChange): number {
  if (a.anchor === b.anchor) return 0;
  return a.anchor < b.anchor ? 1 : -1;
}

/** Committed (published) archives with their parsed anchors, in discovery order. */
async function committedArchives(
  companionPath: string,
  deps: CompanionPayloadDeps,
): Promise<{ anchor: string; name: string; date: string }[]> {
  const uncommitted = await (deps.readUncommittedPaths ?? readUncommittedPaths)(companionPath);
  const archives = await (deps.discoverArchives ?? discoverArchives)(companionPath, uncommitted);
  return archives.flatMap((archive) => {
    const anchor = parseAnchor(archive.anchor);
    if (archive.state !== "committed" || !anchor) return [];
    return [{ anchor: archive.anchor, name: anchor.name, date: anchor.date }];
  });
}

/** Committed archives, newest first. Shares pending's discovery so the two never disagree. */
async function collectShipped(
  companionPath: string,
  deps: CompanionPayloadDeps,
): Promise<StudioShippedChange[]> {
  const specsFor = deps.canonicalSpecsFor ?? canonicalSpecsFor;
  const proposalOf = deps.hasArchivedProposal ?? hasArchivedProposal;
  const shipped = await Promise.all(
    (await committedArchives(companionPath, deps)).map((archive) =>
      Promise.all([
        specsFor(companionPath, archive.anchor),
        proposalOf(companionPath, archive.anchor),
      ]).then(([specPaths, hasProposal]) => ({
        name: archive.name,
        anchor: archive.anchor,
        archivedOn: archive.date,
        specs: capabilityIdsOf(specPaths),
        hasProposal,
      })),
    ),
  );
  return shipped.toSorted(byAnchorDescending);
}

/** The stage readers a caller overrode; absent ones fall back to lib's defaults. */
function stageSourceOverrides(
  deps: CompanionPayloadDeps,
): Omit<WorksetStageSources, "activeChanges" | "publishedAnchors"> {
  return {
    readWorksets: deps.readWorksets,
    archiveAnchors: deps.archiveAnchors,
    archiveMergeSettled: deps.archiveMergeSettled,
    ...deps.submittedStages,
  };
}

/**
 * A companion's Worksets with their derived stages, read on their own: for callers such as
 * the factory runner that need stages without assembling the whole payload.
 */
export async function readCompanionWorksetStages(
  companionPath: string,
  deps: CompanionPayloadDeps = {},
): Promise<{ worksets: WorksetWithStage[]; problems: WorksetProblem[] }> {
  return readWorksetStages(companionPath, {
    activeChanges: async () => {
      const [list, status] = await Promise.all([
        (deps.listChanges ?? listChanges)(companionPath),
        (deps.readAllChangeStatus ?? readAllChangeStatus)(companionPath),
      ]);
      if (!list.ok) throw new Error(describe(list.failure));
      if (!status.ok) throw new Error(describe(status.failure));
      const artifactsOf = new Map(
        (status.value.changes ?? []).map((entry) => [entry.changeName, entry.artifacts ?? []]),
      );
      return (list.value.changes ?? []).map((change) => ({
        name: change.name,
        artifacts: (artifactsOf.get(change.name) ?? []).map((artifact) => ({
          id: artifact.id,
          ...(artifact.status === undefined ? {} : { status: artifact.status }),
        })),
        ...(change.completedTasks === undefined ? {} : { completedTasks: change.completedTasks }),
      }));
    },
    // As in the payload: unreadable archives count as none published, never as an error.
    publishedAnchors: async () =>
      (await committedArchives(companionPath, deps).catch(() => [])).map(
        (archive) => archive.anchor,
      ),
    ...stageSourceOverrides(deps),
  });
}

/**
 * Worksets with their derived stages, from the changes and archives this payload already
 * collected.
 */
async function collectWorksets(
  companionPath: string,
  changes: StudioChange[],
  shipped: StudioShippedChange[],
  deps: CompanionPayloadDeps,
): Promise<{ worksets: StudioWorkset[]; problems: WorksetProblem[] }> {
  const { worksets, problems } = await readWorksetStages(companionPath, {
    activeChanges: async () => changes,
    publishedAnchors: async () => shipped.map((change) => change.anchor),
    ...stageSourceOverrides(deps),
  });
  return {
    worksets: worksets.map(({ record, derived }) => ({
      id: record.id,
      title: record.title,
      intent: record.intent,
      repositories: record.repositories,
      changes: record.changes,
      stage: derived.stage,
      stageLabel: derived.label,
      turn: derived.turn,
      problems: derived.problems,
      ...(record.queuedAt ? { queuedAt: record.queuedAt } : {}),
    })),
    problems,
  };
}

/**
 * One Companion Repository's studio payload. Change and spec collection is
 * load-bearing — its failure becomes the error payload — while topology,
 * validation, skills, and shipped changes degrade to warnings so a companion missing one of them
 * still renders.
 */
export async function assembleCompanionPayload(
  companionPath: string,
  deps: CompanionPayloadDeps = {},
): Promise<StudioCompanionResponse> {
  const collectChanges = deps.listChanges ?? listChanges;
  const collectSpecs = deps.listSpecs ?? listSpecs;
  const collectStatus = deps.readAllChangeStatus ?? readAllChangeStatus;
  const collectValidation = deps.validateAll ?? validateAll;
  const collectTopology = deps.readWorkflowTopology ?? readWorkflowTopology;
  const collectScopes = deps.readSpecScopes ?? readSpecScopes;
  const collectSkills = deps.collectSkillInventory ?? collectSkillInventory;
  // Started now: spec scopes need its registry IDs, and it runs alongside the OpenSpec reads.
  const linked = (deps.linkedRepositoryCatalog ?? linkedRepositoryCatalog)(companionPath).then(
    (catalog) => ({ catalog }),
    (error: unknown) => ({ error }),
  );

  // Without OpenSpec there may be no `openspec/` to read: its reads answer empty, not failed.
  const openspec = (deps.hasOpenSpec ?? companionHasOpenSpec)(companionPath);
  const read = <T>(
    collect: (companionPath: string) => Promise<OpenSpecResult<T>>,
    empty: T,
  ): Promise<OpenSpecResult<T>> =>
    openspec ? collect(companionPath) : Promise.resolve({ ok: true, value: empty });

  const [changeList, specList, status, validation, topology, skillInventory, shipped] =
    await Promise.all([
      read(collectChanges, {}),
      read(collectSpecs, {}),
      read(collectStatus, {}),
      read(collectValidation, {}),
      openspec ? collectTopology(companionPath) : null,
      collectSkills(companionPath).then(
        (skills) => ({ skills }),
        (error: unknown) => ({ error }),
      ),
      collectShipped(companionPath, deps).then(
        (changes) => ({ changes }),
        (error: unknown) => ({ error }),
      ),
    ]);

  for (const required of [changeList, specList, status]) {
    if (!required.ok) {
      return { error: { companionPath, reason: describe(required.failure) } };
    }
  }
  if (!changeList.ok || !specList.ok || !status.ok) {
    return { error: { companionPath, reason: "companion state could not be collected" } };
  }

  const warnings: string[] = [];
  if (topology && !topology.ok) warnings.push(describe(topology.failure));
  if (!validation.ok) warnings.push(describe(validation.failure));
  if ("error" in skillInventory) {
    warnings.push(`Mate skill inventory: ${errorMessage(skillInventory.error)}`);
  }
  if ("error" in shipped) {
    warnings.push(`shipped changes: ${errorMessage(shipped.error)}`);
  }
  const validationItems = validation.ok ? validation.value.items : undefined;
  let submitted: StudioSubmittedChange[] = [];
  try {
    submitted = await (deps.submittedChanges ?? submittedChanges)(companionPath);
  } catch (error) {
    warnings.push(`submitted changes: ${errorMessage(error)}`);
  }

  const verdict = await (deps.loadWorkflows ?? loadWorkflows)(companionPath).catch(
    (error: unknown): WorkflowPathsVerdict => ({
      ok: false,
      file: WORKFLOW_FILE,
      problems: [{ path: "", message: errorMessage(error) }],
    }),
  );
  // An invalid declaration shows the built-in path, so changes are placed on it; a companion
  // without OpenSpec has no built-in path to fall back to.
  const fallback = !verdict.ok && openspec ? onePath(builtinWorkflow()) : null;
  if (verdict.ok) {
    for (const workflow of verdict.paths ? pathWorkflows(verdict.paths) : []) {
      const file = workflow.file ?? WORKFLOW_FILE;
      warnings.push(...workflow.warnings.map((warning) => `${file}: ${warning}`));
    }
  } else {
    const shown = fallback ? "the built-in Delivery Path is shown" : "no Delivery Path is shown";
    warnings.push(
      `${verdict.file} is invalid, so ${shown} and no stage runs: ${verdict.problems
        .map((problem) => `${problem.path ? `${problem.path}: ` : ""}${problem.message}`)
        .join("; ")}`,
    );
  }

  const planningRoot =
    (status.value.changes ?? []).find((entry) => entry.planningHome?.root)?.planningHome?.root ??
    companionPath;
  const paths = verdict.ok ? verdict.paths : fallback;
  const workflow = paths?.default ?? null;
  const work = paths ? openWork(companionPath, paths, { root: planningRoot }) : null;
  // OpenSpec describes only changes of the built-in type; another type's changes are its folders.
  // Without a workflow, whatever OpenSpec lists is shown, placed on no path.
  const every = paths ? pathWorkflows(paths) : [];
  const described = paths ? every.some(submitsOpenSpec) : true;
  const declared = every.some((each) => !submitsOpenSpec(each));
  const listed = new Map(
    described ? (changeList.value.changes ?? []).map((change) => [change.name, change]) : [],
  );
  const statusByChange = new Map(
    described ? (status.value.changes ?? []).map((entry) => [entry.changeName, entry]) : [],
  );
  const names =
    work && declared
      ? [...new Set([...listed.keys(), ...(await work.names())])]
      : [...listed.keys()];

  const awaiting = new Set(submitted.map((change) => change.name));
  const unsubmitted = new Set<string>();
  for (const name of names) {
    if (!awaiting.has(name)) continue;
    const check = deps.hasUnsubmittedWork ?? hasUnsubmittedWork;
    if (await check(companionPath, name).catch(() => false)) unsubmitted.add(name);
  }

  // Recorded progress; a record that cannot be read leaves the change to inference.
  const inputs = new Map(
    await Promise.all(
      names.map(async (name): Promise<[string, PlacedInput]> => {
        const { valid } = listed.has(name) ? validationOf(validationItems, name, "change") : {};
        const change = listed.get(name);
        const inferred = (): WorkInput => ({
          progress: {
            steps: {},
            ...(change
              ? {
                  plan: {
                    valid: valid !== false,
                    totalTasks: change.totalTasks ?? 0,
                    completedTasks: change.completedTasks ?? 0,
                  },
                }
              : {}),
          },
          subject: { name },
        });
        const found: WorkItem | WorkProblem = work
          ? await work.find(name)
          : { problem: "no workflow", absent: true };
        if ("problem" in found) {
          if (found.absent) return [name, { input: inferred(), workflow }];
          return [name, { input: inferred(), workflow: null, problem: found.problem }];
        }
        const input = await found.input({ valid: valid !== false }).catch(inferred);
        return [name, { input, workflow: found.workflow, path: found.path }];
      }),
    ),
  );
  for (const name of names) {
    const { problem } = inputs.get(name)!;
    if (problem) warnings.push(problem);
  }

  const changes: StudioChange[] = names.map((name) => {
    const change = listed.get(name);
    const changeStatus = statusByChange.get(name);
    const placed = inputs.get(name)!;
    const { progress, subject } = placed.input;
    const { steps } = progress;
    return {
      name,
      ...(change?.completedTasks === undefined ? {} : { completedTasks: change.completedTasks }),
      ...(change?.totalTasks === undefined ? {} : { totalTasks: change.totalTasks }),
      ...(change?.status === undefined ? {} : { status: change.status }),
      ...(change?.lastModified === undefined ? {} : { lastModified: change.lastModified }),
      ...(changeStatus?.schemaName ? { schemaName: changeStatus.schemaName } : {}),
      artifacts: listed.has(name)
        ? (changeStatus?.artifacts ?? []).map((artifact) => ({
            id: artifact.id,
            ...(artifact.status === undefined ? {} : { status: artifact.status }),
          }))
        : (subject.artifacts ?? []).map((artifact) => ({ id: artifact.id, path: artifact.path })),
      ...(listed.has(name) ? validationOf(validationItems, name, "change") : {}),
      ...(unsubmitted.has(name) ? { unsubmitted: true as const } : {}),
      ...(Object.keys(steps).length > 0 ? { steps: steps as Record<string, string[]> } : {}),
      ...(progress.state === "dropped" ? { dropped: true as const } : {}),
      ...(progress.plan ? {} : { planned: false as const }),
      ...(placed.workflow ? { position: pathPosition(placed.workflow, progress, subject) } : {}),
      ...(placed.path ? { workflow: placed.path } : {}),
    };
  });

  const specsRoot = path.join(planningRoot, "openspec", "specs");

  const linkedResult = await linked;
  if ("error" in linkedResult) {
    warnings.push(`linked repositories: ${errorMessage(linkedResult.error)}`);
  }
  const catalog: LinkedRepositoryCatalog =
    "catalog" in linkedResult
      ? linkedResult.catalog
      : { identities: [], aliases: new Map(), kinds: new Map(), keys: new Map(), problem: null };
  if (catalog.problem) warnings.push(catalog.problem);

  const specs: StudioSpec[] = await Promise.all(
    (specList.value.specs ?? []).map(async (spec) => ({
      capability: spec.id,
      ...(spec.requirementCount === undefined ? {} : { requirementCount: spec.requirementCount }),
      scopes: await collectScopes(specsRoot, spec.id, undefined, catalog.aliases),
      ...validationOf(validationItems, spec.id, "spec"),
    })),
  );

  const shippedChanges = "changes" in shipped ? shipped.changes : [];
  const [worksets, ticketFormat] = await Promise.all([
    collectWorksets(companionPath, changes, shippedChanges, deps).catch((error: unknown) => {
      warnings.push(`worksets: ${errorMessage(error)}`);
      return { worksets: [], problems: [] };
    }),
    (deps.ticketFormat ?? companionTicketFormat)(companionPath).catch(
      (error: unknown): TicketFormat => {
        warnings.push(`ticket setting: ${errorMessage(error)}`);
        return "none";
      },
    ),
  ]);

  return {
    companionPath,
    changes,
    specs,
    shipped: shippedChanges,
    submitted,
    skills:
      "skills" in skillInventory
        ? [
            ...new Set([
              ...skillInventory.skills.claude,
              ...skillInventory.skills.opencode,
              ...skillInventory.skills.agents,
            ]),
          ].toSorted()
        : [],
    skillInventory:
      "skills" in skillInventory ? skillInventory.skills : { claude: [], opencode: [], agents: [] },
    topology: topology?.ok ? topology.value : null,
    worksets: worksets.worksets,
    linkedRepositories: catalog.identities,
    repositorySources: Object.fromEntries(catalog.kinds),
    repositoryKeys: Object.fromEntries(catalog.keys),
    ticketFormat,
    worksetProblems: worksets.problems,
    workflow,
    ...(paths ? { paths: studioPaths(paths) } : {}),
    ...(verdict.ok ? {} : { workflowProblems: verdict.problems }),
    ...(workflow === null ? { noWorkflow: true as const } : {}),
    warnings,
  };
}
