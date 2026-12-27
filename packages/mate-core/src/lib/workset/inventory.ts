import path from "node:path";

import {
  archiveAnchors as listArchiveAnchors,
  changeNameOf,
  changesDirOf,
  parseAnchor,
} from "../change-layout";
import { workingRepositories } from "../openspec-scopes";
import {
  activeLinks,
  type ChangeLinks,
  configuredWorksetIds,
  deriveGroups,
  type WorksetIdOf,
} from "./groups";
import {
  isRepositoryIdentity,
  isWorksetId,
  type LinkedChange,
  readWorksets,
  type WorksetListing,
  type WorksetRecord,
} from "./record";
import { missingProblem } from "./stage";
import { type DeclaredChange, type DeclaredChangeSources, declaredChanges } from "./stages";

export interface ActiveChangeScope {
  name: string;
  repositories: string[] | null;
}

export interface InventoryInput {
  listing: WorksetListing;
  activeChanges: ActiveChangeScope[];
  links: ChangeLinks[];
  archiveAnchors: readonly string[];
  /** The default branch template's ids when absent. */
  idOf?: WorksetIdOf;
  /** Members a declared artifact type holds, by name. */
  declared?: ReadonlyMap<string, DeclaredChange>;
}

export interface InventoryWorkset {
  id: string;
  implicit: boolean;
  record: WorksetRecord;
  members: LinkedChange[];
  branches: string[];
  diagnostics: string[];
  /** The diagnostics about change scopes, which proposing the changes settles. */
  scopeProblems?: readonly string[];
  actionable: boolean;
}

export interface WorkInventory {
  worksets: InventoryWorkset[];
  diagnostics: string[];
  /** Members a declared artifact type holds, by name, with their facts. */
  declared: ReadonlyMap<string, DeclaredChange>;
  /** Reads the Workset id from a branch, as the companion names branches. */
  idOf?: WorksetIdOf;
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

export { activeMembers } from "./members";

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
    input.idOf,
  );
  const grouped = new Set(
    [...listedBy].filter(([, names]) => names.some((name) => active.has(name))).map(([id]) => id),
  );
  const unreadable = listing.problems.length > 0;
  const entries: InventoryWorkset[] = [];
  const pastMember = (name: string): LinkedChange => {
    const anchor = newestArchive.get(name);
    if (anchor) return { name, kind: "archived", anchor };
    return input.declared?.get(name)?.linked ?? { name, kind: "missing" };
  };

  const sharedDeclaredDiagnostics = (members: readonly LinkedChange[]): string[] =>
    members.flatMap((member) => {
      if (member.kind !== "active" || member.artifactType === undefined) return [];
      const ids = [...listedBy]
        .filter(([, names]) => names.includes(member.name))
        .map(([id]) => id);
      return ids.length > 1
        ? [`${member.name} is listed by several Worksets: ${ids.join(", ")}`]
        : [];
    });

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
    const scopeProblems = scopes.flatMap(scopeDiagnostics);
    const diagnostics = [
      ...group.diagnostics,
      ...scopeProblems,
      ...sharedDeclaredDiagnostics(members),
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
      scopeProblems,
      actionable: diagnostics.length === 0,
    });
  }

  for (const record of listing.worksets) {
    if (grouped.has(record.id)) continue;
    const members = record.changes.map(changeNameOf).map(pastMember);
    const diagnostics = [
      ...members.flatMap((member) => (member.kind === "missing" ? [missingProblem(member)] : [])),
      ...sharedDeclaredDiagnostics(members),
    ];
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
    declared: input.declared ?? new Map(),
    ...(input.idOf ? { idOf: input.idOf } : {}),
  };
}

export async function readWorkInventory(
  companionPath: string,
  sources: DeclaredChangeSources = {},
): Promise<WorkInventory> {
  const [listing, links, anchors, idOf] = await Promise.all([
    readWorksets(companionPath),
    activeLinks(companionPath),
    listArchiveAnchors(companionPath),
    configuredWorksetIds(companionPath),
  ]);
  const activeChanges = await Promise.all(
    links.map(async ({ name }): Promise<ActiveChangeScope> => {
      try {
        return {
          name,
          repositories: await workingRepositories(path.join(changesDirOf(companionPath), name)),
        };
      } catch {
        return { name, repositories: null };
      }
    }),
  );
  const known = new Set([...links.map((link) => link.name), ...anchors.map(changeNameOf)]);
  const unresolved = [
    ...new Set(listing.worksets.flatMap((record) => record.changes.map(changeNameOf))),
  ].filter((name) => !known.has(name));
  const declared = await declaredChanges(companionPath, unresolved, sources);
  return buildInventory({ listing, activeChanges, links, archiveAnchors: anchors, declared, idOf });
}
