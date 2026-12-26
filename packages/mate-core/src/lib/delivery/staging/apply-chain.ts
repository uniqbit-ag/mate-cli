import { nulPaths, type CompanionGit } from "../../../runtime/companion-git";
import { inboxText, inboxTextUpTo } from "../../../runtime/pending-records";
import type { ArtifactType, ValidationFailure } from "./artifact-type";
import { resubmitAccepts, sourcePathOf, staleParts, STALE_SCAN_LIMIT } from "./pending";
import type { DeltaFailure } from "./replay";
import { stageIncludingIgnored } from "./worktree";

/** A change to apply, with the commit its delta was written against (null: unknown). */
export interface ChainMember {
  name: string;
  base: string | null;
}

/** A `stale` failure holds every stale part of that change, up to {@link STALE_SCAN_LIMIT}. */
export type ChainFailure =
  | { kind: "stale"; change: string; parts: [DeltaFailure, ...DeltaFailure[]] }
  | { kind: "apply"; change: string; failure?: DeltaFailure; detail: string }
  | { kind: "invalid"; change: string | null; failure: ValidationFailure };

export interface AppliedChain {
  records: string[];
  /** Files the chain changed against `start`, removals left out. */
  changed: string[];
}

export interface ApplyChainOptions {
  type: ArtifactType;
  /** Git in the checkout `dir`. */
  work: CompanionGit;
  dir: string;
  /** In order; each source folder is in `dir` and in `ref`. */
  members: readonly ChainMember[];
  /** A commit holding the members' folders, which the stale check reads. */
  ref: string;
  /** The default tip the chain starts from; only what others changed since a base is stale. */
  start: string;
}

async function tree(work: CompanionGit): Promise<string> {
  await stageIncludingIgnored(work);
  return (await work.run(["write-tree"])).stdout.trim();
}

async function changedBetween(work: CompanionGit, from: string, to: string): Promise<string[]> {
  const diff = await work.run([
    "diff-tree",
    "-r",
    "-z",
    "--name-only",
    "--no-renames",
    "--diff-filter=d",
    from,
    to,
  ]);
  return nulPaths(diff.stdout);
}

/**
 * A group's earlier changes never make a later one stale. Leaves the result in the working tree
 * and index, uncommitted.
 */
export async function applyChain(options: ApplyChainOptions): Promise<AppliedChain | ChainFailure> {
  const { type, work, dir, members, ref, start } = options;
  const startTree = (await work.run(["rev-parse", `${start}^{tree}`])).stdout.trim();
  let previous = startTree;
  const owners = new Map<string, string>();
  const records: string[] = [];
  for (const member of members) {
    const [first, ...rest] = member.base
      ? await staleParts(type, work, ref, sourcePathOf(type, member.name), member.base, start)
      : [];
    if (first) return { kind: "stale", change: member.name, parts: [first, ...rest] };
    const applied = await type.apply(dir, member.name);
    if (!applied.ok) {
      return {
        kind: "apply",
        change: member.name,
        detail: applied.detail,
        ...(applied.failure ? { failure: applied.failure } : {}),
      };
    }
    records.push(applied.record);
    const next = await tree(work);
    for (const file of await changedBetween(work, previous, next)) owners.set(file, member.name);
    previous = next;
  }
  const changed = await changedBetween(work, startTree, previous);
  const invalid = type.validate ? await type.validate(dir, changed) : null;
  if (invalid) {
    return { kind: "invalid", change: owners.get(invalid.path) ?? null, failure: invalid };
  }
  return { records, changed };
}

export function isChainFailure(result: AppliedChain | ChainFailure): result is ChainFailure {
  return "kind" in result;
}

export function failurePaths(
  failure: ChainFailure,
  pathOf: (capability: string) => string,
): string[] {
  if (failure.kind === "invalid") return [failure.failure.path];
  if (failure.kind === "stale") {
    return [...new Set(failure.parts.map((part) => pathOf(part.capability)))];
  }
  return failure.failure ? [pathOf(failure.failure.capability)] : [];
}

/** Fits OpenSpec 1.15's longest archive refusal: three quoted lines of 200 characters plus its advice. */
const ARCHIVE_REASON_LIMIT = 2000;

export function describeFailure(
  failure: ChainFailure,
  defaultBranch: string,
  { withArchiveRefusal = false }: { withArchiveRefusal?: boolean } = {},
): string {
  if (failure.kind === "invalid") {
    return `${inboxText(failure.failure.path)} is invalid once applied to ${defaultBranch} (${inboxText(failure.failure.detail)})`;
  }
  const change = inboxText(failure.change);
  if (failure.kind === "stale") {
    return `${change}: ${partList(failure.parts)} changed on ${defaultBranch} since the delta was written`;
  }
  if (!failure.failure) {
    return `${change}: it no longer applies to ${defaultBranch} (${inboxTextUpTo(failure.detail, ARCHIVE_REASON_LIMIT)})`;
  }
  const { capability, requirement, reason } = failure.failure;
  const refusal = withArchiveRefusal
    ? ` (${inboxTextUpTo(failure.detail, ARCHIVE_REASON_LIMIT)})`
    : "";
  return `${change}: its ${inboxText(capability)} delta for "${inboxText(requirement)}" no longer applies to ${defaultBranch}${reason ? ` (${inboxText(reason)})` : ""}${refusal}`;
}

/** `value` as one POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function submitCommand(names: readonly string[]): string {
  return `\`mate artifact submit${names.map((name) => ` ${shellQuote(name)}`).join("")}\``;
}

function partList(parts: readonly DeltaFailure[]): string {
  return parts
    .map((part) => `"${inboxText(part.requirement)}" in ${inboxText(part.capability)}`)
    .join(", ");
}

const printable = (name: string): boolean => inboxText(name) === name;

function resolveCommand(change: string, overwritten: readonly DeltaFailure[]): string | null {
  const resolvable = (part: DeltaFailure): boolean =>
    printable(part.capability) &&
    printable(part.requirement) &&
    part.versions !== undefined &&
    part.versions.ours !== null &&
    part.versions.theirs !== null;
  if (overwritten.length === 0 || !printable(change) || !overwritten.every(resolvable)) {
    return null;
  }
  const triples = overwritten.map((part, index) => {
    const file = overwritten.length > 1 ? `<file${index + 1}>` : "<file>";
    return ` --capability ${shellQuote(part.capability)} --requirement ${shellQuote(part.requirement)} --file ${file}`;
  });
  return `\`mate artifact resolve ${shellQuote(change)}${triples.join("")}\``;
}

/**
 * With `resubmit`, the changes a submit named, the remedy ends with submitting them again instead
 * of publishing.
 */
export function failureRemedy(failure: ChainFailure, resubmit?: readonly string[]): string {
  const stale = failure.kind === "stale" ? failure : null;
  const removed = stale?.parts.some((part) => part.versions?.theirs === null) ?? false;
  const accepts = stale !== null && !removed && resubmitAccepts(stale.parts);
  const overwritten = stale?.parts.filter((part) => part.overwrites !== false) ?? [];
  const resolve = stale && !removed ? resolveCommand(stale.change, overwritten) : null;
  if (stale && resolve) {
    const next = resubmit ? `run ${submitCommand(resubmit)} again` : "publish again";
    const more =
      stale.parts.length >= STALE_SCAN_LIMIT
        ? " (add a triple per requirement it reports unresolved)"
        : "";
    const rest = stale.parts.filter((part) => !overwritten.includes(part));
    const accepted =
      rest.length > 0 ? ` That also accepts what the delta does to ${partList(rest)}.` : "";
    return `Resolve it from any machine: write each requirement's body as it should read (without its \`### Requirement:\` heading) to a file, run ${resolve}${more}, then ${next}.${accepted}`;
  }
  const change = failure.change === null ? "the change that changes it" : inboxText(failure.change);
  const keep = !accepts
    ? ""
    : (stale?.parts.length ?? 0) > 1
      ? " To keep what the delta does to them, submit it again unchanged: that accepts the conflict."
      : " To keep it as it is, submit it again unchanged: that accepts the conflict.";
  const others = resubmit?.filter((name) => name !== failure.change) ?? [];
  const next = !resubmit
    ? ", then publish again"
    : others.length > 0
      ? `, then run ${submitCommand(others)} again`
      : "";
  return `Fix the delta spec of ${change}, submit it again with \`mate artifact submit\`${next}.${keep}`;
}
