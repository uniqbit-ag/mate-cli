import fs from "node:fs/promises";
import path from "node:path";

import { companionGit } from "../../runtime/companion-git";
import { changeNameOf } from "../change-layout";
import { sameRepository, type DeliveryRecord } from "../delivery/record";
import {
  folderUrl,
  forgeOf,
  parseRemote,
  pullRequestCreateUrl,
  type Forge,
  type RemoteRepo,
} from "../delivery/remote";
import { pendingRef, stagingRemote } from "../delivery/staging/refs";
import { readWorksets } from "../workset/record";
import type { Workflow } from "./declaration";
import { openWork, type WorkItem } from "./work";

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
      models: [...(record.models?.[stage]?.[skill] ?? [])],
    })),
  );
}

/** The Working Repository checkout a branch's links are built for. */
export interface BranchCheckout {
  path: string;
  /** Its `origin`; null when the URL names no repository. */
  remote: RemoteRepo | null;
}

const exists = (file: string): Promise<boolean> =>
  fs.access(file).then(
    () => true,
    () => false,
  );

/** The forge of `checkout`'s remote: by its host, else by the forge files the checkout holds. */
async function checkoutForge(checkout: BranchCheckout): Promise<Forge | null> {
  if (!checkout.remote) return null;
  const [github, gitlabCi, gitlabDir] = await Promise.all(
    [".github", ".gitlab-ci.yml", ".gitlab"].map((name) => exists(path.join(checkout.path, name))),
  );
  return forgeOf(checkout.remote, { github: github!, gitlab: gitlabCi! || gitlabDir! });
}

/**
 * Builds the address of a folder the companion's pending branch holds, as last fetched; null
 * without an upstream remote or a known forge. A companion checkout rarely holds forge files, so
 * on the checkout's host its remote takes the forge inferred there.
 */
async function pendingFolderLinks(
  companionPath: string,
  checkout: RemoteRepo | null,
  forge: Forge | null,
): Promise<{ ref: string; url: (commit: string, folder: string) => string | null } | null> {
  const git = companionGit(companionPath, { prompt: "never", budgetMs: 5_000 });
  const staging = await stagingRemote(git);
  if (!staging) return null;
  const origin = await git.run(["remote", "get-url", staging.remote]);
  const repo = origin.status === 0 ? parseRemote(origin.stdout) : null;
  if (!repo) return null;
  const known = forgeOf(repo) ?? (checkout?.host === repo.host ? forge : null);
  return known
    ? { ref: pendingRef(staging), url: (commit, folder) => folderUrl(repo, known, commit, folder) }
    : null;
}

/**
 * The active and submitted changes whose Delivery Record names `branch` for `repository`, with
 * the Workset record that names them, the link that creates the branch's pull request on
 * `checkout`'s remote, and the link to each submitted change. Throws on a record that cannot be
 * read.
 */
export async function readBranchWork(
  companionPath: string,
  workflow: Workflow,
  repository: string,
  branch: string,
  checkout: BranchCheckout,
): Promise<BranchWork> {
  const work = openWork(companionPath, workflow);
  const forge = await checkoutForge(checkout);
  let reading: ReturnType<typeof pendingFolderLinks> | undefined;
  const submittedUrl = async (item: WorkItem): Promise<string | null> => {
    const links = await (reading ??= pendingFolderLinks(companionPath, checkout.remote, forge));
    const held = links ? await item.heldAt(links.ref) : null;
    return held && links ? links.url(held.commit, held.folder) : null;
  };
  const [read, { worksets }] = await Promise.all([
    Promise.all(
      (await work.names()).map(async (name): Promise<BranchChange | null> => {
        const found = await work.find(name);
        if ("problem" in found) return null;
        const record = await found.deliveryRecord();
        const delivered = record?.deliveries.some(
          (entry) => entry.branch === branch && sameRepository(entry.repository, repository),
        );
        if (!record || !delivered || record.state === "dropped") return null;
        return {
          name,
          state: record.state ?? "active",
          url: record.state === "submitted" ? await submittedUrl(found) : null,
          steps: stepsInPathOrder(workflow, record),
        };
      }),
    ),
    readWorksets(companionPath),
  ]);
  const changes = read.filter((change) => change !== null);
  const names = new Set(changes.map((change) => change.name));
  const holders = worksets.filter((record) =>
    record.changes.some((entry) => names.has(changeNameOf(entry))),
  );
  const record = holders.length === 1 ? holders[0] : undefined;
  return {
    createUrl: checkout.remote ? pullRequestCreateUrl(checkout.remote, branch, forge) : null,
    workset: record?.id ?? null,
    ticket: record?.ticket ?? null,
    changes,
  };
}
