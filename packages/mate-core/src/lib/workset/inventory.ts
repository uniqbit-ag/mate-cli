import path from "node:path";

import {
  archiveAnchors as listArchiveAnchors,
  changeNameOf,
  changesDirOf,
  parseAnchor,
} from "../change-layout";
import { scopedRepositories } from "../openspec-scopes";
import { activeLinks, type ChangeLinks, deriveGroups } from "./groups";
import {
  isRepositoryIdentity,
  isWorksetId,
  type LinkedChange,
  readWorksets,
  type WorksetListing,
  type WorksetRecord,
} from "./record";

export interface ActiveChangeScope {
  name: string;
  repositories: string[] | null;
}

export interface InventoryInput {
  listing: WorksetListing;
  activeChanges: ActiveChangeScope[];
  links: ChangeLinks[];
  archiveAnchors: readonly string[];
}

export interface InventoryWorkset {
  id: string;
  implicit: boolean;
  record: WorksetRecord;
  members: LinkedChange[];
  branches: string[];
  diagnostics: string[];
  actionable: boolean;
}

export interface WorkInventory {
  worksets: InventoryWorkset[];
  diagnostics: string[];
}

export function refuseSharedIds(entries: InventoryWorkset[]): InventoryWorkset[] {
  const seen = new Map<string, number>();
  for (const entry of entries) seen.set(entry.id, (seen.get(entry.id) ?? 0) + 1);
  for (const entry of entries) {
    if ((seen.get(entry.id) ?? 0) > 1) {
      entry.diagnostics.push(`another Workset is also named ${entry.id}`);
      entry.actionable = false;
    }
  }
  return entries;
}

export function activeMembers(entry: InventoryWorkset): string[] {
  return entry.members.filter((member) => member.kind === "active").map((member) => member.name);
}

export function implicitRecord(
  id: string,
  members: string[],
  repositories: string[],
): WorksetRecord {
  return {
    id,
    title: id,
    intent: "",
    repositories,
    changes: members,
    stage: "ready",
    createdAt: "",
    extra: {},
  };
}

export function worksetIdDiagnostics(id: string): string[] {
  return isWorksetId(id) ? [] : [`${id} is not a kebab-case name and cannot name a Workset`];
}

function scopeDiagnostics(change: ActiveChangeScope): string[] {
  if (change.repositories === null) return [`the scopes of ${change.name} cannot be read`];
  if (change.repositories.length === 0) return [`${change.name} names no scoped repository`];
  const invalid = change.repositories.find((repository) => !isRepositoryIdentity(repository));
  return invalid
    ? [`${change.name} scopes ${JSON.stringify(invalid)}, which is no org/repository`]
    : [];
}

export function buildInventory(input: InventoryInput): WorkInventory {
  const { listing } = input;
  const active = new Map(input.activeChanges.map((change) => [change.name, change]));
  const linksOf = new Map(input.links.map((links) => [links.name, links]));
  const newestArchive = new Map<string, string>();
  for (const anchor of input.archiveAnchors.toSorted()) {
    const parsed = parseAnchor(anchor);
    if (parsed) newestArchive.set(parsed.name, anchor);
  }
  const records = new Map(listing.worksets.map((record) => [record.id, record]));
  const listedBy = new Map(
    listing.worksets.map((record) => [record.id, record.changes.map(changeNameOf)] as const),
  );
  const groups = deriveGroups(
    input.links.filter((links) => active.has(links.name)),
    listedBy,
  );
  const grouped = new Set(
    [...listedBy].filter(([, names]) => names.some((name) => active.has(name))).map(([id]) => id),
  );
  const unreadable = listing.problems.length > 0;
  const entries: InventoryWorkset[] = [];
  const pastMember = (name: string): LinkedChange => {
    const anchor = newestArchive.get(name);
    return anchor ? { name, kind: "archived", anchor } : { name, kind: "missing" };
  };

  for (const group of groups) {
    const record = group.record ? records.get(group.record) : undefined;
    const members: LinkedChange[] = group.members.map((name) => ({ name, kind: "active" }));
    for (const name of listedBy.get(group.record ?? "") ?? []) {
      if (!active.has(name)) members.push(pastMember(name));
    }
    const scopes = group.members.map((name) => active.get(name)!);
    const repositories = [
      ...new Set(scopes.flatMap((scope) => scope.repositories ?? [])),
    ].toSorted();
    const diagnostics = [
      ...group.diagnostics,
      ...scopes.flatMap(scopeDiagnostics),
      ...worksetIdDiagnostics(group.id),
    ];
    if (!record && records.has(group.id)) {
      diagnostics.push(
        `Scratchpad idea ${group.id} and change ${group.id} collide; rename one of them`,
      );
    }
    if (unreadable && !record) {
      diagnostics.push("some Scratchpad records cannot be read, so grouping is uncertain");
    }
    entries.push({
      id: group.id,
      implicit: !record,
      record: record ?? implicitRecord(group.id, group.members, repositories),
      members,
      branches: [...new Set(group.members.flatMap((name) => linksOf.get(name)?.branches ?? []))],
      diagnostics,
      actionable: diagnostics.length === 0,
    });
  }

  for (const record of listing.worksets) {
    if (grouped.has(record.id)) continue;
    const members = record.changes.map(changeNameOf).map(pastMember);
    const diagnostics = members
      .filter((member) => member.kind === "missing")
      .map((member) => `${member.name} is neither active nor archived`);
    entries.push({
      id: record.id,
      implicit: false,
      record,
      members,
      branches: [],
      diagnostics,
      actionable: diagnostics.length === 0,
    });
  }

  return {
    worksets: refuseSharedIds(entries).toSorted((a, b) => a.id.localeCompare(b.id)),
    diagnostics: listing.problems.map((problem) => `${problem.path}: ${problem.reason}`),
  };
}

export async function readWorkInventory(companionPath: string): Promise<WorkInventory> {
  const [listing, links, anchors] = await Promise.all([
    readWorksets(companionPath),
    activeLinks(companionPath),
    listArchiveAnchors(companionPath),
  ]);
  const activeChanges = await Promise.all(
    links.map(async ({ name }): Promise<ActiveChangeScope> => {
      try {
        return {
          name,
          repositories: await scopedRepositories(path.join(changesDirOf(companionPath), name)),
        };
      } catch {
        return { name, repositories: null };
      }
    }),
  );
  return buildInventory({ listing, activeChanges, links, archiveAnchors: anchors });
}
