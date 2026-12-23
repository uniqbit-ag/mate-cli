import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { activeChanges, CHANGES_RELATIVE_DIR } from "../change-layout";
import {
  JIRA_PROJECT_UPPER,
  worksetBranchPatterns,
  worksetIdInBranch,
} from "../../runtime/branch-template";
import { readOnlyBranchTemplate } from "../delivery/branches";
import { DELIVERY_FILE, isJiraKey } from "../delivery/record";
import { readFrontmatter } from "../frontmatter";

export interface ChangeLinks {
  name: string;
  dependsOn: readonly string[];
  branches: readonly string[];
}

export interface DerivedGroup {
  id: string;
  members: string[];
  record?: string;
  diagnostics: string[];
}

const WORKSET_BRANCH = /^workset\/(.+)$/;
const TICKETED = new RegExp(`^(${JIRA_PROJECT_UPPER}-\\d+)-(.+)$`);

export function worksetIdOfBranch(branch: string): string | null {
  const match = WORKSET_BRANCH.exec(branch);
  if (!match) return null;
  const rest = match[1]!;
  const ticket = TICKETED.exec(rest);
  return ticket && isJiraKey(ticket[1]!) ? ticket[2]! : rest;
}

/** The Workset id a branch name holds; null for a branch no template names. */
export type WorksetIdOf = (branch: string) => string | null;

/**
 * Reads ids by the companion's branch template, then the openspec capability's template it
 * replaces, then the default one.
 */
export async function configuredWorksetIds(companionPath: string): Promise<WorksetIdOf> {
  const { template, kinds, replaced } = await readOnlyBranchTemplate(companionPath);
  return (branch) =>
    worksetIdInBranch(template, branch, kinds) ??
    (replaced === undefined ? null : worksetIdInBranch(replaced, branch, [])) ??
    worksetIdOfBranch(branch);
}

/** Regular expression sources for the branches {@link configuredWorksetIds} reads an id from. */
export async function configuredWorksetBranches(companionPath: string): Promise<string[]> {
  const { template, kinds, replaced } = await readOnlyBranchTemplate(companionPath);
  return [
    ...new Set([
      ...worksetBranchPatterns(template, kinds),
      ...(replaced === undefined ? [] : worksetBranchPatterns(replaced, [])),
      WORKSET_BRANCH.source,
    ]),
  ];
}

function disjoint(a: readonly string[], b: readonly string[]): boolean {
  return a.length > 0 && b.length > 0 && !a.some((branch) => b.includes(branch));
}

function dependencyOrder(members: readonly string[], links: Map<string, ChangeLinks>): string[] {
  const inGroup = new Set(members);
  const ordered: string[] = [];
  const placed = new Set<string>();
  const visit = (name: string, seen: Set<string>) => {
    if (placed.has(name) || seen.has(name)) return;
    seen.add(name);
    for (const dependency of [...(links.get(name)?.dependsOn ?? [])].toSorted()) {
      if (inGroup.has(dependency)) visit(dependency, seen);
    }
    placed.add(name);
    ordered.push(name);
  };
  for (const name of [...members].toSorted()) visit(name, new Set());
  return ordered;
}

/**
 * Without a record, a team's prefix such as `feature/` also holds hand-named branches, so an id
 * read there counts only when several members give it or it names one.
 */
function branchIdsOf(
  members: readonly string[],
  links: ReadonlyMap<string, ChangeLinks>,
  idOf: WorksetIdOf,
): string[] {
  const givenBy = new Map<string, Set<string>>();
  const certain = new Set<string>(members);
  for (const name of members) {
    for (const branch of links.get(name)?.branches ?? []) {
      const id = idOf(branch);
      if (!id) continue;
      givenBy.set(id, (givenBy.get(id) ?? new Set()).add(name));
      if (WORKSET_BRANCH.test(branch)) certain.add(id);
    }
  }
  return [...givenBy]
    .filter(([id, names]) => names.size > 1 || certain.has(id))
    .map(([id]) => id)
    .toSorted();
}

export function deriveGroups(
  changes: readonly ChangeLinks[],
  records: ReadonlyMap<string, readonly string[]> = new Map(),
  idOf: WorksetIdOf = worksetIdOfBranch,
): DerivedGroup[] {
  const links = new Map(changes.map((change) => [change.name, change]));
  const parent = new Map(changes.map((change) => [change.name, change.name]));
  const find = (name: string): string => {
    let root = name;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(name, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };

  for (const change of changes) {
    for (const dependency of change.dependsOn) {
      const other = links.get(dependency);
      if (other && !disjoint(change.branches, other.branches)) union(change.name, dependency);
    }
  }
  const byBranch = new Map<string, string>();
  for (const change of changes) {
    for (const branch of change.branches) {
      const first = byBranch.get(branch);
      if (first) union(first, change.name);
      else byBranch.set(branch, change.name);
    }
  }
  const recordOf = new Map<string, string[]>();
  for (const [id, listed] of [...records].toSorted(([a], [b]) => a.localeCompare(b))) {
    const active = listed.filter((name) => links.has(name));
    for (const name of active) recordOf.set(name, [...(recordOf.get(name) ?? []), id]);
    for (const name of active.slice(1)) union(active[0]!, name);
  }

  const groups = new Map<string, string[]>();
  for (const change of changes) {
    const root = find(change.name);
    groups.set(root, [...(groups.get(root) ?? []), change.name]);
  }
  return [...groups.values()]
    .map((members): DerivedGroup => {
      const ordered = dependencyOrder(members, links);
      const diagnostics: string[] = [];
      const recordIds = [...new Set(members.flatMap((name) => recordOf.get(name) ?? []))];
      if (recordIds.length > 1) {
        diagnostics.push(`listed by several Worksets: ${recordIds.join(", ")}`);
      }
      const id = recordIds[0] ?? branchIdsOf(members, links, idOf)[0] ?? ordered[0]!;
      return {
        id,
        members: ordered,
        ...(recordIds.length > 0 ? { record: recordIds[0]! } : {}),
        diagnostics,
      };
    })
    .toSorted((a, b) => a.id.localeCompare(b.id));
}

export function dependsOnFrom(sources: readonly (string | null)[]): string[] {
  for (const source of sources) {
    if (source === null) continue;
    const list = readFrontmatter(source)?.dependsOn;
    return Array.isArray(list)
      ? list.filter((value): value is string => typeof value === "string")
      : [];
  }
  return [];
}

export function branchesFrom(source: string | null): string[] {
  if (source === null) return [];
  try {
    const document = parse(source) as { deliveries?: unknown } | null;
    const deliveries = Array.isArray(document?.deliveries) ? document.deliveries : [];
    return deliveries.flatMap((entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as { branch?: unknown }).branch === "string"
        ? [(entry as { branch: string }).branch]
        : [],
    );
  } catch {
    return [];
  }
}

export const LINK_ARTIFACTS = ["proposal.md", "specs.md", "tasks.md"] as const;

export async function readOptional(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

export async function readFolderLinks(dir: string, name: string): Promise<ChangeLinks> {
  const [artifacts, delivery] = await Promise.all([
    Promise.all(LINK_ARTIFACTS.map((artifact) => readOptional(path.join(dir, artifact)))),
    readOptional(path.join(dir, DELIVERY_FILE)),
  ]);
  return { name, dependsOn: dependsOnFrom(artifacts), branches: branchesFrom(delivery) };
}

export async function activeLinks(companionPath: string): Promise<ChangeLinks[]> {
  const root = path.join(companionPath, ...CHANGES_RELATIVE_DIR.split("/"));
  const names = await activeChanges(companionPath);
  return Promise.all(names.map((name) => readFolderLinks(path.join(root, name), name)));
}
