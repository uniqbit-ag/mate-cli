import { commandError, warning } from "../../../output";
import { print } from "../../../print";
import { TICKETS_OFF } from "../../../../lib/delivery/branches";
import type { Delivery, UnscopedDelivery } from "../../../../lib/delivery/record";
import type { BranchOutcome } from "../../../../lib/delivery/refresh";
import type { DeliveryRefusal } from "../../../../lib/delivery/record-delivery";
import { withLinkedCompanionHints } from "../../shared/companion-selection";

export interface CommandOutput {
  emitOut: (line: string) => void;
  emitErr: (line: string) => void;
  warn: (message: string) => void;
  /** Only prints: the command sets its own exit code. */
  error: (message: string) => void;
}

export function commandOutput(deps: {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}): CommandOutput {
  const emitOut = deps.stdout ?? ((line: string) => print.info(line));
  const emitErr = deps.stderr ?? ((line: string) => print.note(line));
  return {
    emitOut,
    emitErr,
    warn: (message) => emitErr(warning(message)),
    error: (message) => emitErr(commandError(message)),
  };
}

/** One delivery as `<repository>  <branch or reason>  <merge>  <pr>`. */
export function renderDelivery(delivery: Delivery): string {
  if (delivery.notApplicable !== undefined) {
    return `  ${delivery.repository}  not applicable: ${delivery.notApplicable}`;
  }
  const branch = `${delivery.branch ?? "?"}${delivery.direct ? " [direct]" : ""}`;
  const merge = delivery.merge
    ? `${delivery.merge.state} (${delivery.merge.source})`
    : "no merge recorded";
  const pr = delivery.pr ? `  ${delivery.pr}` : "";
  return `  ${delivery.repository}  ${branch}  ${merge}${pr}`;
}

/** Lines for a refresh outcome that needs an answer or carries a failed fetch. */
export function renderOutcome(outcome: BranchOutcome): string[] {
  const lines: string[] = [];
  if (outcome.fetch && !outcome.fetch.ok) {
    lines.push(
      `  ${outcome.branch}: ${outcome.fetch.message ?? "git fetch failed"}; local refs used`,
    );
  }
  if (!outcome.needsAnswer) return lines;
  if (outcome.answerReason === "likely-merged" && outcome.suggestion) {
    const { style, commit } = outcome.suggestion;
    lines.push(
      `  ${outcome.branch}: likely merged (${style}, ${commit.slice(0, 12)}); needs your confirmation`,
    );
  } else if (outcome.answerReason === "empty-branch") {
    lines.push(
      `  ${outcome.branch}: has no commits of its own, so nothing of it is merged; needs an answer`,
    );
  } else if (outcome.answerReason === "not-on-default" && outcome.fetch?.branchUnpushed) {
    lines.push(`  ${outcome.branch}: never pushed and not on the default branch; needs an answer`);
  } else if (outcome.answerReason === "not-on-default" && outcome.fetch?.branchDeleted) {
    lines.push(
      `  ${outcome.branch}: deleted on the remote and its commits are not on this machine, so Git cannot check it; needs an answer`,
    );
  } else if (outcome.answerReason === "not-on-default") {
    const fetched = outcome.fetchedAt ? `last fetch ${outcome.fetchedAt}` : "never fetched";
    lines.push(`  ${outcome.branch}: not on the default branch (${fetched}); needs an answer`);
  } else if (outcome.answerReason === "branch-deleted") {
    lines.push(
      `  ${outcome.branch}: deleted on the remote and not on the default branch; merged, or drop it?`,
    );
  } else if (outcome.answerReason === "no-checkout") {
    lines.push(
      `  ${outcome.branch}: ${outcome.repository} is not linked on this machine; needs an answer`,
    );
  } else {
    lines.push(`  ${outcome.branch}: needs an answer (${outcome.answerReason})`);
  }
  return lines;
}

export async function refusalWithHints(
  message: string,
  refusal: DeliveryRefusal,
  inUse: string,
): Promise<string> {
  if (refusal.reason !== "unknown-change" && refusal.reason !== "missing-folder") return message;
  return withLinkedCompanionHints(message, refusal.change, inUse);
}

/** Wording for the refusals `link` and `archive` share; `unknown-change` names each command. */
export function sharedRefusalMessage(
  refusal: Exclude<DeliveryRefusal, { reason: "unknown-change" }>,
): string {
  if (refusal.reason === "no-repository") {
    return "mate: the Working Repository has no origin remote to identify it; pass --repository <org/repo>.";
  }
  if (refusal.reason === "umbrella-repository") {
    const named =
      refusal.scoped.length > 0
        ? `the change is scoped to its children ${refusal.scoped.join(", ")}`
        : `the change is scoped to none of its children (${refusal.children.join(", ")})`;
    return `mate: the Working Repository ${refusal.umbrella} is an Umbrella Repository and ${named}; pass --repository <org/repo>.`;
  }
  if (refusal.reason === "mixed-types") {
    return `mate: the Delivery Group ${refusal.group} holds changes of the artifact types ${refusal.types.join(", ")}; submit takes a group of one type. Give the changes of each type their own Delivery Branch, then submit again.`;
  }
  if (refusal.reason === "tickets-off") {
    return `mate: ${TICKETS_OFF}`;
  }
  if (refusal.reason === "delivery-none") {
    return `mate: ${refusal.change} is a ${refusal.type} change, and the type ${refusal.type} touches no Working Repository (delivery: none); it takes no delivery branch. Nothing was recorded.`;
  }
  if (refusal.reason === "missing-folder") {
    return `mate: ${refusal.change} has no change folder at ${refusal.path}; a skill of its stage creates it.`;
  }
  if (refusal.reason === "no-resolved-branch") {
    const reasons = refusal.diagnostics.length > 0 ? ` (${refusal.diagnostics.join(" ")})` : "";
    return `mate: ${refusal.change} has no Delivery Branch to name with a ticket${reasons}; pass --branch instead.`;
  }
  if (refusal.reason === "settled-delivery") {
    return `mate: ${refusal.change} records ${refusal.delivery} for ${refusal.repository}; a ticket does not replace it, pass --branch to relink.`;
  }
  if (refusal.reason === "uncommitted-work") {
    return `mate: ${refusal.change} is not submitted: ${refusal.branch} counts or is suggested as merged in ${refusal.repository}, but ${refusal.worktree} holds uncommitted changes to tracked files. Commit or stash them, then submit again.`;
  }
  if (refusal.reason === "empty-delivery-branch") {
    return `mate: ${refusal.change} is not submitted: ${refusal.branch} has no commits of its own in ${refusal.repository}, so it delivers nothing. Commit the work on ${refusal.branch} first, or record the repository as not applicable with --repository ${refusal.repository} --not-applicable "<reason>", then submit again.`;
  }
  if (refusal.reason === "protected-branch") {
    return `mate: ${refusal.branch} is a protected branch (${refusal.protection}); record it only as an explicit direct delivery with --direct.`;
  }
  return refusal.for === "pr"
    ? `mate: ${refusal.change} has no delivery branch for ${refusal.repository}; pass --branch first.`
    : `mate: ${refusal.change} has no delivery branch for ${refusal.repository} to confirm.`;
}

export function unscopedDeliveryWarning(change: string, entry: UnscopedDelivery): string {
  const hint = entry.closest ? `; did you mean ${entry.closest}?` : ".";
  return `${entry.repository} matches none of ${change}'s scopes${hint}`;
}
