import fs from "node:fs/promises";
import path from "node:path";

import { commitToPending } from "../delivery/staging/pending-edit";
import { sourceDir } from "../delivery/staging/artifact-type";
import { pendingPlace } from "../delivery/staging/refs";
import { defaultArtifactType } from "../delivery/staging/registry";
import { pathIsDirectory } from "../fs-utils";
import { groupClaim, type GroupClaim, type Operator, OWNER_FILE, serializeOwner } from "./claims";
import type { GitFailure } from "./git-transaction";
import {
  folderOf,
  inboxChanges,
  joinedInboxGroup,
  pendingCommitDeps,
  pendingContent,
  pendingGit,
  recordPendingContent,
  transactionFailure,
  withWorkLock,
  type WorkGitDeps,
} from "./sharing";

export type RefusalKind = "prerequisite" | "access" | "conflict";

export type ClaimOutcome =
  | {
      status: "accepted";
      commit: string;
      members: string[];
      needsTake: string[];
    }
  | { status: "refused"; kind: RefusalKind; reason: string }
  | { status: "stale"; reason: string }
  | { status: "failed"; failure: GitFailure };

export interface ClaimRequest {
  action: "claim" | "release";
  members: readonly string[];
  operator: Operator;
  transactionId: string;
  workset?: string;
}

function refused(kind: RefusalKind, reason: string): ClaimOutcome {
  return { status: "refused", kind, reason };
}

export function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  const right = [...b].toSorted();
  return a.length === b.length && [...a].toSorted().every((name, i) => name === right[i]);
}

function ownerRefusal(
  request: ClaimRequest,
  claim: GroupClaim,
  branch: string | undefined,
): ClaimOutcome | null {
  const mine = claim.kind === "owned" && claim.owner.id === request.operator.id;
  if (request.action === "claim") {
    if (claim.kind === "owned") {
      return refused("conflict", mine ? "already yours" : `claimed by ${claim.owner.label}`);
    }
    return branch ? refused("conflict", `in progress on ${branch}`) : null;
  }
  return mine ? null : refused("access", "only its owner can release it");
}

export async function updateClaim(
  companionPath: string,
  request: ClaimRequest,
  deps: WorkGitDeps = {},
): Promise<ClaimOutcome> {
  if (request.members.length === 0) return refused("prerequisite", "the Workset has no changes");
  const type = deps.artifactType ?? defaultArtifactType();
  const gitFor = deps.git ?? pendingGit;
  const contents = new Map<string, string>();
  let members: string[] = [];
  const result = await withWorkLock(companionPath, () =>
    commitToPending<ClaimOutcome>(
      {
        companionPath,
        subject: `chore(${type.name}): ${request.action} ${request.workset ?? request.members[0]}`,
        transaction: request.transactionId,
        edit: async (dir, remote) => {
          contents.clear();
          const inbox = await inboxChanges(dir, type);
          if (request.members.some((name) => inbox.get(name)?.submitted)) {
            return { stop: refused("conflict", "it is submitted for publication") };
          }
          const joined = joinedInboxGroup(inbox, request.members);
          if (!joined) {
            return {
              stop: refused("prerequisite", `it is not on ${pendingPlace(remote)}; share it first`),
            };
          }
          if (!sameMembers(joined, request.members)) {
            return {
              stop: {
                status: "stale",
                reason: `its changes are now ${joined.join(", ")}; review it again`,
              },
            };
          }
          const claim = groupClaim(joined.map((name) => inbox.get(name)!.owner));
          if (claim.kind === "conflict") return { stop: refused("conflict", claim.diagnostic) };
          const branch = joined.flatMap((name) => inbox.get(name)!.links.branches).at(0);
          const refusal = ownerRefusal(request, claim, branch);
          if (refusal) return { stop: refusal };
          members = joined;
          const work = gitFor(dir);
          const paths: string[] = [];
          for (const name of joined) {
            const folder = folderOf(type, name);
            const file = path.join(sourceDir(dir, type, name), OWNER_FILE);
            if (request.action === "claim") {
              // oxlint-disable-next-line no-await-in-loop -- one small file per member
              await fs.writeFile(file, serializeOwner(request.operator), "utf8");
            } else {
              // oxlint-disable-next-line no-await-in-loop -- one small file per member
              await fs.rm(file, { force: true });
            }
            paths.push(`${folder}/${OWNER_FILE}`);
            // oxlint-disable-next-line no-await-in-loop -- same member
            const content = await pendingContent(dir, folder, type, work);
            if (content) contents.set(folder, content);
          }
          return paths;
        },
      },
      pendingCommitDeps(gitFor, type, deps),
    ),
  );
  switch (result.status) {
    case "refused":
      return refused("conflict", result.reason);
    case "failed": {
      const failure = transactionFailure(result);
      return failure.status === "refused" ? refused("prerequisite", failure.reason) : failure;
    }
    case "stopped":
      return result.value ?? refused("conflict", `the ${request.action} was stopped`);
    case "unchanged":
      return refused("conflict", `nothing to ${request.action}`);
    case "pushed": {
      recordPendingContent(companionPath, contents, deps.stateHome);
      const present = await Promise.all(
        members.map((name) => pathIsDirectory(sourceDir(companionPath, type, name))),
      );
      return {
        status: "accepted",
        commit: result.commit,
        members,
        needsTake: members.filter((_, index) => !present[index]),
      };
    }
  }
}
