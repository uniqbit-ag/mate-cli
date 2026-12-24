import path from "node:path";

import { companionGit } from "../../runtime/companion-git";
import { changeNameOf } from "../change-layout";
import { fileExists } from "../fs-utils";
import { withoutFixedText } from "../../runtime/branch-template";
import { readOnlyBranchTemplate, readOnlyTicketFormat } from "../delivery/branches";
import type { DeclaredTicket } from "../delivery/overlap";
import { branchTicketKeys, sameRepository, type DeliveryRecord } from "../delivery/record";
import {
  folderUrl,
  forgeOf,
  parseRemote,
  pullRequestCreateUrl,
  type Forge,
  type RemoteRepo,
} from "../delivery/remote";
import { pendingRef, stagingRemote } from "../delivery/staging/refs";
import { configuredWorksetIds } from "../workset/groups";
import { readWorksets } from "../workset/record";
import type { Workflow, WorkflowPaths } from "./declaration";
import { openWork, type WorkItem } from "./work";
import { escapeRegExp } from "../../runtime/escape-regexp";

export interface BranchStep {
  stage: string;
  skill: string;
  models: string[];
}

export interface BranchChange {
  name: string;
  state: "active" | "submitted";
  /**
   * Its folder on the companion's remote, at the commit of the pending branch as last fetched
   * that holds it as submitted, so the address outlasts publication. Null for a change that is
   * not submitted, a companion without a remote, and a remote whose forge is not known.
   */
  url: string | null;
  /** In the order of the Delivery Path's stages, then in the order they were recorded. */
  steps: BranchStep[];
}

export interface BranchWork {
  /** Where a person creates the branch's pull request; null for a remote whose forge is not known. */
  createUrl: string | null;
  /** The id of the Workset record that names the changes; null without exactly one. */
  workset: string | null;
  /**
   * The Workset record's, else with tickets on the one the changes name. Null without one, when
   * the changes disagree or one is unclear, and when `branch` holds only other keys.
   */
  ticket: string | null;
  changes: BranchChange[];
}

function stepsInPathOrder(workflow: Workflow, record: DeliveryRecord): BranchStep[] {
  const recorded = record.stages ?? {};
  const stages = new Set([...workflow.stages.map((stage) => stage.id), ...Object.keys(recorded)]);
  return [...stages].flatMap((stage) =>
    (recorded[stage] ?? []).map((skill) => ({
      stage,
      skill,
      models: record.models?.[stage]?.[skill] ?? [],
    })),
  );
}

function withoutIdentity(branch: string, id: string): string {
  const literal = escapeRegExp(id);
  return branch.replace(new RegExp(`(?<![A-Za-z0-9])${literal}(?![A-Za-z0-9]|-\\d)`), "");
}

/** The parts of a branch name that may hold a ticket: no fixed template text and no identity. */
async function ticketPartOf(
  companionPath: string,
  branch: string,
  known: readonly string[],
): Promise<string> {
  const [{ template, kinds, replaced }, idOf] = await Promise.all([
    readOnlyBranchTemplate(companionPath),
    configuredWorksetIds(companionPath),
  ]);
  const own = withoutFixedText(template, branch, kinds);
  const named =
    own === branch && replaced !== undefined ? withoutFixedText(replaced, branch, []) : own;
  const rest = known
    .toSorted((a, b) => b.length - a.length)
    .reduce((left, id) => withoutIdentity(left, id), named);
  const id = rest === named ? idOf(branch) : null;
  return id === null ? rest : withoutIdentity(rest, id);
}

function changesTicket(tickets: readonly DeclaredTicket[], ticketPart: string): string | null {
  if (tickets.some((ticket) => ticket.unclear)) return null;
  const keys = new Set(tickets.flatMap(({ key }) => key ?? []));
  if (keys.size !== 1) return null;
  const key = [...keys][0]!;
  const inBranch = branchTicketKeys(ticketPart);
  return inBranch.length === 0 || inBranch.includes(key) ? key : null;
}

export interface BranchCheckout {
  path: string;
  /** Its `origin`. */
  remote: RemoteRepo;
}

async function forgeOfCheckout(checkout: BranchCheckout): Promise<Forge | null> {
  const byHost = forgeOf(checkout.remote);
  if (byHost) return byHost;
  const [github, gitlabCi, gitlabDir] = await Promise.all(
    [".github", ".gitlab-ci.yml", ".gitlab"].map((name) =>
      fileExists(path.join(checkout.path, name)),
    ),
  );
  return forgeOf(checkout.remote, { github: github!, gitlab: gitlabCi! || gitlabDir! });
}

async function pendingFolderLinks(
  companionPath: string,
  checkout: RemoteRepo,
  checkoutForge: Forge | null,
): Promise<{ ref: string; url: (commit: string, folder: string) => string | null } | null> {
  const git = companionGit(companionPath, { prompt: "never", budgetMs: 5_000 });
  const staging = await stagingRemote(git);
  if (!staging) return null;
  const origin = await git.run(["remote", "get-url", staging.remote]);
  const repo = origin.status === 0 ? parseRemote(origin.stdout) : null;
  if (!repo) return null;
  const known = forgeOf(repo) ?? (checkout.host === repo.host ? checkoutForge : null);
  return known
    ? { ref: pendingRef(staging), url: (commit, folder) => folderUrl(repo, known, commit, folder) }
    : null;
}

/**
 * The active and submitted changes whose Delivery Record names `branch` for `repository`, with
 * the Workset record that names them, the link that creates the branch's pull request on
 * `checkout`'s remote, and the link to each submitted change. Throws on a record that cannot be
 * read, and on a change whose recorded path is not declared or submits another type.
 */
export async function readBranchWork(
  companionPath: string,
  paths: WorkflowPaths,
  repository: string,
  branch: string,
  checkout: BranchCheckout,
): Promise<BranchWork> {
  const work = openWork(companionPath, paths);
  const forge = await forgeOfCheckout(checkout);
  let reading: ReturnType<typeof pendingFolderLinks> | undefined;
  const submittedUrl = async (item: WorkItem): Promise<string | null> => {
    const links = await (reading ??= pendingFolderLinks(companionPath, checkout.remote, forge));
    const held = links ? await item.heldAt(links.ref) : null;
    return held ? links!.url(held.commit, held.folder) : null;
  };
  const [read, { worksets }, ticketFormat] = await Promise.all([
    Promise.all(
      (await work.names()).map(async (name) => {
        const found = await work.find(name);
        if ("problem" in found) {
          if (found.absent) return null;
          throw new Error(found.problem);
        }
        const record = await found.deliveryRecord();
        const delivered = record?.deliveries.some(
          (entry) => entry.branch === branch && sameRepository(entry.repository, repository),
        );
        if (!record || !delivered || record.state === "dropped") return null;
        const change: BranchChange = {
          name,
          state: record.state ?? "active",
          url: record.state === "submitted" ? await submittedUrl(found) : null,
          steps: stepsInPathOrder(found.workflow, record),
        };
        return { change, ticket: await found.ticket() };
      }),
    ),
    readWorksets(companionPath),
    readOnlyTicketFormat(companionPath),
  ]);
  const entries = read.filter((entry) => entry !== null);
  const changes = entries.map((entry) => entry.change);
  const tickets = ticketFormat === "jira" ? entries.map((entry) => entry.ticket) : [];
  const names = new Set(changes.map((change) => change.name));
  const holders = worksets.filter((record) =>
    record.changes.some((entry) => names.has(changeNameOf(entry))),
  );
  const record = holders.length === 1 ? holders[0] : undefined;
  return {
    createUrl: pullRequestCreateUrl(checkout.remote, branch, forge),
    workset: record?.id ?? null,
    ticket:
      record?.ticket ??
      changesTicket(
        tickets,
        await ticketPartOf(companionPath, branch, [...names, ...holders.map(({ id }) => id)]),
      ),
    changes,
  };
}
