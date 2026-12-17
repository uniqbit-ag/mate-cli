import type { DeliveryEnvironment } from "../../../../lib/delivery/environment";
import { sameRepository, type MergeState } from "../../../../lib/delivery/record";
import type { DeliveryEdit } from "../../../../lib/delivery/record-delivery";
import { type CliFlags, malformedValueFlag, stringFlag } from "../../../parse-flags";

/** `--branch` with `--direct`, or `--not-applicable`, as `artifact link` and `archive` take them. */
export interface BranchFlags {
  branch?: string;
  direct: boolean;
  notApplicable?: string;
}

export function branchFlagsFrom(flags: CliFlags): BranchFlags {
  return {
    branch: stringFlag(flags.branch),
    direct: flags.direct === true,
    notApplicable: stringFlag(flags["not-applicable"]),
  };
}

export const DIRECT_NEEDS_BRANCH = "mate: --direct records a direct delivery and needs --branch.";

/** The delivery edit the branch flags ask for; `--branch` wins over `--not-applicable`. */
export function deliveryEditFrom(flags: BranchFlags): DeliveryEdit["delivery"] {
  if (flags.branch !== undefined) return { branch: flags.branch, direct: flags.direct };
  if (flags.notApplicable !== undefined) return { notApplicable: flags.notApplicable };
  return undefined;
}

/** Refuses a value flag given bare or repeated, which would otherwise read as absent. */
export function valueFlagError(flags: CliFlags, names: readonly string[]): string | undefined {
  const name = malformedValueFlag(flags, names);
  return name === undefined ? undefined : `mate: --${name} takes exactly one value.`;
}

/** `--repository <org/repo>`, or the refusal for a malformed one. */
export function repositoryFlag(flags: CliFlags): { repository?: string } | { error: string } {
  const repository = stringFlag(flags.repository);
  if (repository !== undefined && !/^[\w.-]+(?:\/[\w.-]+)+$/.test(repository)) {
    return {
      error:
        "mate: --repository expects a repository path such as <org/repo> or <group/subgroup/repo>.",
    };
  }
  return repository === undefined ? {} : { repository };
}

/** Every `--repository <org/repo>` given, or the refusal for a malformed one. */
export function repositoriesFlag(flags: CliFlags): { repositories: string[] } | { error: string } {
  const given = flags.repository;
  if (given === undefined) return { repositories: [] };
  const values = Array.isArray(given) ? given : [given];
  const repositories: string[] = [];
  for (const value of values) {
    const parsed = repositoryFlag({ repository: value });
    if ("error" in parsed) return parsed;
    if (parsed.repository === undefined) {
      return { error: "mate: --repository takes a value such as <org/repo>." };
    }
    repositories.push(parsed.repository);
  }
  return { repositories };
}

/** GitHub slugs are case-insensitive; the Working Repository's own spelling keeps one delivery. */
export function canonicalRepository(
  environment: DeliveryEnvironment,
  requested: string | undefined,
): string | undefined {
  const own = environment.workingRepo?.slug;
  return own && requested !== undefined && sameRepository(requested, own) ? own : requested;
}

const CONFIRMATIONS: Record<string, MergeState> = {
  "confirm-merged": "merged",
  "confirm-open": "open",
  "confirm-dropped": "closed-unmerged",
};

/** Presence flags carrying the user's merge answer. */
export const CONFIRM_FLAGS: readonly string[] = Object.keys(CONFIRMATIONS);

/** The user's answer from `--confirm-*`, or the refusal for more than one. */
export function confirmFlag(flags: CliFlags): { confirm?: MergeState } | { error: string } {
  const given = CONFIRM_FLAGS.filter((flag) => flags[flag] === true);
  if (given.length > 1) {
    return { error: "mate: pass one of --confirm-merged, --confirm-open, or --confirm-dropped." };
  }
  return given.length === 1 ? { confirm: CONFIRMATIONS[given[0]] } : {};
}
