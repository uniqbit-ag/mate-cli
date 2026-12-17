import type { DeliveryEnvironment } from "../../../../lib/delivery/environment";
import { sameRepository, type MergeState } from "../../../../lib/delivery/record";
import type { DeliveryEdit } from "../../../../lib/delivery/record-delivery";
import type { Options } from "../../../options";

/** `--branch` with `--direct`, or `--not-applicable`, as `artifact link` and `archive` take them. */
export interface BranchFlags {
  branch?: string;
  direct: boolean;
  notApplicable?: string;
}

export function branchFlagsFrom(options: Options): BranchFlags {
  return {
    branch: options.value("--branch"),
    direct: options.has("--direct"),
    notApplicable: options.value("--not-applicable"),
  };
}

export const DIRECT_NEEDS_BRANCH = "mate: --direct records a direct delivery and needs --branch.";

/** The delivery edit the branch flags ask for; `--branch` wins over `--not-applicable`. */
export function deliveryEditFrom(flags: BranchFlags): DeliveryEdit["delivery"] {
  if (flags.branch !== undefined) return { branch: flags.branch, direct: flags.direct };
  if (flags.notApplicable !== undefined) return { notApplicable: flags.notApplicable };
  return undefined;
}

/** Refuses an option given twice, where taking the last value would record the wrong delivery. */
export function repeatedOptionError(
  options: Options,
  names: readonly string[],
): string | undefined {
  const name = names.find((option) => options.values(option).length > 1);
  return name === undefined ? undefined : `mate: ${name} takes exactly one value.`;
}

/** Every `--repository <org/repo>` given, or the refusal for a malformed one. */
export function repositoriesFlag(options: Options): { repositories: string[] } | { error: string } {
  const repositories = options.values("--repository");
  if (repositories.some((repository) => !/^[\w.-]+(?:\/[\w.-]+)+$/.test(repository))) {
    return {
      error:
        "mate: --repository expects a repository path such as <org/repo> or <group/subgroup/repo>.",
    };
  }
  return { repositories };
}

/** `--repository <org/repo>`, or the refusal for a malformed one. */
export function repositoryFlag(options: Options): { repository?: string } | { error: string } {
  const named = repositoriesFlag(options);
  if ("error" in named) return named;
  const repository = named.repositories.at(-1);
  return repository === undefined ? {} : { repository };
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
  "--confirm-merged": "merged",
  "--confirm-open": "open",
  "--confirm-dropped": "closed-unmerged",
};

/** The user's answer from `--confirm-*`, or the refusal for more than one. */
export function confirmFlag(options: Options): { confirm?: MergeState } | { error: string } {
  const given = Object.keys(CONFIRMATIONS).filter((name) => options.has(name));
  if (given.length > 1) {
    return { error: "mate: pass one of --confirm-merged, --confirm-open, or --confirm-dropped." };
  }
  return given.length === 1 ? { confirm: CONFIRMATIONS[given[0]] } : {};
}
