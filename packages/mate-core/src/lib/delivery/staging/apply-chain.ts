import { nulPaths, type CompanionGit } from "../../../runtime/companion-git";
import { inboxText } from "../../../runtime/pending-records";
import type { ArtifactType, ValidationFailure } from "./artifact-type";
import { resubmitAccepts, sourcePathOf, staleParts, STALE_SCAN_LIMIT } from "./pending";
import type { DeltaFailure } from "./replay";

/** A change to apply, with the commit its delta was written against (null: unknown). */
export interface ChainMember {
  name: string;
  base: string | null;
}

/**
 * Why a chain cannot be applied, with the change that failed when known. A `stale` failure holds
 * every stale part of that change in `parts`, up to {@link STALE_SCAN_LIMIT}; `failure` is the first.
 */
export type ChainFailure =
  | { kind: "stale"; change: string; failure: DeltaFailure; parts: DeltaFailure[] }
  | { kind: "apply"; change: string; failure?: DeltaFailure; detail: string }
  | { kind: "invalid"; change: string | null; failure: ValidationFailure };

export interface AppliedChain {
  /** The record each change became, in order. */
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
  // Forced, as submit adds: an archived file the publisher's ignore rules match must not drop out.
  await work.run(["add", "-f", "-A"]);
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
 * Applies `members` in order in the checkout `dir`, as publication and the projection do: each
 * change's stale check against its base, then its type's `apply`; then the type validates the
 * changed files. A group's earlier changes never make a later one stale. Leaves the result in
 * the working tree and index, uncommitted.
 */
export async function applyChain(options: ApplyChainOptions): Promise<AppliedChain | ChainFailure> {
  const { type, work, dir, members, ref, start } = options;
  const startTree = (await work.run(["rev-parse", `${start}^{tree}`])).stdout.trim();
  let previous = startTree;
  const owners = new Map<string, string>();
  const records: string[] = [];
  for (const member of members) {
    // A part someone changed since goes to a human: applying would overwrite that change.
    const stale = member.base
      ? // oxlint-disable-next-line no-await-in-loop -- each change applies on the one before
        await staleParts(type, work, ref, sourcePathOf(type, member.name), member.base, start)
      : [];
    if (stale[0]) return { kind: "stale", change: member.name, failure: stale[0], parts: stale };
    // oxlint-disable-next-line no-await-in-loop -- same change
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
    // oxlint-disable-next-line no-await-in-loop -- same change
    const next = await tree(work);
    // oxlint-disable-next-line no-await-in-loop -- same change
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

/** True for a {@link ChainFailure}. */
export function isChainFailure(result: AppliedChain | ChainFailure): result is ChainFailure {
  return "kind" in result;
}

/** Paths a failure concerns: the specs its deltas name, or the invalid file. */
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

/**
 * What a failure means, for messages and the recorded block. Names and details come from
 * teammates' specs, so each is printed as {@link inboxText}.
 */
export function describeFailure(failure: ChainFailure, defaultBranch: string): string {
  if (failure.kind === "invalid") {
    return `${inboxText(failure.failure.path)} is invalid once applied to ${defaultBranch} (${inboxText(failure.failure.detail)})`;
  }
  const change = inboxText(failure.change);
  if (failure.kind === "stale") {
    return `${change}: ${partList(failure.parts)} changed on ${defaultBranch} since the delta was written`;
  }
  if (!failure.failure) {
    return `${change}: it no longer applies to ${defaultBranch} (${inboxText(failure.detail)})`;
  }
  const { capability, requirement, reason } = failure.failure;
  return `${change}: its ${inboxText(capability)} delta for "${inboxText(requirement)}" no longer applies to ${defaultBranch}${reason ? ` (${inboxText(reason)})` : ""}`;
}

/** `value` as one POSIX shell word: names come from teammates' specs. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** `mate artifact submit` for `names`, each quoted as one shell word. */
function submitCommand(names: readonly string[]): string {
  return `\`mate artifact submit${names.map((name) => ` ${shellQuote(name)}`).join("")}\``;
}

/** Stale parts as `"requirement" in capability`, printed as {@link inboxText}. */
function partList(parts: readonly DeltaFailure[]): string {
  return parts
    .map((part) => `"${inboxText(part.requirement)}" in ${inboxText(part.capability)}`)
    .join(", ");
}

/** A name that does not print as it is cannot be passed on a command line. */
const printable = (name: string): boolean => inboxText(name) === name;

/**
 * One `mate artifact resolve` call with a triple per part of `failure` that the delta
 * overwrites; null when none is overwritten or one cannot be resolved.
 */
function resolveCommand(failure: Extract<ChainFailure, { kind: "stale" }>): string | null {
  const overwritten = failure.parts.filter((part) => part.overwrites !== false);
  const resolvable = (part: DeltaFailure): boolean =>
    printable(part.capability) &&
    printable(part.requirement) &&
    part.versions !== undefined &&
    part.versions.ours !== null &&
    part.versions.theirs !== null;
  if (overwritten.length === 0 || !printable(failure.change) || !overwritten.every(resolvable)) {
    return null;
  }
  const triples = overwritten.map((part, index) => {
    const file = overwritten.length > 1 ? `<file${index + 1}>` : "<file>";
    return ` --capability ${shellQuote(part.capability)} --requirement ${shellQuote(part.requirement)} --file ${file}`;
  });
  return `\`mate artifact resolve ${shellQuote(failure.change)}${triples.join("")}\``;
}

/**
 * How to get past a failure. With `resubmit`, the changes a submit named, the remedy ends with
 * submitting them again instead of publishing: submit's pre-flight found the failure. Submitting
 * again unchanged is offered only when that accepts the block, by submit's own rule.
 */
export function failureRemedy(failure: ChainFailure, resubmit?: readonly string[]): string {
  const stale = failure.kind === "stale" ? failure : null;
  const accepts = stale !== null && resubmitAccepts(stale.parts);
  const resolve = stale && !accepts ? resolveCommand(stale) : null;
  if (stale && resolve) {
    const next = resubmit ? `run ${submitCommand(resubmit)} again` : "publish again";
    // At the scan limit, resolve may find more than the scan named.
    const more =
      stale.parts.length >= STALE_SCAN_LIMIT
        ? " (add a triple per requirement it reports unresolved)"
        : "";
    const rest = stale.parts.filter((part) => part.overwrites === false);
    const accepted =
      rest.length > 0 ? ` That also accepts what the delta does to ${partList(rest)}.` : "";
    return `Resolve it from any machine: write each requirement's body as it should read (without its \`### Requirement:\` heading) to a file, run ${resolve}${more}, then ${next}.${accepted}`;
  }
  const change = failure.change === null ? "the change that changes it" : inboxText(failure.change);
  const keep = accepts
    ? " To keep it as it is, submit it again unchanged: that accepts the conflict."
    : "";
  // Submitting the fixed change runs the pre-flight again; only other named changes need a rerun.
  const others = resubmit?.filter((name) => name !== failure.change) ?? [];
  const next = !resubmit
    ? ", then publish again"
    : others.length > 0
      ? `, then run ${submitCommand(others)} again`
      : "";
  return `Fix the delta spec of ${change}, submit it again with \`mate artifact submit\`${next}.${keep}`;
}
