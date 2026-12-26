import fs from "node:fs";

import { workingRepoGit } from "../delivery/branches";
import { repositoryPath } from "../delivery/remote";
import { readCompanionRegistry } from "../orchestrator/repository-link";
import { linkedCheckoutsOf } from "../orchestrator/umbrella-checkouts";
import { errnoCode } from "../../runtime/errno";

const readOrigin = (checkout: string) => workingRepoGit(checkout).remoteUrl();

interface LinkedRemote {
  id: string;
  identity: string;
  path: string;
  atRegistryPath: boolean;
}

async function linkedRemotes(companionPath: string): Promise<LinkedRemote[]> {
  let repos: { id: string; path: string }[] = [];
  try {
    repos = (await readCompanionRegistry(companionPath)).repos;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") throw error;
  }
  const linked = await Promise.all(
    repos.map(async (repo): Promise<LinkedRemote[]> => {
      if (!fs.existsSync(repo.path)) return [];
      return (await linkedCheckoutsOf(repo, readOrigin)).flatMap(
        ({ path: checkout, origin, remote }) =>
          origin && remote
            ? [
                {
                  id: repo.id,
                  identity: repositoryPath(remote),
                  path: checkout,
                  atRegistryPath: checkout === repo.path,
                },
              ]
            : [],
      );
    }),
  );
  return linked.flat();
}

export function branchProbe(companionPath: string): (branch: string) => Promise<boolean> {
  let checkouts: Promise<string[]> | undefined;
  const answers = new Map<string, Promise<boolean>>();
  return (branch) => {
    checkouts ??= linkedRemotes(companionPath).then((linked) => [
      ...new Set(linked.map((entry) => entry.path)),
    ]);
    let answer = answers.get(branch);
    if (!answer) {
      answer = checkouts.then(async (paths) =>
        (
          await Promise.all(
            paths.map((checkout) => workingRepoGit(checkout).hasRef(`refs/heads/${branch}`)),
          )
        ).includes(true),
      );
      answers.set(branch, answer);
    }
    return answer;
  };
}

/** The `org/repository` names a new Workset may name, sorted. */
export async function linkedRepositoryIdentities(companionPath: string): Promise<string[]> {
  return (await linkedRepositoryCatalog(companionPath)).identities;
}

export interface LinkedRepositoryCatalog {
  /** The `org/repository` names a new Workset may name, sorted. */
  identities: string[];
  /** `org/repository` of each linked repository by its registry ID. */
  aliases: Map<string, string>;
}

/**
 * {@link linkedRepositoryIdentities} plus the registry IDs, from one remote lookup per
 * checkout. An Umbrella Repository's ID stands for several repositories, so it maps to none.
 */
export async function linkedRepositoryCatalog(
  companionPath: string,
): Promise<LinkedRepositoryCatalog> {
  const linked = await linkedRemotes(companionPath);
  return {
    identities: [...new Set(linked.map(({ identity }) => identity))].toSorted(),
    aliases: new Map(
      linked
        .filter(({ atRegistryPath }) => atRegistryPath)
        .map(({ id, identity }) => [id, identity]),
    ),
  };
}
