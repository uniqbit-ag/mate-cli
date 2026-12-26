import fs from "node:fs/promises";
import path from "node:path";

import { readSubmittedFolders, type SubmittedFolder } from "../../runtime/companion-git-state";
import {
  contentDigest,
  type DigestForms,
  folderDigestForms,
  OWNER_FILE,
  ownFiles,
  recordedAs,
} from "../../runtime/submitted-arrivals";
import {
  ARCHIVE_RELATIVE_DIR,
  archiveAnchors,
  archiveDirOf,
  CHANGES_RELATIVE_DIR,
  changesDirOf,
  locate,
  parseAnchor,
} from "../change-layout";
import {
  type DeliveryStatus,
  isPublishable,
  readDeliveryRecord,
  readDeliveryState,
} from "../delivery/record";
import type { ArtifactType } from "../delivery/staging/artifact-type";
import { discoverSubmitted } from "../delivery/staging/pending";
import { submitTypesOf } from "../delivery/staging/registry";
import { trailerRecordsAt } from "../../runtime/artifact-trailers";
import { companionGit, LITERAL_PATHSPECS, nulPaths } from "../../runtime/companion-git";
import { errorMessage } from "../../runtime/error-message";
import {
  BUILTIN_BY_SKILL,
  type Milestone,
  type WorkflowSkillStage,
  type WorkflowStage,
} from "../../runtime/workflow/workflow";
import { readWorkflows, type Workflow } from "../workflow/declaration";
import { pathPosition } from "../workflow/position";
import { openWork, type WorkInput } from "../workflow/work";
import {
  type LinkedChange,
  readWorksets,
  resolveLinkedChanges,
  type WorksetProblem,
  type WorksetRecord,
} from "./record";
import { type ChangeFacts, type DerivedWorksetStage, deriveWorksetStage } from "./stage";
import { slashPath } from "../../runtime/slash-path";

/** What an active change's OpenSpec status says, as far as its stage needs. */
export interface ActiveChangeState {
  name: string;
  artifacts: { id: string; status?: string }[];
  completedTasks?: number;
}

/**
 * What lib cannot read itself: OpenSpec's active changes and the committed (published)
 * archives. Called only when the companion has a Workset.
 */
export interface WorksetStageSources {
  activeChanges: () => Promise<ActiveChangeState[]>;
  publishedAnchors: () => Promise<Iterable<string>>;
  readWorksets?: typeof readWorksets;
  archiveAnchors?: typeof archiveAnchors;
  /** Whether an archive's Publication Merge Gate is open: merged, not applicable, or legacy. */
  archiveMergeSettled?: (companionPath: string, anchor: string) => Promise<boolean>;
  /** An active change's submission state and settlement, from its local Delivery Record. */
  activeDelivery?: (companionPath: string, change: string) => Promise<ActiveDelivery>;
  /**
   * Submitted changes on the pending branch as last fetched, where merges are recorded. Asked
   * only when a linked change is submitted; a failure falls back to the local records.
   */
  submittedChanges?: (companionPath: string, type?: ArtifactType) => Promise<SubmittedDelivery[]>;
  /** Whether companion-relative `folder`, a declared type's archived record, is committed. */
  archiveCommitted?: (companionPath: string, folder: string) => Promise<boolean>;
}

export interface ActiveDelivery {
  submitted: boolean;
  status: DeliveryStatus;
  specBase?: string;
}

export interface SubmittedDelivery {
  name: string;
  delivery: { status: DeliveryStatus };
}

export interface WorksetWithStage {
  record: WorksetRecord;
  derived: DerivedWorksetStage;
}

async function archiveMergeSettled(companionPath: string, anchor: string): Promise<boolean> {
  const state = await readDeliveryState(path.join(archiveDirOf(companionPath), anchor));
  return isPublishable(state.status);
}

async function activeDelivery(companionPath: string, change: string): Promise<ActiveDelivery> {
  const state = await readDeliveryState(path.join(changesDirOf(companionPath), change));
  return {
    submitted: state.record?.state === "submitted",
    status: state.status,
    ...(state.record?.specBase ? { specBase: state.record.specBase } : {}),
  };
}

const DELIVERY_FILE = "delivery.yaml";

async function publishedArchiveOf(
  companionPath: string,
  anchors: readonly string[],
  specBase: string,
): Promise<string | null> {
  for (const anchor of anchors) {
    const record = await readDeliveryRecord(path.join(archiveDirOf(companionPath), anchor)).catch(
      () => null,
    );
    if (record?.specBase === specBase) return anchor;
  }
  return null;
}

async function textDigest(dir: string, files: readonly string[]): Promise<string> {
  return contentDigest(
    await Promise.all(
      files.map(async (file): Promise<[string, string]> => {
        const text = await fs.readFile(path.join(dir, ...file.split("/")), "latin1");
        return [file, text.replaceAll("\r\n", "\n")];
      }),
    ),
  );
}

async function folderDigests(
  companionPath: string,
  relative: string,
): Promise<{ digest: DigestForms; content: DigestForms; shared: string } | null> {
  const files = await ownFiles(
    companionGit(companionPath, { prompt: "never" }),
    companionPath,
    relative,
  );
  if (files === null || files.length === 0) return null;
  const dir = path.join(companionPath, ...relative.split("/"));
  const content = files.filter((file) => file !== DELIVERY_FILE);
  return {
    digest: await folderDigestForms(dir, files),
    content: await folderDigestForms(dir, content),
    shared: await textDigest(
      dir,
      content.filter((file) => file !== OWNER_FILE),
    ),
  };
}

type Leftover = "unedited" | "edited" | "resubmitted" | "unreadable";

async function leftoverOf(
  companionPath: string,
  name: string,
  anchor: string,
  recorded: SubmittedFolder | undefined,
  pending: boolean,
): Promise<Leftover> {
  const [leftover, archived] = await Promise.all(
    [`${CHANGES_RELATIVE_DIR}/${name}`, `${ARCHIVE_RELATIVE_DIR}/${anchor}`].map((relative) =>
      folderDigests(companionPath, relative).catch(() => null),
    ),
  );
  if (!leftover || !archived) return "unreadable";
  if (leftover.shared === archived.shared) return "unedited";
  return pending || submittedAs(recorded, leftover) ? "resubmitted" : "edited";
}

function submittedAs(
  recorded: SubmittedFolder | undefined,
  folder: { digest: DigestForms; content: DigestForms },
): boolean {
  if (!recorded) return false;
  return recorded.content === undefined
    ? recordedAs(folder.digest, recorded.digest)
    : recordedAs(folder.content, recorded.content);
}

async function submittedChanges(
  companionPath: string,
  type?: ArtifactType,
): Promise<SubmittedDelivery[]> {
  const discovery = await discoverSubmitted(companionPath, {
    fetch: false,
    ...(type ? { type } : {}),
  });
  return discovery.groups.flatMap((group) => group.changes);
}

/**
 * Every Workset of a companion with its derived stage. Delivery Records are read only for
 * changes a Workset links, so a companion without Worksets pays nothing.
 */
export async function readWorksetStages(
  companionPath: string,
  sources: WorksetStageSources,
): Promise<{ worksets: WorksetWithStage[]; problems: WorksetProblem[] }> {
  const listing = await (sources.readWorksets ?? readWorksets)(companionPath);
  if (listing.worksets.length === 0) return { worksets: [], problems: listing.problems };

  const [changes, published, anchors] = await Promise.all([
    sources.activeChanges(),
    sources.publishedAnchors().then((publishedAnchors) => new Set(publishedAnchors)),
    (sources.archiveAnchors ?? archiveAnchors)(companionPath),
  ]);
  const resolved = resolveLinkedChanges(
    listing.worksets,
    changes.map((change) => change.name),
    anchors,
  );
  const missing = [...resolved.values()]
    .flat()
    .flatMap((change) => (change.kind === "missing" ? [change.name] : []));
  const declared = await declaredChanges(companionPath, missing, sources);
  const linked = new Map(
    [...resolved].map(([id, members]) => [
      id,
      members.map((change) =>
        change.kind === "missing" ? (declared.get(change.name)?.linked ?? change) : change,
      ),
    ]),
  );
  const facts = await collectChangeFacts(
    companionPath,
    [...resolved.values()].flat(),
    changes,
    published,
    sources,
  );
  for (const [name, entry] of declared) if (entry.facts) facts.set(name, entry.facts);

  return {
    worksets: listing.worksets.map((record) => ({
      record,
      derived: deriveWorksetStage(record, linked.get(record.id) ?? [], (name) => facts.get(name)),
    })),
    problems: listing.problems,
  };
}

/** How a Workset member a declared artifact type holds resolves, with its facts when it counts. */
export interface DeclaredChange {
  /** Active, archived under its record id, or missing with the problem that keeps it out. */
  linked: LinkedChange;
  facts?: ChangeFacts;
}

export type DeclaredChangeSources = Pick<
  WorksetStageSources,
  "submittedChanges" | "archiveCommitted"
>;

interface ArchiveRootState {
  tracked: string[];
  changed: string[];
}

async function readArchiveRoot(
  companionPath: string,
  root: string,
): Promise<ArchiveRootState | null> {
  const git = companionGit(companionPath, { prompt: "never" });
  const [prefix, tracked, changed] = await Promise.all([
    git.run(["rev-parse", "--show-prefix"]),
    git.run([...LITERAL_PATHSPECS, "ls-files", "-z", "--", root]),
    git.run([
      ...LITERAL_PATHSPECS,
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--",
      root,
    ]),
  ]);
  if (prefix.status !== 0 || tracked.status !== 0 || changed.status !== 0) return null;
  const inRepository = prefix.stdout.trim();
  return {
    tracked: nulPaths(tracked.stdout),
    changed: nulPaths(changed.stdout)
      .map((entry) => entry.slice(3))
      .filter((file) => file.startsWith(inRepository))
      .map((file) => file.slice(inRepository.length)),
  };
}

/** Whether archived folders are committed, reading Git once per archive root. */
function archivesCommitted(): NonNullable<DeclaredChangeSources["archiveCommitted"]> {
  const roots = new Map<string, Promise<ArchiveRootState | null>>();
  return async (companionPath, folder) => {
    const root = path.posix.dirname(folder);
    let state = roots.get(root);
    if (!state) {
      state = readArchiveRoot(companionPath, root);
      roots.set(root, state);
    }
    const found = await state;
    if (!found) return false;
    const inside = (file: string) => file.startsWith(`${folder}/`);
    return found.tracked.some(inside) && !found.changed.some(inside);
  };
}

const DELIVERY_MILESTONES: ReadonlySet<Milestone | undefined> = new Set(["submitted", "published"]);

function delivers(stage: WorkflowSkillStage): boolean {
  return (
    DELIVERY_MILESTONES.has(stage.milestone) ||
    stage.steps.some((step) => DELIVERY_MILESTONES.has(BUILTIN_BY_SKILL.get(step.skill)?.milestone))
  );
}

function isWork(stage: WorkflowStage): boolean {
  return stage.kind === "skill" && !delivers(stage);
}

function pathStageOf(
  workflow: Workflow,
  stage: WorkflowStage,
): NonNullable<ChangeFacts["pathStage"]> {
  if (stage.kind === "review") return "human-review";
  const { stages } = workflow;
  const at = stages.indexOf(stage);
  const lastWork = stages.findLastIndex(isWork);
  const planningReview = stages.findIndex(
    (each, index) => each.kind === "review" && index < lastWork,
  );
  if (planningReview !== -1) return at > planningReview ? "apply" : "propose";
  const first = Math.max(
    0,
    stages.findIndex((each) => isWork(each) && !each.optional),
  );
  return at > first ? "apply" : "propose";
}

const missing = (name: string, problem: string): DeclaredChange => ({
  linked: { name, kind: "missing", problem },
});

const base = (name: string) => ({
  name,
  artifactsComplete: true,
  reviewArtifacts: [],
  checkedTasks: 0,
});

/**
 * How the changes among `names` that a declared artifact type holds resolve, keyed by name. An
 * archived record is published once committed, its merge gate read from its Delivery Record; a
 * submitted change waits for the merge its pending branch records; an active one is placed by
 * its Path Position. A companion without a declared type, or with an invalid declaration, has
 * none.
 */
export async function declaredChanges(
  companionPath: string,
  names: readonly string[],
  sources: DeclaredChangeSources = {},
): Promise<Map<string, DeclaredChange>> {
  if (names.length === 0) return new Map();
  const verdict = readWorkflows(companionPath);
  if (!verdict.ok || verdict.paths === null) return new Map();
  const paths = verdict.paths;
  const types = submitTypesOf(paths).filter((type): type is ArtifactType => type !== undefined);
  if (types.length === 0) return new Map();
  const work = openWork(companionPath, paths);
  const committed = sources.archiveCommitted ?? archivesCommitted();
  const pending = new Map<string, Promise<Map<string, DeliveryStatus>>>();
  const pendingOf = (type: ArtifactType) => {
    let statuses = pending.get(type.name);
    if (!statuses) {
      statuses = (sources.submittedChanges ?? submittedChanges)(companionPath, type)
        .catch((): SubmittedDelivery[] => [])
        .then((changes) => new Map(changes.map((change) => [change.name, change.delivery.status])));
      pending.set(type.name, statuses);
    }
    return statuses;
  };

  const records = new Map<string, Promise<string[]>>();
  const recordsOf = (type: ArtifactType) => {
    let ids = records.get(type.name);
    if (!ids) {
      ids = trailerRecordsAt(
        companionGit(companionPath, { prompt: "never" }),
        "HEAD",
        type.name,
        type.isRecordId,
      )
        .catch(() => [])
        .then((found) => found.map((record) => record.id));
      records.set(type.name, ids);
    }
    return ids;
  };
  const trailerPublished = async (
    name: string,
    type: ArtifactType,
  ): Promise<DeclaredChange | null> => {
    if (type.archiveRoot !== undefined) return null;
    const anchor = (await recordsOf(type)).find((id) => type.recordName(id) === name);
    if (!anchor) return null;
    return {
      linked: { name, kind: "archived", anchor },
      facts: {
        ...base(name),
        archived: true,
        submitted: false,
        mergeSettled: true,
        published: true,
      },
    };
  };

  const resolve = async (name: string, type: ArtifactType): Promise<DeclaredChange | null> => {
    const found = await locate(companionPath, type, name);
    if (!found) return null;
    if (!("dir" in found)) return trailerPublished(name, type);
    if (found.archived) {
      const anchor = path.basename(found.dir);
      const folder = slashPath(path.relative(companionPath, found.dir));
      const [published, settled] = await Promise.all([
        committed(companionPath, folder).catch(() => false),
        type.deliveryNone === true
          ? true
          : readDeliveryState(found.dir).then((state) => isPublishable(state.status)),
      ]);
      return {
        linked: { name, kind: "archived", anchor },
        facts: {
          ...base(name),
          archived: true,
          submitted: false,
          mergeSettled: settled,
          published,
        },
      };
    }
    const item = await work.find(name);
    if ("problem" in item) return missing(name, item.problem);
    let input: WorkInput;
    try {
      input = await item.input();
    } catch (error) {
      return missing(name, `${name}: ${errorMessage(error)}`);
    }
    const { progress, subject } = input;
    if (progress.state === "dropped") return missing(name, `${name} is dropped`);
    const linked: LinkedChange = { name, kind: "active", artifactType: type.name };
    if (progress.state === "submitted") {
      const settled =
        type.deliveryNone === true ||
        isPublishable(
          (await pendingOf(type)).get(name) ?? (await readDeliveryState(found.dir)).status,
        );
      return {
        linked,
        facts: {
          ...base(name),
          archived: false,
          submitted: true,
          mergeSettled: settled,
          published: false,
        },
      };
    }
    const stage = pathPosition(item.workflow, progress, subject).stage;
    if (!stage) return missing(name, `${name} is placed on no stage of ${item.path}`);
    const artifacts = subject.artifacts ?? [];
    const reviewArtifacts =
      stage.kind !== "review"
        ? []
        : stage.review === "schema"
          ? artifacts.map((artifact) => artifact.id)
          : stage.review.filter((id) => artifacts.some((artifact) => artifact.id === id));
    return {
      linked,
      facts: {
        ...base(name),
        archived: false,
        submitted: false,
        reviewArtifacts,
        mergeSettled: false,
        published: false,
        pathStage: pathStageOf(item.workflow, stage),
        ...(stage.kind === "skill" ? { pathLabel: stage.label } : {}),
      },
    };
  };

  const entries = await Promise.all(
    names.map(async (name): Promise<[string, DeclaredChange] | null> => {
      for (const type of types) {
        const resolved = await resolve(name, type);
        if (resolved) return [name, resolved];
      }
      return null;
    }),
  );
  return new Map(entries.filter((entry) => entry !== null));
}

export async function collectChangeFacts(
  companionPath: string,
  linked: readonly LinkedChange[],
  changes: readonly ActiveChangeState[],
  published: ReadonlySet<string>,
  sources: Pick<
    WorksetStageSources,
    "archiveMergeSettled" | "activeDelivery" | "submittedChanges"
  > & {
    submitted?: ReadonlySet<string>;
    /** The folders this checkout submitted; read from the companion when omitted. */
    recorded?: Record<string, SubmittedFolder>;
  } = {},
): Promise<Map<string, ChangeFacts>> {
  const submitted = sources.submitted ?? new Set<string>();
  const mergeSettled = sources.archiveMergeSettled ?? archiveMergeSettled;
  const activeByName = new Map(changes.map((change) => [change.name, change]));
  const unique = new Map(linked.map((change) => [change.name, change]));
  const deliveryOf = sources.activeDelivery ?? activeDelivery;
  const local = new Map(
    await Promise.all(
      [...unique.values()]
        .filter((change) => change.kind === "active" && activeByName.has(change.name))
        .map(
          async (change) =>
            [
              change.name,
              await deliveryOf(companionPath, change.name).catch((): ActiveDelivery => ({
                submitted: false,
                status: "unlinked",
              })),
            ] as const,
        ),
    ),
  );
  const pendingBranchStatus = new Map<string, DeliveryStatus>(
    [...local.values()].some((delivery) => delivery.submitted)
      ? (
          await (sources.submittedChanges ?? submittedChanges)(companionPath).catch(
            (): SubmittedDelivery[] => [],
          )
        ).map((change) => [change.name, change.delivery.status])
      : [],
  );
  let recordedFolders = sources.recorded;
  const recorded = () => (recordedFolders ??= readSubmittedFolders(companionPath));
  const publishedByName = new Map<string, string[]>();
  for (const anchor of [...published].toSorted().toReversed()) {
    const name = parseAnchor(anchor)?.name;
    if (name) publishedByName.set(name, [...(publishedByName.get(name) ?? []), anchor]);
  }
  const entries = await Promise.all(
    [...unique.values()].map(async (change): Promise<[string, ChangeFacts] | null> => {
      if (change.kind === "active") {
        const delivered = local.get(change.name);
        const anchors = publishedByName.get(change.name);
        const anchor =
          delivered?.submitted && delivered.specBase && anchors
            ? await publishedArchiveOf(companionPath, anchors, delivered.specBase)
            : null;
        const leftover =
          anchor &&
          (await leftoverOf(
            companionPath,
            change.name,
            anchor,
            recorded()[`${CHANGES_RELATIVE_DIR}/${change.name}`],
            submitted.has(change.name) || pendingBranchStatus.has(change.name),
          ));
        if (anchor && (leftover === "unedited" || leftover === "edited")) {
          return [
            change.name,
            {
              name: change.name,
              archived: true,
              submitted: false,
              artifactsComplete: true,
              reviewArtifacts: [],
              checkedTasks: 0,
              mergeSettled: await mergeSettled(companionPath, anchor),
              published: true,
              leftover: {
                path: `${CHANGES_RELATIVE_DIR}/${change.name}/`,
                edited: leftover === "edited",
              },
            },
          ];
        }
        const active = activeByName.get(change.name);
        if (!active) {
          if (!submitted.has(change.name)) return null;
          return [
            change.name,
            {
              name: change.name,
              archived: false,
              submitted: true,
              artifactsComplete: true,
              reviewArtifacts: [],
              checkedTasks: 0,
              mergeSettled: false,
              published: false,
            },
          ];
        }
        const delivery = local.get(change.name)!;
        return [
          change.name,
          {
            name: change.name,
            archived: false,
            submitted: delivery.submitted || submitted.has(change.name),
            artifactsComplete:
              active.artifacts.length > 0 &&
              active.artifacts.every((artifact) => artifact.status === "done"),
            reviewArtifacts: active.artifacts.map((artifact) => artifact.id),
            checkedTasks: active.completedTasks ?? 0,
            mergeSettled:
              delivery.submitted &&
              isPublishable(pendingBranchStatus.get(change.name) ?? delivery.status),
            published: false,
          },
        ];
      }
      if (change.kind === "archived") {
        return [
          change.name,
          {
            name: change.name,
            archived: true,
            submitted: false,
            artifactsComplete: true,
            reviewArtifacts: [],
            checkedTasks: 0,
            mergeSettled: await mergeSettled(companionPath, change.anchor),
            published: published.has(change.anchor),
          },
        ];
      }
      return null;
    }),
  );
  return new Map(entries.filter((entry) => entry !== null));
}
