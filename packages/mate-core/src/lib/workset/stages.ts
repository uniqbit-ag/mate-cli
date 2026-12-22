import fs from "node:fs/promises";
import path from "node:path";

import { companionGit } from "../../runtime/companion-git";
import { readSubmittedFolders, type SubmittedFolder } from "../../runtime/companion-git-state";
import {
  contentDigest,
  folderDigest,
  OWNER_FILE,
  ownFiles,
} from "../../runtime/submitted-arrivals";
import {
  ARCHIVE_RELATIVE_DIR,
  archiveAnchors,
  archiveDirOf,
  CHANGES_RELATIVE_DIR,
  changesDirOf,
  parseAnchor,
} from "../change-layout";
import {
  type DeliveryStatus,
  isPublishable,
  readDeliveryRecord,
  readDeliveryState,
} from "../delivery/record";
import { discoverSubmitted } from "../delivery/staging/pending";
import {
  type LinkedChange,
  readWorksets,
  resolveLinkedChanges,
  type WorksetProblem,
  type WorksetRecord,
} from "./record";
import { type ChangeFacts, type DerivedWorksetStage, deriveWorksetStage } from "./stage";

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
  submittedChanges?: (companionPath: string) => Promise<SubmittedDelivery[]>;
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
): Promise<{ content: string; shared: string } | null> {
  const files = await ownFiles(
    companionGit(companionPath, { prompt: "never" }),
    companionPath,
    relative,
  );
  if (files === null || files.length === 0) return null;
  const dir = path.join(companionPath, ...relative.split("/"));
  const content = files.filter((file) => file !== DELIVERY_FILE);
  return {
    content: await folderDigest(dir, content),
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
  return pending || recorded?.content === leftover.content ? "resubmitted" : "edited";
}

async function submittedChanges(companionPath: string): Promise<SubmittedDelivery[]> {
  const discovery = await discoverSubmitted(companionPath, { fetch: false });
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
  const linked = resolveLinkedChanges(
    listing.worksets,
    changes.map((change) => change.name),
    anchors,
  );
  const facts = await collectChangeFacts(
    companionPath,
    [...linked.values()].flat(),
    changes,
    published,
    sources,
  );

  return {
    worksets: listing.worksets.map((record) => ({
      record,
      derived: deriveWorksetStage(record, linked.get(record.id) ?? [], (name) => facts.get(name)),
    })),
    problems: listing.problems,
  };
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
